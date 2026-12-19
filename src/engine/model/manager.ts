import {
  ModelManager as ModelStoreManager,
  type ModelManagerOptions,
} from '@sakutto/models/manager';
import { abortError } from '@sakutto/core/engine/errors';
import type { BackendSelection } from '@sakutto/core/engine/in-browser/backend';
import type { LlamaRuntime } from '../in-browser/runtime';
import type { ModelStatus } from '@sakutto/models/status';
import { DEFAULT_MODEL_ID, type ModelId } from '@sakutto/models/catalog';

export {
  INTEGRITY_SIZE_ERROR,
  INTEGRITY_DIGEST_ERROR,
  INTEGRITY_REVISION_ERROR,
  isModelIntegrityError,
} from '@sakutto/models/manager';

export interface LoadedModel {
  id: ModelId;
  runtime: LlamaRuntime;
  selection: BackendSelection;
}

interface RuntimeModelManagerOptions extends ModelManagerOptions {
  createRuntime: (blob: Blob, selection: BackendSelection) => Promise<LlamaRuntime>;
}

interface ModelDeletion {
  pending: Promise<void> | null;
  // Only the head of loadChain can be waiting on a deletion.
  wake: (() => void) | null;
}

export class ModelManager extends ModelStoreManager {
  // Capture the store generation at publication, not at disposal: deletion may already
  // have begun by the time another caller initiates release.
  private loaded: { model: LoadedModel; deletion: ModelDeletion | undefined } | null = null;
  private loadChain: Promise<void> = Promise.resolve();
  private generation = 0;
  private readonly deletions = new Map<ModelId, ModelDeletion>();
  private beforeLoading: ModelStatus | null = null;
  private readonly queued = new Set<{
    id: ModelId;
    selection: BackendSelection;
    cancelled: () => boolean;
  }>();
  private readonly createRuntime: RuntimeModelManagerOptions['createRuntime'];

  constructor(options: RuntimeModelManagerOptions) {
    super(options);
    this.createRuntime = options.createRuntime;
  }

  get loadedModel(): LoadedModel | null {
    return this.loaded?.model ?? null;
  }

  protected override get loadedId(): ModelId | undefined {
    return this.loadedModel?.id;
  }

  protected override unloadModel(): Promise<void> {
    // Storage removes one model, not unrelated work queued for another one.
    return this.releaseLoaded();
  }

  override deleteModel(modelId: ModelId): Promise<void> {
    // The store sees only a fully loaded model. Fence earlier opens and native loads too.
    // New requests for this id must wait until the store has actually removed the file.
    if (this.beforeLoading?.id === modelId) this.beforeLoading = null;
    const previous = this.deletions.get(modelId);
    previous?.wake?.();
    const deletion: ModelDeletion = { pending: null, wake: null };
    this.deletions.set(modelId, deletion);

    // Start the first removal in the calling turn, before a folder refresh can swap stores.
    // A second removal queued against the old store must not target its replacement.
    const store = this.primaryStore;
    const remove = (): Promise<void> => {
      if (store !== this.primaryStore) throw abortError();
      return super.deleteModel(modelId);
    };
    const removing = previous?.pending ? previous.pending.then(remove) : remove();
    const finish = (): void => {
      deletion.pending = null;
      deletion.wake?.();
    };
    deletion.pending = removing.then(finish, finish);
    return removing;
  }

  modelBlob(modelId: ModelId = DEFAULT_MODEL_ID): Promise<Blob> {
    return this.open(modelId);
  }

  unload(): Promise<void> {
    // Invalidate requests already queued as well as the one in createRuntime. Do not
    // wait on a native load to finish before acknowledging a release or model switch.
    this.generation += 1;
    for (const deletion of this.deletions.values()) deletion.wake?.();
    this.cancelLoading();
    return this.releaseLoaded();
  }

  private cancelLoading(): void {
    const status = this.beforeLoading;
    this.beforeLoading = null;
    if (status) this.notify(status);
  }

  private async releaseLoaded(): Promise<void> {
    if (!this.loaded) return;
    const { model: current, deletion } = this.loaded;
    this.loaded = null;

    try {
      await current.runtime.dispose();
    } catch {
      // A runtime that fails to dispose is already unusable.
    }

    if (
      deletion !== this.deletions.get(current.id) ||
      this.loadedModel?.id === current.id ||
      this.beforeLoading?.id === current.id
    )
      return;
    const entry = this.entry(current.id);
    this.notify({
      id: current.id,
      state: 'ready',
      received: entry.size,
      total: entry.size,
      progress: 1,
    });
  }

  async ensureLoaded(
    modelId: ModelId,
    selection: BackendSelection,
    options: { signal?: AbortSignal } = {},
  ): Promise<LoadedModel> {
    const generation = this.generation;
    const deletion = this.deletions.get(modelId);
    const invalidated = (): boolean =>
      generation !== this.generation || deletion !== this.deletions.get(modelId);
    const cancelled = (): boolean => invalidated() || options.signal?.aborted === true;
    const request = { id: modelId, selection, cancelled };
    this.queued.add(request);
    const run = async (): Promise<LoadedModel> => {
      this.queued.delete(request);
      if (cancelled()) throw abortError();
      if (deletion?.pending) {
        // A cancelled wait must not hold the global load queue behind slow folder I/O.
        await new Promise<void>((resolve) => {
          const wake = (): void => {
            options.signal?.removeEventListener('abort', wake);
            deletion.wake = null;
            resolve();
          };
          deletion.wake = wake;
          options.signal?.addEventListener('abort', wake, { once: true });
        });
        if (cancelled()) throw abortError();
      }
      const current = this.loadedModel;
      if (
        current &&
        current.runtime.stopped !== true &&
        this.matchesLoaded(current, modelId, selection)
      )
        return current;

      await this.releaseLoaded();
      if (cancelled()) throw abortError();
      const total = this.entry(modelId).size;
      let runtime: LlamaRuntime;
      try {
        const blob = await this.open(modelId, {
          ...options,
          onOpen: (status) => {
            if (cancelled()) return;
            this.beforeLoading = status;
            this.notify({
              id: modelId,
              state: 'loading',
              received: status.received,
              total,
              progress: 1,
            });
          },
        });
        if (cancelled()) throw abortError();
        runtime = await this.createRuntime(blob, selection);
      } catch (error) {
        // A late GPU failure on a released model must not start another fallback load.
        if (cancelled()) {
          this.cancelLoading();
          throw abortError();
        }
        this.beforeLoading = null;
        throw error;
      }

      if (invalidated() || (options.signal?.aborted && !this.nextNeeds(modelId, selection))) {
        this.cancelLoading();
        await runtime.dispose().catch(() => undefined);
        throw abortError();
      }
      this.beforeLoading = null;
      const loaded: LoadedModel = { id: modelId, runtime, selection };
      this.loaded = { model: loaded, deletion };
      this.notify({ id: modelId, state: 'loaded', received: total, total, progress: 1 });
      if (cancelled()) throw abortError();
      return loaded;
    };

    const result = this.loadChain.then(run, run);
    this.loadChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** An overlapping warm-up and translation can share a finished load even if one cancels. */
  private nextNeeds(modelId: ModelId, selection: BackendSelection): boolean {
    for (const request of this.queued) {
      if (!request.cancelled()) return this.matchesLoaded(request, modelId, selection);
    }
    return false;
  }

  private matchesLoaded(
    loaded: Pick<LoadedModel, 'id' | 'selection'>,
    modelId: ModelId,
    selection: BackendSelection,
  ): boolean {
    return (
      loaded.id === modelId &&
      loaded.selection.backend === selection.backend &&
      loaded.selection.nThreads === selection.nThreads &&
      loaded.selection.nGpuLayers === selection.nGpuLayers &&
      loaded.selection.nParallel === selection.nParallel &&
      loaded.selection.nCtx === selection.nCtx
    );
  }
}
