export type ComputeTier = 'g' | 'c8' | 'c4' | 'c1';

export type BackendKind = 'webgpu' | 'cpu-wasm' | 'local-server';

export const CONTEXT_TOKENS = 2048;

export const WEBGPU_ALL_LAYERS = 99999;

/**
 * A WebGPU decode step costs about the same for one token as for many, so sequences advance
 * together. The scheduler used to start them in waves only, because a prompt that joined
 * mid-wave made every step of the sequences already generating as slow as a prefill. See
 * `refillsFreeSlots` for where that no longer holds.
 *
 * The width depends on ggml's integer shaders, which only some GPUs get. Without them, up to
 * four rows still use the vector shader and a fifth falls to the tiled one. Long article on
 * an RTX 4090 with the integer shaders forced off: 1 slot 8.1 s, 4 slots 3.7 s, 16 slots 5.2 s.
 * Sixteen slots are kept to the GPUs they have been measured on; see `supportsFastBatches`.
 */
const WEBGPU_SLOTS_FAST = 16;
const WEBGPU_SLOTS_PLAIN = 4;
/** One sequence: smaller KV, used after a wide WebGPU load failed. */
const WEBGPU_SLOTS_CONSERVATIVE = 1;
/** Multi-core CPU tiers run parallel slots to exploit 4-column WASM SIMD GEMM weight reuse. */
const CPU_SLOTS_C8 = 4;
const CPU_SLOTS_C4 = 4;
// llama.cpp divides n_ctx across parallel slots. A piece of text fits well inside 1024.
export const WEBGPU_CONTEXT_PER_SLOT = 1024;
const CPU_CONTEXT_PER_SLOT_C8 = 1024;
const CPU_CONTEXT_PER_SLOT_C4 = 1024;
/**
 * CPU threads beside a WebGPU load. Every layer is on the GPU, so the CPU has little to do in
 * a decode step, and llama.cpp's worker threads spend the rest of it spinning: ggml polls for
 * the next graph before it sleeps, and its pause hint compiles to nothing in WASM. Eight
 * threads used 6.7 s of CPU in the engine process for a 1.9 s translation of the long-article
 * fixture; one thread used 1.0 s. Nothing got slower: first text, viewport and full page on
 * five fixtures and eight saved real pages stayed inside the run-to-run spread, and the engine
 * alone returned the same texts in the same time with 16, 4 and 1 slots (RTX 4090, interleaved
 * rounds). Firefox already runs WebGPU with one thread, because it has no shared memory.
 */
const WEBGPU_THREADS = 1;

/**
 * Whether the scheduler runs in its `staged` mode, where after a staged start a free slot
 * takes the next job while the other sequences are still generating, instead of waiting for
 * the whole wave. With the wllama patches that return a waiting result
 * before the next decode step and skip the masked tiles of flash attention
 * (docs/BUILDING.md), a prompt that joins costs the others about one step. A wave left the
 * slots of its shorter jobs empty until its longest job had finished.
 *
 * Measured on an RTX 4090 only. It goes with the sixteen slots, which `supportsFastBatches`
 * gives to NVIDIA GPUs with the integer shaders. Four slots have not been measured this way
 * and keep their waves.
 */
export function refillsFreeSlots(backend: BackendKind, parallel: number): boolean {
  return (
    (backend === 'webgpu' && parallel === WEBGPU_SLOTS_FAST) ||
    (backend === 'cpu-wasm' && parallel > 1)
  );
}

export interface BackendProbe {
  webgpu: boolean;
  hardwareConcurrency: number;
  /** The GPU has been measured at the full width. Any other GPU gets the narrower one. */
  fastBatches?: boolean;
  /**
   * SharedArrayBuffer / wasm threads. Firefox extension pages are never
   * `crossOriginIsolated`, so this is false there and CPU is one thread. There is no safe
   * extension-side switch that makes pthreads available without COOP/COEP, and forcing a
   * larger `n_threads` there cannot start workers. Firefox's faster path is WebGPU (see
   * `docs/FIREFOX.md`); this flag must not lower Chrome's measured thread count.
   */
  sharedMemory?: boolean;
}

export interface BackendSelection {
  tier: ComputeTier;
  backend: BackendKind;
  nGpuLayers: number;
  nThreads: number;
  nParallel: number;
  nCtx: number;
  sharedMemory?: boolean;
  /**
   * WebGPU only: the threads this machine gives a CPU load. `nThreads` is one beside the GPU,
   * so a fallback to the CPU cannot read the size of the machine from it.
   */
  cpuThreads?: number;
}

function clampThreads(requested: number, hardwareConcurrency: number): number {
  const cores = Number.isFinite(hardwareConcurrency) ? Math.floor(hardwareConcurrency) : 4;
  return Math.max(1, Math.min(requested, Math.max(1, cores)));
}

/**
 * Half the logical cores, which is the physical core count on SMT CPUs, between 8 and 16.
 * On a 32-thread desktop, 16 threads decoded 60 tokens/s where 8 decoded 43 (SIMD build,
 * Q4_K_M), so a large CPU is not held to eight. A machine with 16 or fewer threads keeps 8.
 */
function largeCpuThreads(hardwareConcurrency: number): number {
  const cores = Number.isFinite(hardwareConcurrency) ? Math.floor(hardwareConcurrency) : 4;
  return clampThreads(Math.min(16, Math.max(8, Math.floor(cores / 2))), cores);
}

function withMemory(selection: BackendSelection, probe: BackendProbe): BackendSelection {
  return probe.sharedMemory === false ? { ...selection, sharedMemory: false } : selection;
}

function singleThreadCpu(probe: BackendProbe): BackendSelection {
  return withMemory(
    {
      tier: 'c1',
      backend: 'cpu-wasm',
      nGpuLayers: 0,
      nThreads: 1,
      nParallel: 1,
      nCtx: CONTEXT_TOKENS,
    },
    probe,
  );
}

/** The CPU tiers keep one sequence: there, each sequence costs its full compute. */
export function selectBackend(probe: BackendProbe): BackendSelection {
  if (probe.sharedMemory === false && !probe.webgpu) {
    return singleThreadCpu(probe);
  }

  if (probe.webgpu) {
    const slots = probe.fastBatches === true ? WEBGPU_SLOTS_FAST : WEBGPU_SLOTS_PLAIN;
    return withMemory(
      {
        tier: 'g',
        backend: 'webgpu',
        nGpuLayers: WEBGPU_ALL_LAYERS,
        nThreads: WEBGPU_THREADS,
        cpuThreads: clampThreads(8, probe.hardwareConcurrency),
        nParallel: slots,
        nCtx: WEBGPU_CONTEXT_PER_SLOT * slots,
      },
      probe,
    );
  }

  if (probe.hardwareConcurrency >= 8) {
    return withMemory(
      {
        tier: 'c8',
        backend: 'cpu-wasm',
        nGpuLayers: 0,
        nThreads: largeCpuThreads(probe.hardwareConcurrency),
        nParallel: CPU_SLOTS_C8,
        nCtx: CPU_CONTEXT_PER_SLOT_C8 * CPU_SLOTS_C8,
      },
      probe,
    );
  }

  return withMemory(
    {
      tier: 'c4',
      backend: 'cpu-wasm',
      nGpuLayers: 0,
      nThreads: clampThreads(4, probe.hardwareConcurrency),
      nParallel: CPU_SLOTS_C4,
      nCtx: CPU_CONTEXT_PER_SLOT_C4 * CPU_SLOTS_C4,
    },
    probe,
  );
}

export type TierPreference = 'auto' | ComputeTier;

/** Resolves the settings choice. `auto` keeps the probe; the others force that tier. */
export function selectionForTier(
  preference: TierPreference,
  probe: BackendProbe,
): BackendSelection {
  if (preference === 'auto') return selectBackend(probe);
  if (preference === 'g') {
    return selectBackend({ ...probe, webgpu: true });
  }
  if (preference === 'c8') {
    if (probe.sharedMemory === false) return singleThreadCpu(probe);
    return withMemory(
      {
        tier: 'c8',
        backend: 'cpu-wasm',
        nGpuLayers: 0,
        nThreads: largeCpuThreads(probe.hardwareConcurrency),
        nParallel: CPU_SLOTS_C8,
        nCtx: CPU_CONTEXT_PER_SLOT_C8 * CPU_SLOTS_C8,
      },
      probe,
    );
  }

  if (preference === 'c1' || probe.sharedMemory === false) {
    return singleThreadCpu(probe);
  }

  return withMemory(
    {
      tier: 'c4',
      backend: 'cpu-wasm',
      nGpuLayers: 0,
      nThreads: clampThreads(4, probe.hardwareConcurrency),
      nParallel: CPU_SLOTS_C4,
      nCtx: CPU_CONTEXT_PER_SLOT_C4 * CPU_SLOTS_C4,
    },
    probe,
  );
}

export function cpuFallback(selection: BackendSelection): BackendSelection | null {
  if (selection.backend === 'cpu-wasm') return null;
  return selectBackend({
    webgpu: false,
    hardwareConcurrency: selection.cpuThreads ?? selection.nThreads,
    ...(selection.sharedMemory === undefined ? {} : { sharedMemory: selection.sharedMemory }),
  });
}

/**
 * True when a WebGPU load ended on the CPU. A manual CPU choice is the same backend on
 * both sides, so it must not be reported as "WebGPU could not load the model".
 */
export function isGpuLoadFallback(requested: BackendSelection, loaded: BackendSelection): boolean {
  return requested.backend === 'webgpu' && loaded.backend === 'cpu-wasm';
}

/**
 * The next lighter place to run after `selection` failed: four slots, then one
 * conservative WebGPU slot, then the CPU.
 */
export function lighterSelection(selection: BackendSelection): BackendSelection | null {
  if (selection.backend === 'webgpu' && selection.nParallel > WEBGPU_SLOTS_PLAIN) {
    return {
      ...selection,
      nParallel: WEBGPU_SLOTS_PLAIN,
      nCtx: WEBGPU_CONTEXT_PER_SLOT * WEBGPU_SLOTS_PLAIN,
    };
  }
  if (selection.backend === 'webgpu' && selection.nParallel > WEBGPU_SLOTS_CONSERVATIVE) {
    return {
      ...selection,
      nParallel: WEBGPU_SLOTS_CONSERVATIVE,
      nCtx: WEBGPU_CONTEXT_PER_SLOT * WEBGPU_SLOTS_CONSERVATIVE,
    };
  }
  return cpuFallback(selection);
}

/** Losses further apart than this are unrelated, such as a driver update or a resume from sleep. */
export const GPU_LOSS_WINDOW_MS = 120_000;

/** A lone GPU loss reloads the same way. A second soon after means this load is too heavy. */
export function selectionAfterGpuLoss(
  selection: BackendSelection,
  sinceLastLossMs: number,
): BackendSelection {
  if (sinceLastLossMs >= GPU_LOSS_WINDOW_MS) return selection;
  return lighterSelection(selection) ?? selection;
}

/**
 * Remembers when the GPU was last lost, so a second GPU loss within `GPU_LOSS_WINDOW_MS` picks a
 * lighter selection. Choosing a tier again forgets earlier losses: the first loss after it
 * reloads the chosen tier as it is instead of stepping down at once.
 */
export class GpuLossHistory {
  private lastLossAt = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;

  // A plain field instead of a parameter property: `scripts/bench/translation-equality.ts` loads
  // this file with Node's type stripping, which does not accept parameter properties.
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Records a GPU loss now and returns where the model loads next. */
  recordLoss(selection: BackendSelection): BackendSelection {
    const now = this.now();
    const next = selectionAfterGpuLoss(selection, now - this.lastLossAt);
    this.lastLossAt = now;
    return next;
  }

  forgetLosses(): void {
    this.lastLossAt = Number.NEGATIVE_INFINITY;
  }
}
