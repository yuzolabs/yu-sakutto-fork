import type { EngineKind } from '../types';
import type { CachedTranslation, CachedTranslationEntry, TranslationCacheStore } from './store';

export interface TranslationCacheOptions {
  maxEntries?: number;
  /** Maximum synchronous in-memory entries, capped at 2,000. Set to 0 to disable L1 and write through to the store. */
  l1MaxEntries?: number;
  now?: () => number;
  refreshOnHit?: boolean;
}

const DEFAULT_MAX_ENTRIES = 5000;
const L1_MAX_ENTRIES = 2000;
const WRITE_BEHIND_DELAY_MS = 100;
const WRITE_BEHIND_BATCH_SIZE = 32;
const PRUNE_EVERY_PUTS = 100;

interface WriteBehindState {
  pendingWrites: Map<string, CachedTranslation>;
  inFlightWrites: Map<string, CachedTranslation>;
  timer: ReturnType<typeof setTimeout> | null;
  flushScheduled: boolean;
  chain: Promise<void>;
  generation: number;
}

function enqueueWrites(
  state: WriteBehindState,
  store: TranslationCacheStore,
  writes: Array<[string, CachedTranslation]>,
): Promise<void> {
  const generation = state.generation;
  const entries: CachedTranslationEntry[] = writes.map(([key, value]) => ({
    key,
    ...value,
  }));
  if (entries.length === 0) return state.chain;

  for (const [key, value] of writes) state.inFlightWrites.set(key, value);

  const operation = state.chain.then(async () => {
    try {
      if (generation !== state.generation) return;
      try {
        if (store.putMany) {
          await store.putMany(entries);
        } else {
          await Promise.all(
            entries.map((entry) => {
              const { key, ...value } = entry;
              return store.put(key, value);
            }),
          );
        }
      } catch {
        // The cache is an optimization; persistence failures must not affect translation.
      }
    } finally {
      for (const [key, value] of writes) {
        if (state.inFlightWrites.get(key) === value) state.inFlightWrites.delete(key);
      }
    }
  });
  state.chain = operation;
  return operation;
}

export class TranslationCache {
  private readonly maxEntries: number;
  private readonly l1MaxEntries: number;
  private readonly now: () => number;
  private readonly refreshOnHit: boolean;
  private readonly l1 = new Map<string, CachedTranslation>();
  private readonly writeBehind: WriteBehindState = {
    pendingWrites: new Map(),
    inFlightWrites: new Map(),
    timer: null,
    flushScheduled: false,
    chain: Promise.resolve(),
    generation: 0,
  };
  private putsSincePrune = 0;

  constructor(
    private readonly store: TranslationCacheStore,
    options: TranslationCacheOptions = {},
  ) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.l1MaxEntries = Math.min(
      L1_MAX_ENTRIES,
      Math.max(0, options.l1MaxEntries ?? L1_MAX_ENTRIES),
    );
    this.now = options.now ?? Date.now;
    this.refreshOnHit = options.refreshOnHit ?? true;
  }

  async get(key: string): Promise<{ text: string; engine: EngineKind } | undefined> {
    return (await this.getMany([key])).get(key);
  }

  async getMany(
    keys: readonly string[],
  ): Promise<Map<string, { text: string; engine: EngineKind }>> {
    const hits = new Map<string, CachedTranslation>();
    const misses: string[] = [];
    const seen = new Set<string>();

    for (const key of keys) {
      if (seen.has(key)) continue;
      seen.add(key);
      const hit = this.readL1(key);
      if (hit) {
        hits.set(key, hit);
        continue;
      }
      const pending = this.readWriteBehind(key);
      if (pending) {
        hits.set(key, pending);
      } else {
        misses.push(key);
      }
    }

    if (misses.length > 0) {
      const readGeneration = this.writeBehind.generation;
      const stored = await this.readStore(misses);
      for (const [key, hit] of stored) {
        const current = this.readL1(key) ?? this.readWriteBehind(key);
        if (current) {
          hits.set(key, current);
        } else if (readGeneration === this.writeBehind.generation) {
          hits.set(key, this.promoteL1(key, hit));
        } else {
          hits.set(key, { ...hit });
        }
      }
    }

    const result = new Map<string, { text: string; engine: EngineKind }>();
    for (const key of keys) {
      if (result.has(key)) continue;
      const hit = hits.get(key);
      if (hit) result.set(key, { text: hit.text, engine: hit.engine });
    }
    return result;
  }

  async put(key: string, text: string, engine: EngineKind): Promise<void> {
    await this.writeEntries([{ key, text, engine }]);
  }

  async putMany(
    entries: readonly { key: string; text: string; engine: EngineKind }[],
  ): Promise<void> {
    await this.writeEntries(entries);
  }

  /** Flushes pending writes, then removes the least recently used rows beyond the limit. */
  async prune(): Promise<void> {
    this.putsSincePrune = 0;
    try {
      await this.flush();
      await this.store.prune(this.maxEntries);
      this.trimL1(Math.min(this.maxEntries, this.l1MaxEntries));
    } catch {
      // The cache is an optimization; failures must not affect translation.
    }
  }

  async clear(): Promise<void> {
    this.writeBehind.generation += 1;
    this.cancelWriteTimer();
    this.l1.clear();
    this.writeBehind.pendingWrites.clear();
    this.writeBehind.inFlightWrites.clear();
    this.putsSincePrune = 0;

    const operation = this.writeBehind.chain.then(() => this.store.clear());
    this.writeBehind.chain = operation.catch(() => undefined);
    await operation;
  }

  async flush(): Promise<void> {
    await this.flushWrites();
    await this.writeBehind.chain;
  }

  private async writeEntries(
    entries: readonly { key: string; text: string; engine: EngineKind }[],
  ): Promise<void> {
    const writes = new Map<string, CachedTranslation>();
    for (const { key, text, engine } of entries) {
      const timestamp = this.now();
      const value: CachedTranslation = {
        text,
        engine,
        createdAt: timestamp,
        lastUsedAt: timestamp,
      };
      writes.set(key, value);
      this.writeL1(key, value);
      this.putsSincePrune += 1;
    }

    const writeList = [...writes];
    if (this.l1MaxEntries === 0) {
      await enqueueWrites(this.writeBehind, this.store, writeList);
    } else {
      for (const [key, value] of writeList) this.queueWrite(key, value);
    }
    if (this.putsSincePrune >= PRUNE_EVERY_PUTS) void this.prune();
  }

  private async readStore(keys: readonly string[]): Promise<Map<string, CachedTranslation>> {
    const result = new Map<string, CachedTranslation>();
    try {
      if (this.store.getMany) {
        return await this.store.getMany(keys);
      }
      await Promise.all(
        keys.map(async (key) => {
          try {
            const hit = await this.store.get(key);
            if (hit) result.set(key, hit);
          } catch {
            // A cache miss must not affect translation.
          }
        }),
      );
    } catch {
      // Same as above.
    }
    return result;
  }

  private readL1(key: string): CachedTranslation | undefined {
    const hit = this.l1.get(key);
    if (!hit) return undefined;

    this.l1.delete(key);
    hit.lastUsedAt = this.now();
    this.l1.set(key, hit);
    if (this.refreshOnHit) this.queueWrite(key, hit);
    return { ...hit };
  }

  private readWriteBehind(key: string): CachedTranslation | undefined {
    const hit = this.writeBehind.pendingWrites.get(key) ?? this.writeBehind.inFlightWrites.get(key);
    if (!hit) return undefined;
    if (this.refreshOnHit) hit.lastUsedAt = this.now();
    return { ...hit };
  }

  private promoteL1(key: string, stored: CachedTranslation): CachedTranslation {
    const value = { ...stored, lastUsedAt: this.now() };
    this.writeL1(key, value);
    if (this.refreshOnHit && this.l1MaxEntries > 0) this.queueWrite(key, value);
    return { ...value };
  }

  private writeL1(key: string, value: CachedTranslation): void {
    if (this.l1MaxEntries === 0) return;
    this.l1.delete(key);
    this.l1.set(key, { ...value });
    this.trimL1(this.l1MaxEntries);
  }

  private trimL1(maxEntries: number): void {
    while (this.l1.size > maxEntries) {
      const oldest = this.l1.keys().next();
      if (oldest.done) break;
      this.l1.delete(oldest.value);
    }
  }

  private queueWrite(key: string, value: CachedTranslation): void {
    this.writeBehind.pendingWrites.set(key, { ...value });
    if (this.writeBehind.pendingWrites.size >= WRITE_BEHIND_BATCH_SIZE) {
      this.scheduleMicrotaskFlush();
    } else {
      this.scheduleWriteTimer();
    }
  }

  private scheduleWriteTimer(): void {
    if (this.writeBehind.timer) return;
    this.writeBehind.timer = setTimeout(() => {
      this.writeBehind.timer = null;
      void this.flushWrites();
    }, WRITE_BEHIND_DELAY_MS);
  }

  private scheduleMicrotaskFlush(): void {
    if (this.writeBehind.flushScheduled) return;
    this.writeBehind.flushScheduled = true;
    queueMicrotask(() => {
      this.writeBehind.flushScheduled = false;
      void this.flushWrites();
    });
  }

  private cancelWriteTimer(): void {
    if (!this.writeBehind.timer) return;
    clearTimeout(this.writeBehind.timer);
    this.writeBehind.timer = null;
  }

  private flushWrites(): Promise<void> {
    this.cancelWriteTimer();

    const writes = [...this.writeBehind.pendingWrites];
    this.writeBehind.pendingWrites.clear();
    if (writes.length === 0) return this.writeBehind.chain;
    return enqueueWrites(this.writeBehind, this.store, writes);
  }
}
