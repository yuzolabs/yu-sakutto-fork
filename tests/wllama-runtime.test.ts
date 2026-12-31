import { getEventListeners } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { selectBackend } from '@sakutto/core/engine/in-browser/backend';
import {
  WEBGPU_LOAD_TIMEOUT_MS,
  WEBGPU_PROBE_CACHE_TTL_MS,
  clearCachedWebGpuProbe,
  createWllamaRuntime,
  gpuEvidence,
  isGpuDeviceLoss,
  isRuntimeDead,
} from '@/engine/in-browser/runtime';
import { loadWllamaRuntime } from '@sakutto/runtime-wllama/runtime';
import { createWllama } from '@/engine/wllama';
import type { Wllama, WllamaLogger } from '@sakutto/runtime-wllama/module';
import { deferred, flushTasks } from './support/ports';

const native = vi.hoisted(() => ({
  log: [] as string[],
  loadModel: vi.fn(),
  createCompletion: vi.fn(),
  tokenize: vi.fn(),
  exit: vi.fn(async () => undefined),
}));

vi.mock('@/engine/wllama', () => ({
  createWllama: vi.fn(async (options: { logger: WllamaLogger }) => ({
    loadModel: vi.fn(async (...args: unknown[]) => {
      await native.loadModel(...args);
      for (const line of native.log) options.logger.log(line);
    }),
    createCompletion: native.createCompletion,
    tokenize: native.tokenize,
    exit: native.exit,
  })),
}));

const gpu = selectBackend({ webgpu: true, hardwareConcurrency: 8 });
const cpu = selectBackend({ webgpu: false, hardwareConcurrency: 8 });

beforeEach(() => {
  native.log = [];
  native.loadModel.mockReset();
  native.createCompletion.mockReset();
  native.tokenize.mockReset();
  native.exit.mockClear();
});

/** wllama's `WllamaRuntimeError`: every request the worker was running rejects with it. */
function runtimeError(message: string): Error {
  const error = new Error(message);
  error.name = 'RuntimeError';
  return error;
}

function completion(signal: AbortSignal = new AbortController().signal) {
  return { prompt: 'p', maxTokens: 8, signal, onToken: () => undefined };
}

describe('gpu evidence in the llama.cpp load log', () => {
  it('sees a model that landed on the GPU', () => {
    expect(gpuEvidence(['llama_model_load_from_file_impl: using device WebGPU (Apple M2)'])).toBe(
      'engaged',
    );
    expect(gpuEvidence(['load_tensors: offloaded 29/29 layers to GPU'])).toBe('engaged');
  });

  it('sees a model that stayed on the CPU', () => {
    expect(gpuEvidence(['load_tensors: offloaded 0/29 layers to GPU'])).toBe('missing');
    expect(gpuEvidence(['ggml_webgpu: Failed to get an adapter'])).toBe('missing');
    expect(gpuEvidence(['ggml_webgpu: adapter lacks shader-f16; WebGPU backend disabled'])).toBe(
      'missing',
    );
    expect(gpuEvidence(['ggml_webgpu: Failed to get a device after retries'])).toBe('missing');
    expect(gpuEvidence(['ggml_webgpu: correctness probe failed; WebGPU backend disabled'])).toBe(
      'missing',
    );
    expect(
      gpuEvidence([
        'ggml_webgpu: device ready (adapter-max-limits optional-features)',
        'ggml_webgpu: device features: shader-f16=true subgroups=true',
        'ggml_webgpu: correctness probe failed; add sum 152 != 136',
        'ggml_webgpu: correctness probe failed; WebGPU backend disabled',
        'load_tensors:   CPU_Mapped model buffer size = 500.00 MiB',
      ]),
    ).toBe('missing');
    expect(
      gpuEvidence([
        'ggml_webgpu: Failed to get a device (adapter-max-limits optional-features): Limit exceeded',
        'ggml_webgpu: device ready (capped-limits optional-features)',
        'llama_model_load_from_file_impl: using device WebGPU (NVIDIA)',
      ]),
    ).toBe('engaged');
    expect(
      gpuEvidence([
        'ggml_webgpu: Failed to get a device (adapter-max-limits optional-features): Limit exceeded',
      ]),
    ).toBe('unknown');
    expect(gpuEvidence(['load_tensors:   CPU_Mapped model buffer size = 500.00 MiB'])).toBe(
      'missing',
    );
  });

  it('leaves a log it cannot read alone', () => {
    expect(gpuEvidence([])).toBe('unknown');
    expect(gpuEvidence(['llama_context: n_ctx = 4096'])).toBe('unknown');
  });
});

describe('wllama runtime load', () => {
  it('asks llama.cpp for the INFO log and keeps the tier settings', async () => {
    native.log = ['load_tensors: offloaded 29/29 layers to GPU'];
    const runtime = await createWllamaRuntime(new Blob(), gpu);

    expect(runtime.backend).toBe('webgpu');
    expect(runtime.parallel).toBe(gpu.nParallel);
    expect(native.loadModel).toHaveBeenCalledWith(
      [expect.any(Blob)],
      expect.objectContaining({
        n_ctx: gpu.nCtx,
        n_parallel: gpu.nParallel,
        ctx_shift: false,
        log_level: 2,
      }),
    );
  });

  it('gives up a WebGPU load that never settles and terminates the worker', async () => {
    vi.useFakeTimers();
    try {
      native.loadModel.mockImplementation(() => new Promise<never>(() => undefined));

      const pending = createWllamaRuntime(new Blob(), gpu);
      const rejection = expect(pending).rejects.toMatchObject({
        code: 'gpu-unavailable',
        detail: expect.stringContaining('timed out'),
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(WEBGPU_LOAD_TIMEOUT_MS);
      await rejection;

      expect(native.exit).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks for one thread when SharedArrayBuffer is unavailable', async () => {
    const isolated = selectBackend({
      webgpu: false,
      hardwareConcurrency: 16,
      sharedMemory: false,
    });
    await createWllamaRuntime(new Blob(), isolated);
    const params = native.loadModel.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(isolated.nThreads).toBe(1);
    expect(params['n_threads']).toBe(1);
  });

  it('keeps one KV cache across the WebGPU sequences', async () => {
    native.log = ['load_tensors: offloaded 29/29 layers to GPU'];
    await createWllamaRuntime(new Blob(), gpu);

    const params = native.loadModel.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(params['cont_batching']).toBe(true);
    expect(params['kv_unified']).toBeUndefined();
  });

  it('keeps the full-size SWA cache on every tier', async () => {
    native.log = ['load_tensors: offloaded 29/29 layers to GPU'];

    // PLaMo 3 declares a 2048-token sliding window. Asking for the full-size SWA cache took
    // a 50-token prompt from a 155 ms median to 52 ms on the shipped options; see
    // `runtime.ts` for why the KV allocation itself does not change.
    for (const selection of [gpu, cpu]) {
      native.loadModel.mockClear();
      await createWllamaRuntime(new Blob(), selection);
      expect(native.loadModel).toHaveBeenCalledWith(
        [expect.any(Blob)],
        expect.objectContaining({ swa_full: true }),
      );
    }
  });

  it('gates as many completions as llama.cpp has sequences', async () => {
    native.log = ['load_tensors: offloaded 29/29 layers to GPU'];
    const runtime = await createWllamaRuntime(new Blob(), gpu);

    // The gate width, the scheduler width and n_parallel all come from the same number;
    // loading two sequences while gating one would waste the second.
    const params = native.loadModel.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(runtime.parallel).toBe(params['n_parallel']);
  });

  it('leaves a single-slot CPU sequence without continuous batching and enables it on multi-slot CPU', async () => {
    native.log = ['load_tensors: offloaded 0/29 layers to GPU'];
    const singleCpu = selectBackend({
      webgpu: false,
      hardwareConcurrency: 1,
      sharedMemory: false,
    });
    await createWllamaRuntime(new Blob(), singleCpu);

    const singleParams = native.loadModel.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(singleParams).not.toHaveProperty('kv_unified');
    expect(singleParams).not.toHaveProperty('cont_batching');

    native.loadModel.mockClear();
    await createWllamaRuntime(new Blob(), { ...cpu, nParallel: 4, nCtx: 4096 });
    const multiParams = native.loadModel.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(multiParams['cont_batching']).toBe(true);
  });

  it('rejects a WebGPU load whose correctness probe failed after device ready', async () => {
    native.log = [
      'ggml_webgpu: device ready (adapter-max-limits optional-features)',
      'ggml_webgpu: correctness probe failed; add sum 152 != 136',
      'ggml_webgpu: correctness probe failed; WebGPU backend disabled',
      'load_tensors:   CPU_Mapped model buffer size = 500.00 MiB',
    ];

    await expect(createWllamaRuntime(new Blob(), gpu)).rejects.toMatchObject({
      code: 'gpu-unavailable',
      detail: expect.stringContaining('correctness probe failed'),
    });
    expect(native.exit).toHaveBeenCalled();
  });

  it('rejects a WebGPU load that llama.cpp quietly ran on the CPU', async () => {
    native.log = [
      'ggml_webgpu: Failed to get a device after retries',
      'load_tensors: offloaded 0/29 layers to GPU',
    ];

    await expect(createWllamaRuntime(new Blob(), gpu)).rejects.toMatchObject({
      code: 'gpu-unavailable',
      detail: expect.stringContaining('Failed to get a device after retries'),
    });
    expect(native.exit).toHaveBeenCalled();
  });

  it('does not treat an intermediate device retry as a missing GPU', async () => {
    native.log = [
      'ggml_webgpu: Failed to get a device (adapter-max-limits optional-features): debug profile reject-max-limits',
      'ggml_webgpu: device ready (capped-limits optional-features)',
      'llama_model_load_from_file_impl: using device WebGPU (NVIDIA)',
      'load_tensors: offloaded 29/29 layers to GPU',
    ];
    await expect(createWllamaRuntime(new Blob(), gpu)).resolves.toMatchObject({
      backend: 'webgpu',
    });
    expect(native.exit).not.toHaveBeenCalled();
  });

  it('does not second-guess a CPU load or a log without device lines', async () => {
    native.log = ['load_tensors: offloaded 0/29 layers to GPU'];
    await expect(createWllamaRuntime(new Blob(), cpu)).resolves.toMatchObject({
      backend: 'cpu-wasm',
      parallel: 4,
    });

    native.log = [];
    await expect(createWllamaRuntime(new Blob(), gpu)).resolves.toMatchObject({
      backend: 'webgpu',
    });
  });
});

describe('runtime completion lifetime', () => {
  const request = () => ({
    prompt: 'Hello',
    maxTokens: 8,
    signal: new AbortController().signal,
    onToken: vi.fn(),
  });

  it('releases the device-loss listener when each completion finishes', async () => {
    const complete = vi.fn<Wllama['createCompletion']>(async () => undefined);
    const runtime = await loadWllamaRuntime(new Blob(), gpu, async () => ({
      createCompletion: complete,
      isModelLoaded: () => true,
      loadModel: async () => undefined,
      exit: async () => undefined,
    }));
    const listen = vi.spyOn(AbortSignal.prototype, 'addEventListener');
    try {
      const pending = deferred<void>();
      complete.mockImplementationOnce(() => pending.promise);
      const first = runtime.complete(request());
      await flushTasks();
      const loss = listen.mock.contexts[0];
      if (!(loss instanceof AbortSignal)) throw new Error('expected a device-loss listener');
      expect(getEventListeners(loss, 'abort')).toHaveLength(1);
      for (let i = 0; i < 64; i++) await runtime.complete(request());
      expect(getEventListeners(loss, 'abort')).toHaveLength(1);
      complete.mockRejectedValueOnce(new Error('request too long'));
      await expect(runtime.complete(request())).rejects.toMatchObject({
        code: 'model-load-failed',
      });
      expect(getEventListeners(loss, 'abort')).toHaveLength(1);
      pending.resolve();
      await first;
      expect(getEventListeners(loss, 'abort')).toHaveLength(0);
    } finally {
      listen.mockRestore();
    }
  });

  it('rejects active and queued calls after GPU loss without re-entering a dead worker', async () => {
    const pending = deferred<void>();
    const crash = deferred<void>();
    const complete = vi.fn<Wllama['createCompletion']>(() => pending.promise);
    complete.mockImplementationOnce(() => crash.promise);
    const runtime = await loadWllamaRuntime(new Blob(), { ...gpu, nParallel: 2 }, async () => ({
      createCompletion: complete,
      isModelLoaded: () => true,
      loadModel: async () => undefined,
      exit: async () => undefined,
    }));
    const calls = Array.from({ length: 3 }, () => runtime.complete(request()));
    const results = Promise.allSettled(calls);
    await flushTasks();
    expect(complete).toHaveBeenCalledTimes(2);
    crash.reject(new WebAssembly.RuntimeError('device lost'));
    for (const result of await results) {
      expect(result).toMatchObject({ status: 'rejected', reason: { code: 'gpu-lost' } });
    }
    await expect(runtime.complete(request())).rejects.toMatchObject({ code: 'gpu-lost' });
    expect(complete).toHaveBeenCalledTimes(2);
    pending.resolve();
  });

  it('reports GPU loss to other callers even when the request detecting it was cancelled', async () => {
    const crash = deferred<void>();
    const complete = vi.fn<Wllama['createCompletion']>(() => new Promise(() => undefined));
    complete.mockImplementationOnce(() => crash.promise);
    const runtime = await loadWllamaRuntime(new Blob(), { ...gpu, nParallel: 2 }, async () => ({
      createCompletion: complete,
      isModelLoaded: () => true,
      loadModel: async () => undefined,
      exit: async () => undefined,
    }));
    const cancel = new AbortController();
    const cancelled = expect(
      runtime.complete({ ...request(), signal: cancel.signal }),
    ).rejects.toMatchObject({ code: 'aborted' });
    const concurrent = expect(runtime.complete(request())).rejects.toMatchObject({
      code: 'gpu-lost',
    });
    await flushTasks();
    expect(complete).toHaveBeenCalledTimes(2);
    cancel.abort();
    crash.reject(new WebAssembly.RuntimeError('device lost'));
    await Promise.all([cancelled, concurrent]);
    await expect(runtime.complete(request())).rejects.toMatchObject({ code: 'gpu-lost' });
    expect(complete).toHaveBeenCalledTimes(2);
  });
});

describe('a dead WASM runtime', () => {
  it('is told from a request the model refused', () => {
    const abort = new Error('(ABORT) ');
    abort.name = 'RuntimeError';

    expect(isRuntimeDead(abort)).toBe(true);
    expect(isRuntimeDead('RuntimeError: Aborted()')).toBe(true);
    expect(isRuntimeDead(new Error('request exceeds the available context size'))).toBe(false);
    expect(isRuntimeDead(undefined)).toBe(false);
  });

  it('counts a wasm abort or a failed device as a lost GPU', () => {
    expect(isGpuDeviceLoss(runtimeError('(ABORT) Aborted()'))).toBe(true);
    expect(isGpuDeviceLoss(runtimeError('(ABORT) native code called abort()'))).toBe(true);
    expect(isGpuDeviceLoss('RuntimeError: Aborted()')).toBe(true);
    expect(isGpuDeviceLoss('wllama has crashed, please reload the module')).toBe(true);
    expect(
      isGpuDeviceLoss(runtimeError("Failed to execute 'mapAsync' on 'GPUBuffer': Device is lost")),
    ).toBe(true);
    expect(isGpuDeviceLoss(runtimeError('The device was lost.'))).toBe(true);
    expect(isGpuDeviceLoss(runtimeError('ggml_webgpu: Device lost! Reason: 2'))).toBe(true);
    expect(isGpuDeviceLoss(runtimeError('DXGI_ERROR_DEVICE_REMOVED'))).toBe(true);
  });

  it('does not count a JS exception inside the worker as a lost GPU', () => {
    // What wllama raised for a result with invalid UTF-8 before patch 0018: `signal.abort` of
    // type `exception`, so the message has no `(ABORT)` prefix.
    const exception = runtimeError('Invalid typed array length: 1163217991');
    expect(isRuntimeDead(exception)).toBe(true);
    expect(isGpuDeviceLoss(exception)).toBe(false);
    expect(isGpuDeviceLoss(runtimeError("Cannot read properties of null (reading 'buffer')"))).toBe(
      false,
    );
    expect(isGpuDeviceLoss('Action "get_result" failed, see the native log')).toBe(false);
    expect(isGpuDeviceLoss(new Error('device lost'))).toBe(false);
  });

  it('keeps the text the request failed with on the lost-GPU error', async () => {
    const runtime = await createWllamaRuntime(new Blob(), gpu);
    native.createCompletion.mockRejectedValueOnce(runtimeError('(ABORT) Aborted()'));

    await expect(runtime.complete(completion())).rejects.toMatchObject({
      code: 'gpu-lost',
      detail: '(ABORT) Aborted()',
    });
  });
});

describe('a stopped wllama runtime', () => {
  const exception = (): Error => runtimeError('Invalid typed array length: 1163217991');

  it('reports a worker exception on WebGPU as a crash, not a lost GPU', async () => {
    const runtime = await createWllamaRuntime(new Blob(), gpu);
    native.createCompletion.mockRejectedValueOnce(exception());

    await expect(runtime.complete(completion())).rejects.toMatchObject({
      code: 'runtime-crashed',
      detail: 'Invalid typed array length: 1163217991',
    });
    expect(runtime.stopped).toBe(true);
  });

  it('reports a lost device on WebGPU as a lost GPU', async () => {
    const runtime = await createWllamaRuntime(new Blob(), gpu);
    native.createCompletion.mockRejectedValueOnce(
      runtimeError("Failed to execute 'mapAsync' on 'GPUBuffer': Device is lost"),
    );

    await expect(runtime.complete(completion())).rejects.toMatchObject({ code: 'gpu-lost' });
  });

  it('reports any stop on the CPU as a crash', async () => {
    for (const error of [exception(), runtimeError('(ABORT) Aborted()')]) {
      const runtime = await createWllamaRuntime(new Blob(), cpu);
      native.createCompletion.mockRejectedValueOnce(error);

      await expect(runtime.complete(completion())).rejects.toMatchObject({
        code: 'runtime-crashed',
      });
      expect(runtime.stopped).toBe(true);
    }
  });

  it('fails the other requests in flight and every later call', async () => {
    const runtime = await createWllamaRuntime(new Blob(), gpu);
    let failFirst!: (error: unknown) => void;
    native.createCompletion
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            failFirst = reject;
          }),
      )
      // A request whose answer never comes, as when the worker is terminated under it.
      .mockImplementationOnce(() => new Promise<void>(() => undefined));

    const first = runtime.complete(completion());
    const second = runtime.complete(completion());
    await vi.waitFor(() => expect(native.createCompletion).toHaveBeenCalledTimes(2));
    failFirst(exception());

    await expect(first).rejects.toMatchObject({ code: 'runtime-crashed' });
    await expect(second).rejects.toMatchObject({ code: 'runtime-crashed' });
    await expect(runtime.complete(completion())).rejects.toMatchObject({
      code: 'runtime-crashed',
    });
    expect(native.createCompletion).toHaveBeenCalledTimes(2);
  });

  it('fails a CPU request still waiting for the slot without starting it', async () => {
    const runtime = await createWllamaRuntime(new Blob(), { ...cpu, nParallel: 1 });
    let failFirst!: (error: unknown) => void;
    native.createCompletion.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          failFirst = reject;
        }),
    );

    const first = runtime.complete(completion());
    const queued = runtime.complete(completion());
    await vi.waitFor(() => expect(native.createCompletion).toHaveBeenCalledOnce());
    failFirst(exception());

    await expect(first).rejects.toMatchObject({ code: 'runtime-crashed' });
    await expect(queued).rejects.toMatchObject({ code: 'runtime-crashed' });
    expect(native.createCompletion).toHaveBeenCalledOnce();
  });

  it('records the stop even when the request that saw it was cancelled', async () => {
    const runtime = await createWllamaRuntime(new Blob(), cpu);
    const controller = new AbortController();
    native.createCompletion.mockImplementationOnce(async () => {
      controller.abort();
      throw exception();
    });

    await expect(runtime.complete(completion(controller.signal))).rejects.toMatchObject({
      code: 'aborted',
    });
    expect(runtime.stopped).toBe(true);
    await expect(runtime.complete(completion())).rejects.toMatchObject({
      code: 'runtime-crashed',
    });
  });

  it('leaves the runtime running after a failure the model reports', async () => {
    const runtime = await createWllamaRuntime(new Blob(), gpu);
    native.createCompletion.mockRejectedValueOnce(new Error('Prototype ID mismatch'));

    await expect(runtime.complete(completion())).rejects.toMatchObject({
      code: 'model-load-failed',
    });
    expect(runtime.stopped).toBe(false);
    native.createCompletion.mockResolvedValueOnce(undefined);
    await expect(runtime.complete(completion())).resolves.toEqual({ hitMaxTokens: false });
  });

  it('stops counting tokens once the runtime stopped', async () => {
    const runtime = await createWllamaRuntime(new Blob(), cpu);
    native.tokenize.mockRejectedValueOnce(exception());

    await expect(runtime.tokenize?.('text')).rejects.toMatchObject({ code: 'runtime-crashed' });
    expect(runtime.stopped).toBe(true);
    await expect(runtime.tokenize?.('text')).rejects.toMatchObject({ code: 'runtime-crashed' });
    expect(native.tokenize).toHaveBeenCalledOnce();
  });

  it('runs a lone request with nothing beside it and says when it starts', async () => {
    const runtime = await createWllamaRuntime(new Blob(), gpu);
    let finishFirst!: () => void;
    native.createCompletion
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockResolvedValue(undefined);

    const first = runtime.complete(completion());
    await vi.waitFor(() => expect(native.createCompletion).toHaveBeenCalledOnce());
    const onStart = vi.fn();
    const alone = runtime.complete({ ...completion(), alone: true, onStart });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onStart).not.toHaveBeenCalled();
    expect(native.createCompletion).toHaveBeenCalledOnce();

    finishFirst();
    await first;
    await alone;
    expect(onStart).toHaveBeenCalledOnce();
    expect(native.createCompletion).toHaveBeenCalledTimes(2);
  });

  it('does not say a request started when the stopped runtime turned it away', async () => {
    const runtime = await createWllamaRuntime(new Blob(), cpu);
    native.createCompletion.mockRejectedValueOnce(exception());
    await expect(runtime.complete(completion())).rejects.toMatchObject({
      code: 'runtime-crashed',
    });

    const onStart = vi.fn();
    await expect(runtime.complete({ ...completion(), onStart })).rejects.toMatchObject({
      code: 'runtime-crashed',
    });
    expect(onStart).not.toHaveBeenCalled();
  });

  it('ends a request still running when the runtime is disposed', async () => {
    const runtime = await createWllamaRuntime(new Blob(), gpu);
    native.createCompletion.mockImplementationOnce(() => new Promise<void>(() => undefined));

    const running = runtime.complete(completion());
    await vi.waitFor(() => expect(native.createCompletion).toHaveBeenCalledOnce());
    await runtime.dispose();

    await expect(running).rejects.toMatchObject({ code: 'aborted' });
    expect(runtime.stopped).toBe(true);
    expect(native.exit).toHaveBeenCalled();
  });
});

describe('WebGPU probe cache scoping and expiry', () => {
  it('reuses a fresh probe token for the same adapter and invalidates on adapter change or TTL expiry', async () => {
    const store = new Map<string, string>();
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
    });
    const gProbe = globalThis as { __SAKUTTO_WEBGPU_CACHED_PROBE__?: string };
    try {
      clearCachedWebGpuProbe();
      let nowMs = 1_700_000_000_000;
      native.log = [
        'load_tensors: offloaded 29/29 layers to GPU',
        'ggml_webgpu: probe_cache_token=v1:ok-token',
      ];
      await loadWllamaRuntime(new Blob(), gpu, createWllama, {
        adapterKey: 'nvidia|ada|rtx4090',
        now: () => nowMs,
      });

      // Same adapter within TTL passes the cached token.
      await loadWllamaRuntime(new Blob(), gpu, createWllama, {
        adapterKey: 'nvidia|ada|rtx4090',
        now: () => nowMs + 60_000,
      });
      expect(gProbe.__SAKUTTO_WEBGPU_CACHED_PROBE__).toBe('v1:ok-token');

      // Different adapter invalidates the cached token.
      await loadWllamaRuntime(new Blob(), gpu, createWllama, {
        adapterKey: 'amd|rdna3|rx7900',
        now: () => nowMs + 60_000,
      });
      expect(gProbe.__SAKUTTO_WEBGPU_CACHED_PROBE__).toBeUndefined();

      // Re-save for the original adapter, then expire past TTL.
      await loadWllamaRuntime(new Blob(), gpu, createWllama, {
        adapterKey: 'nvidia|ada|rtx4090',
        now: () => nowMs,
      });
      nowMs += WEBGPU_PROBE_CACHE_TTL_MS + 1;
      await loadWllamaRuntime(new Blob(), gpu, createWllama, {
        adapterKey: 'nvidia|ada|rtx4090',
        now: () => nowMs,
      });
      expect(gProbe.__SAKUTTO_WEBGPU_CACHED_PROBE__).toBeUndefined();
    } finally {
      clearCachedWebGpuProbe();
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: prevStorage,
      });
    }
  });
});
