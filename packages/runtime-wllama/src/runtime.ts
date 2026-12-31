import type { CompletionRequest, CompletionResult, LlamaRuntime } from '@sakutto/core';
import { abortError, EngineError, isAbortError, isEngineError } from '@sakutto/core/errors';
import {
  forwardCompletionToken,
  TRANSLATION_STOP_TOKENS,
  type BackendKind,
  type BackendSelection,
} from '@sakutto/core/runtime';
import { gpuFailureExcerpt } from './gpu-log';
import type { Wllama, WllamaConfig } from './module';
import { createProgressTimeout, type ProgressTimeout } from './progress-timeout';

/**
 * A cancelled completion is left to finish. Aborting the WASM call wedges the
 * pthread, so the slot stays busy until that generation ends and then opens
 * for the next request. Width matches `n_parallel`.
 */
export class CompletionGate {
  private active = 0;
  private aloneActive = false;
  private readonly waiters: Array<{ alone: boolean; start: () => void }> = [];

  constructor(private readonly limit = 1) {}

  async exclusive(task: () => Promise<void>, alone = false): Promise<void> {
    await this.acquire(alone);
    try {
      await task();
    } finally {
      this.release(alone);
    }
  }

  private canStart(alone: boolean): boolean {
    if (this.aloneActive) return false;
    return alone ? this.active === 0 : this.active < Math.max(1, this.limit);
  }

  private begin(alone: boolean): void {
    this.active += 1;
    if (alone) this.aloneActive = true;
  }

  private acquire(alone: boolean): Promise<void> {
    if (this.waiters.length === 0 && this.canStart(alone)) {
      this.begin(alone);
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push({
        alone,
        start: () => {
          this.begin(alone);
          resolve();
        },
      });
    });
  }

  private release(alone: boolean): void {
    this.active = Math.max(0, this.active - 1);
    if (alone) this.aloneActive = false;
    for (;;) {
      const next = this.waiters[0];
      if (!next || !this.canStart(next.alone)) return;
      this.waiters.shift();
      next.start();
    }
  }
}
/**
 * Whether a rejected wllama call left the runtime unusable. wllama rejects every call the worker
 * was running with its RuntimeError when the wasm module aborts (ggml aborts it when the GPU
 * device goes away) and also when a JS exception escapes the worker; every call after a wasm
 * abort rejects with the plain string the worker posts back. A failure the model itself reports
 * is a typed WllamaError instead, and leaves the runtime usable.
 */
export function isRuntimeDead(error: unknown): boolean {
  if (typeof error === 'string') return true;
  return error instanceof Error && error.name === 'RuntimeError';
}

/** The text wllama rejected a call with, kept as the `detail` of the error Sakutto raises for it. */
function runtimeFailureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Evidence that the wasm module itself aborted. wllama's `onRecvMsg` prefixes the message of a
 * `signal.abort` of type `abort` with `(ABORT)`, emscripten words an abort as `Aborted(...)`, and
 * the worker answers every call after an abort with "wllama has crashed". A JS exception inside
 * the worker (`signal.abort` of type `exception`) carries none of these.
 */
const WASM_ABORT_PATTERN = /^\(ABORT\)|\bAborted\(|wllama has crashed/u;

/**
 * Error text that names the GPU device: "device is lost" / "device was lost" from the browser's
 * WebGPU, ggml-webgpu's "Device lost!" and "Device error!", the D3D12 and Vulkan device-removed
 * codes, and any WebGPU or ggml-webgpu message.
 */
const GPU_DEVICE_FAILURE_PATTERN =
  /device (?:is |was |has been )?lost|lost (?:the )?device|device error|DXGI_ERROR_DEVICE_(?:REMOVED|HUNG|RESET)|VK_ERROR_DEVICE_LOST|WebGPU|ggml_webgpu/iu;

/** A WebGPU interface such as `GPUDevice` or `GPUBuffer` named in a JS exception. */
const WEBGPU_INTERFACE_PATTERN = /\bGPU[A-Z][A-Za-z]+/u;

/**
 * Whether a stopped runtime counts as a lost GPU device: the wasm aborted, or the error text
 * names a lost or failed device or the WebGPU API. A JS exception inside the worker that names
 * neither, such as the RangeError a failed wllama action used to raise, is a worker bug. The
 * device is fine there, and fewer slots or the CPU would not help.
 */
export function isGpuDeviceLoss(error: unknown): boolean {
  if (!isRuntimeDead(error)) return false;
  const text = runtimeFailureText(error);
  return (
    WASM_ABORT_PATTERN.test(text) ||
    GPU_DEVICE_FAILURE_PATTERN.test(text) ||
    WEBGPU_INTERFACE_PATTERN.test(text)
  );
}

/**
 * The error a request fails with when the runtime under it stopped. `gpu-lost` goes down the
 * lost-GPU path, which reloads and then steps down to fewer slots and the CPU. `runtime-crashed`
 * loads a new runtime on the same selection and does not count as a lost GPU. A CPU runtime has
 * no GPU to lose, so it always restarts as it was.
 */
export function runtimeStopError(backend: BackendKind, error: unknown): EngineError {
  const detail = runtimeFailureText(error);
  if (backend === 'webgpu' && isGpuDeviceLoss(error)) {
    return new EngineError('gpu-lost', 'The GPU stopped working.', { cause: error, detail });
  }
  return new EngineError('runtime-crashed', 'The translation runtime stopped.', {
    cause: error,
    detail,
  });
}

export type GpuEvidence = 'engaged' | 'missing' | 'unknown';

let lastWebGpuLines: string[] = [];

const WEBGPU_PROBE_CACHE_KEY = 'sakutto:webgpu-probe-cache-v2';
const WEBGPU_PROBE_TOKEN_RE = /ggml_webgpu:\s*probe_cache_token=(v1:[^\s]+)/u;
/** Re-verify WebGPU probe periodically so driver updates cannot stay stale indefinitely. */
export const WEBGPU_PROBE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface LoadWllamaRuntimeOptions {
  /** Adapter identity fingerprint (vendor/architecture/device/description) for probe cache scoping. */
  readonly adapterKey?: string;
  /** Clock override for testing TTL expiry. */
  readonly now?: () => number;
}

function probeCacheEnvKey(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  return ua;
}

function readCachedWebGpuProbe(adapterKey: string, now: number): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(WEBGPU_PROBE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      token?: unknown;
      ua?: unknown;
      adapterKey?: unknown;
      savedAt?: unknown;
    };
    const savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : Number.NaN;
    const fresh =
      Number.isFinite(savedAt) && now >= savedAt && now - savedAt < WEBGPU_PROBE_CACHE_TTL_MS;
    if (
      fresh &&
      typeof parsed.token === 'string' &&
      parsed.token.startsWith('v1:') &&
      parsed.ua === probeCacheEnvKey() &&
      (typeof parsed.adapterKey === 'string' ? parsed.adapterKey : '') === adapterKey
    ) {
      return parsed.token;
    }
  } catch {
    // Storage unavailable in restricted or test contexts.
  }
  return null;
}

function saveCachedWebGpuProbe(lines: readonly string[], adapterKey: string, now: number): void {
  try {
    if (typeof localStorage === 'undefined') return;
    for (const line of lines) {
      const match = WEBGPU_PROBE_TOKEN_RE.exec(line);
      if (match?.[1]) {
        localStorage.setItem(
          WEBGPU_PROBE_CACHE_KEY,
          JSON.stringify({ token: match[1], ua: probeCacheEnvKey(), adapterKey, savedAt: now }),
        );
        return;
      }
    }
  } catch {
    // Ignore storage write errors.
  }
}

export function clearCachedWebGpuProbe(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(WEBGPU_PROBE_CACHE_KEY);
    }
  } catch {
    // Ignore storage removal errors.
  }
  try {
    delete (globalThis as { __SAKUTTO_WEBGPU_CACHED_PROBE__?: string })
      .__SAKUTTO_WEBGPU_CACHED_PROBE__;
  } catch {
    // Ignore non-configurable global.
  }
}

/** llama.cpp WebGPU lines from the most recent model load. Used by the settings diagnostic. */
export function lastWebGpuLoadLog(): readonly string[] {
  return lastWebGpuLines;
}

/**
 * Reads llama.cpp's own load log to tell whether the model really landed on the GPU.
 *
 * Asking for `n_gpu_layers` does not guarantee a GPU: when ggml-webgpu cannot get an adapter
 * or a device inside the worker, llama.cpp registers no GPU and quietly runs every layer on
 * the CPU, with the popup still saying WebGPU. "missing" is only returned on positive evidence (a WebGPU failure, zero
 * offloaded layers, or a tensor load that never names a GPU), so a log format this code
 * does not recognise leaves the GPU path alone instead of forcing a working GPU onto the CPU.
 */

export function gpuEvidence(lines: readonly string[]): GpuEvidence {
  let loadedTensors = false;
  let sawDeviceReady = false;
  let sawFinalFailure = false;
  let offloaded: GpuEvidence | null = null;
  for (const line of lines) {
    if (/using device WebGPU/iu.test(line)) return 'engaged';
    if (/ggml_webgpu: device ready/iu.test(line)) sawDeviceReady = true;
    const match = /offloaded (\d+)\/\d+ layers to GPU/iu.exec(line);
    if (match) offloaded = Number(match[1]) > 0 ? 'engaged' : 'missing';
    if (
      /ggml_webgpu: Failed to get an adapter/iu.test(line) ||
      /ggml_webgpu: adapter lacks shader-f16/iu.test(line) ||
      /ggml_webgpu: no adapter with shader-f16/iu.test(line) ||
      /ggml_webgpu: giving up on WebGPU/iu.test(line) ||
      /ggml_webgpu: Failed to get a device after retries/iu.test(line) ||
      /ggml_webgpu: correctness probe failed/iu.test(line) ||
      /ggml_webgpu: .*WebGPU backend disabled/iu.test(line)
    ) {
      sawFinalFailure = true;
    }
    if (/load_tensors:/u.test(line)) loadedTensors = true;
  }
  if (offloaded) return offloaded;
  // A probe failure is logged after `device ready`, then the device is dropped.
  // Treating ready as success here left status at WebGPU/16-parallel while the
  // model actually ran on the CPU.
  if (sawFinalFailure) return 'missing';
  if (sawDeviceReady) return 'unknown';
  return loadedTensors ? 'missing' : 'unknown';
}

/** The load log is a few hundred lines; anything past this is not about the device. */
const LOAD_LOG_LINES = 2000;
/** llama.cpp's INFO level, which is where the device and offload lines are printed. */
const LOG_LEVEL_INFO = 2;

function loadLog(onLine?: () => void): {
  lines: string[];
  logger: Required<WllamaConfig>['logger'];
  stop(): void;
} {
  const lines: string[] = [];
  let open = true;
  const note = (...data: unknown[]): void => {
    if (!open) return;
    // A slow iGPU can compile or upload for minutes; every llama.cpp INFO line is progress.
    onLine?.();
    if (lines.length >= LOAD_LOG_LINES) return;
    lines.push(data.map((value) => String(value)).join(' '));
  };
  return {
    lines,
    logger: { debug: note, log: note, warn: note, error: note },
    stop: () => {
      open = false;
    },
  };
}

/** A real stall: no llama.cpp log line for this long means the GPU path is wedged. */
export const WEBGPU_LOAD_TIMEOUT_MS = 60_000;
/** Absolute cap for a load that keeps logging but never finishes (slow first-time compiles). */
export const WEBGPU_LOAD_MAX_MS = 180_000;

function loadTimeoutError(timeoutMs: number, kind: 'stall' | 'max' = 'stall'): EngineError {
  const seconds = String(Math.round(timeoutMs / 1000));
  return new EngineError('gpu-unavailable', 'The WebGPU model load did not finish in time.', {
    detail:
      kind === 'stall'
        ? `WebGPU model load timed out after ${seconds}s`
        : `WebGPU model load timed out after ${seconds}s (absolute limit)`,
  });
}

/**
 * A CPU load has no artificial deadline; only the GPU path can wedge the browser.
 * When a progress timeout is supplied, loader log lines keep its stall timer alive. The
 * absolute max still bounds a load that logs forever, so #85's hang protection remains.
 */
export async function loadModelWithTimeout<T>(
  load: Promise<T>,
  backend: BackendKind,
  timeoutMs = WEBGPU_LOAD_TIMEOUT_MS,
  progress?: ProgressTimeout,
): Promise<T> {
  if (backend !== 'webgpu') {
    progress?.stop();
    return load;
  }

  if (progress) {
    try {
      return await Promise.race([load, progress.expired]);
    } finally {
      progress.stop();
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      load,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(loadTimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Only running completions and tokenizations listen for a runtime stop. Racing a single
 * never-settled promise retains a reaction for every completed piece until the runtime unloads.
 */
async function watchRuntimeStop<T>(work: Promise<T>, stop: AbortSignal): Promise<T> {
  let onStop: () => void;
  const pending = new Promise<T>((resolve, reject) => {
    onStop = () => reject(stop.reason);
    if (stop.aborted) onStop();
    else stop.addEventListener('abort', onStop, { once: true });
    void work.then(resolve, reject);
  });
  try {
    return await pending;
  } finally {
    stop.removeEventListener('abort', onStop!);
  }
}

export async function loadWllamaRuntime(
  file: Blob,
  selection: BackendSelection,
  createWllama: (config: WllamaConfig) => Promise<Wllama>,
  options: LoadWllamaRuntimeOptions = {},
): Promise<LlamaRuntime> {
  const adapterKey = options.adapterKey ?? '';
  const now = options.now ?? Date.now;
  const loadTimeout =
    selection.backend === 'webgpu'
      ? createProgressTimeout({
          stallMs: WEBGPU_LOAD_TIMEOUT_MS,
          maxMs: WEBGPU_LOAD_MAX_MS,
          onTimeout: (kind) =>
            loadTimeoutError(kind === 'stall' ? WEBGPU_LOAD_TIMEOUT_MS : WEBGPU_LOAD_MAX_MS, kind),
        })
      : null;
  const log = loadLog(loadTimeout?.progress);
  let wllama: Awaited<ReturnType<typeof createWllama>>;
  try {
    wllama = await createWllama({ suppressNativeLog: false, logger: log.logger });
  } catch (error) {
    loadTimeout?.stop();
    throw error;
  }

  lastWebGpuLines = [];
  const gProbe = globalThis as {
    __SAKUTTO_WEBGPU_DEBUG__?: unknown;
    __SAKUTTO_WEBGPU_CACHED_PROBE__?: string;
  };
  if (selection.backend === 'webgpu' && !gProbe.__SAKUTTO_WEBGPU_DEBUG__) {
    const cachedToken = readCachedWebGpuProbe(adapterKey, now());
    if (cachedToken) gProbe.__SAKUTTO_WEBGPU_CACHED_PROBE__ = cachedToken;
    else delete gProbe.__SAKUTTO_WEBGPU_CACHED_PROBE__;
  } else {
    delete gProbe.__SAKUTTO_WEBGPU_CACHED_PROBE__;
  }
  try {
    await loadModelWithTimeout(
      wllama.loadModel([file], {
        n_ctx: selection.nCtx,
        n_threads:
          globalThis.crossOriginIsolated === true || selection.sharedMemory !== false
            ? selection.nThreads
            : 1,
        n_gpu_layers: selection.nGpuLayers,
        n_parallel: selection.nParallel,
        /**
         * Ask llama.cpp for its full-size SWA cache.
         *
         * PLaMo 3 declares `attention.sliding_window: 2048`, so by default llama.cpp sizes the
         * SWA half of the attention cache to that window. The flag is kept for the measured
         * speed, not for the allocation: long-article fixture, `pnpm bench:live`, 4
         * interleaved rounds on an RTX 4070 Ti SUPER, first visible paragraph 813 ms -> 326 ms
         * and full page 19489 ms -> 15863 ms. Twenty-four paragraphs back to back: 15560 ms ->
         * 11088 ms.
         *
         * The gain is in prompt processing, not decode: a fixed 50-token prompt on the shipped
         * options went from a 155 ms median to 52 ms while predicted time did not move, and the
         * effect also appears on a single sequence with `n_gpu_layers` 0.
         *
         * What this is not: at this tier's options — `n_ctx` 4096 over two sequences, so
         * `n_ctx_seq` 2048 — llama.cpp reports the same SWA cache either way, 2048 cells and a
         * 28 MiB WebGPU buffer, because it already sizes the window as
         * `min(n_ctx_seq, n_swa + n_ubatch)`. Do not describe the gain as the rotation
         * disappearing: the allocation is identical, and the saving upstream's `--swa-full`
         * gives other models is not what is being measured here. The window the model can see
         * is unchanged either way, since every token a sequence could reach was already inside
         * it.
         */
        swa_full: true,
        ...(selection.nParallel > 1 ? { cont_batching: true } : {}),
        ctx_shift: false,
        log_level: LOG_LEVEL_INFO,
      }),
      selection.backend,
      WEBGPU_LOAD_TIMEOUT_MS,
      loadTimeout ?? undefined,
    );
  } catch (error) {
    loadTimeout?.stop();
    log.stop();
    lastWebGpuLines = log.lines.slice();
    if (selection.backend === 'webgpu') clearCachedWebGpuProbe();
    await wllama.exit().catch(() => undefined);
    if (isEngineError(error) && error.code === 'gpu-unavailable') throw error;
    throw new EngineError('model-load-failed', 'The translation model could not be loaded.', {
      cause: error,
      detail:
        gpuFailureExcerpt(log.lines) ?? (error instanceof Error ? error.message : String(error)),
    });
  }
  log.stop();
  lastWebGpuLines = log.lines.slice();

  if (selection.backend === 'webgpu' && gpuEvidence(log.lines) === 'missing') {
    clearCachedWebGpuProbe();
    await wllama.exit().catch(() => undefined);
    const detail = gpuFailureExcerpt(log.lines);
    throw new EngineError(
      'gpu-unavailable',
      'WebGPU was requested but llama.cpp did not place the model on a GPU.',
      detail ? { detail } : undefined,
    );
  }
  if (selection.backend === 'webgpu' && !gProbe.__SAKUTTO_WEBGPU_DEBUG__) {
    saveCachedWebGpuProbe(log.lines, adapterKey, now());
  }

  const gate = new CompletionGate(selection.nParallel);
  // The first call to see the runtime stop fails every other call too, on every backend:
  // reloading terminates the worker, and a call still waiting on it would never settle. Calls
  // made after that fail at once instead of starting on a worker that has already failed.
  let stopCause: { error: unknown } | null = null;
  const stop = new AbortController();
  const noteStop = (error: unknown): void => {
    if (stopCause) return;
    if (selection.backend === 'webgpu' && isGpuDeviceLoss(error)) clearCachedWebGpuProbe();
    stopCause = { error };
    stop.abort(error);
  };
  const stoppedError = (error: unknown): EngineError =>
    isAbortError(error) ? abortError() : runtimeStopError(selection.backend, error);

  const tokenize = wllama.tokenize
    ? async (text: string): Promise<number> => {
        if (stopCause) throw stoppedError(stopCause.error);
        let ids: number[] | number;
        try {
          ids = await watchRuntimeStop(wllama.tokenize!(text), stop.signal);
        } catch (error) {
          if (isRuntimeDead(error)) noteStop(error);
          else if (!isAbortError(error)) throw error;
          throw stoppedError(error);
        }
        if (Array.isArray(ids)) return Math.max(1, ids.length);
        const counted = Number(ids);
        return Number.isFinite(counted) && counted >= 1 ? Math.ceil(counted) : 1;
      }
    : undefined;

  return {
    backend: selection.backend,
    threads: selection.nThreads,
    parallel: selection.nParallel,
    ...(tokenize ? { tokenize } : {}),
    get stopped(): boolean {
      return stopCause !== null;
    },
    async complete(request: CompletionRequest): Promise<CompletionResult> {
      let hitMaxTokens = false;
      await gate.exclusive(async () => {
        if (request.signal.aborted) throw abortError();
        if (stopCause) throw stoppedError(stopCause.error);
        request.onStart?.();
        try {
          let emitted = 0;
          let finishReason: string | null = null;
          const completion = wllama.createCompletion({
            prompt: request.prompt,
            abortSignal: request.signal,
            max_tokens: request.maxTokens,
            temperature: 0,
            // A finished request that asks for no reuse gives back its cells (patch 0005); cells
            // left by idle slots would widen every attention step of the requests still running.
            cache_prompt: selection.nParallel === 1,
            stop: [...TRANSLATION_STOP_TOKENS],
            stream: true,
            onData: (chunk) => {
              const choice = chunk.choices?.[0];
              const reason = choice?.finish_reason;
              if (typeof reason === 'string' && reason.length > 0) finishReason = reason;
              if (choice?.text) emitted += 1;
              forwardCompletionToken(request.signal, choice?.text, request.onToken);
            },
          });
          await watchRuntimeStop(completion, stop.signal);
          if (request.signal.aborted) throw abortError();
          hitMaxTokens =
            finishReason === 'length' || (finishReason !== 'stop' && emitted >= request.maxTokens);
        } catch (error) {
          // Recorded even for a request that was cancelled meanwhile, so the next one does not
          // start on the stopped worker.
          if (isRuntimeDead(error)) noteStop(error);
          if (isAbortError(error) || request.signal.aborted) throw abortError();
          if (isRuntimeDead(error)) throw runtimeStopError(selection.backend, error);
          throw new EngineError('model-load-failed', 'The translation request failed.', {
            cause: error,
          });
        }
      }, request.alone === true);
      return { hitMaxTokens };
    },
    async dispose(): Promise<void> {
      // Terminating the worker leaves its pending calls unanswered. They end as aborted, so a
      // request running when the tier or the model changes is not left waiting forever.
      noteStop(abortError('The translation runtime was released.'));
      await wllama.exit();
    },
  };
}
