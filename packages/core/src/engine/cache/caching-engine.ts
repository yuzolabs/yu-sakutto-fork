import type {
  Engine,
  EngineKind,
  IdentifiedEngine,
  TranslateOptions,
  TranslateSegment,
  TranslationChunk,
} from '../types';
import { TranslationCache } from './cache';
import { buildTranslationCacheKey } from './key';

/**
 * Decides whether a finished translation may be stored or served from the cache.
 * `source` is the original segment text.
 */
export type CacheAccept = (text: string, source: string, options: TranslateOptions) => boolean;

interface InflightResult {
  final: string;
  engine: EngineKind;
}

interface InflightEntry {
  priority: number;
  promise: Promise<InflightResult | null>;
  resolve: (result: InflightResult | null) => void;
  settled: boolean;
}

function createInflightEntry(priority: number): InflightEntry {
  let resolve!: (result: InflightResult | null) => void;
  const promise = new Promise<InflightResult | null>((res) => {
    resolve = res;
  });
  return { priority, promise, resolve, settled: false };
}

function settleInflight(entry: InflightEntry, result: InflightResult | null): void {
  if (entry.settled) return;
  entry.settled = true;
  entry.resolve(result);
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve) => {
    const onAbort = (): void => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then((value) => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    });
  });
}

export class CachingEngine implements IdentifiedEngine {
  private readonly inflight = new Map<string, InflightEntry>();

  constructor(
    private readonly inner: IdentifiedEngine,
    private readonly cache: TranslationCache,
    private readonly modelId: string | (() => string),
    private readonly backend: string | (() => string) = 'unspecified',
    private readonly accept?: CacheAccept,
  ) {}

  get kind() {
    return this.inner.kind;
  }

  async *translate(
    segments: readonly TranslateSegment[],
    options: TranslateOptions,
  ): AsyncIterable<TranslationChunk> {
    const misses: TranslateSegment[] = [];
    const keys = new Map<string, string>();
    const inflightKeys = new Map<string, string>();
    const sources = new Map<string, string>();
    const aliases = new Map<string, string[]>();
    const ownedInflight = new Map<string, InflightEntry>();
    const joined: Array<{
      segment: TranslateSegment;
      key: string;
      inflightKey: string;
      entry: InflightEntry;
    }> = [];
    const model = typeof this.modelId === 'function' ? this.modelId() : this.modelId;
    const backend = typeof this.backend === 'function' ? this.backend() : this.backend;
    const bypass = options.bypassCache === true;

    try {
      const prepared: Array<{ segment: TranslateSegment; key: string; inflightKey: string }> = [];
      for (const segment of segments) {
        if (options.signal.aborted) return;

        const key = buildTranslationCacheKey({
          model,
          backend,
          tgt: options.tgt,
          form: options.form,
          text: segment.text,
          src: options.src,
          glossary: options.glossary,
          context: options.context,
        });
        const inflightKey = key;
        keys.set(segment.id, key);
        inflightKeys.set(segment.id, inflightKey);
        sources.set(segment.id, segment.text);
        prepared.push({ segment, key, inflightKey });
      }

      const cacheHits = new Map<string, { text: string; engine: EngineKind }>();
      if (!bypass && prepared.length > 0) {
        const hits = await this.cache.getMany([...new Set(prepared.map(({ key }) => key))]);
        if (options.signal.aborted) return;
        for (const [key, hit] of hits) cacheHits.set(key, hit);
      }

      for (const { segment, key, inflightKey } of prepared) {
        if (options.signal.aborted) return;

        if (!bypass) {
          const hit = cacheHits.get(key);
          if (hit && this.accepts(hit.text, segment.text, options)) {
            yield { id: segment.id, final: hit.text, engine: hit.engine };
            continue;
          }
        }

        const copies = aliases.get(inflightKey);
        if (copies) {
          copies.push(segment.id);
          continue;
        }

        // Check in-flight coalescing synchronously after the cache lookup so concurrent
        // batches with identical strings do not launch duplicate model completions.
        // Never make a higher-priority request (smaller priority number) wait on a lower one.
        if (!bypass) {
          const existing = this.inflight.get(inflightKey);
          if (existing && !existing.settled && existing.priority <= options.priority) {
            joined.push({ segment, key, inflightKey, entry: existing });
            aliases.set(inflightKey, []);
            continue;
          }
        }

        aliases.set(inflightKey, []);
        misses.push(segment);

        if (!bypass && !this.inflight.has(inflightKey)) {
          const entry = createInflightEntry(options.priority);
          this.inflight.set(inflightKey, entry);
          ownedInflight.set(inflightKey, entry);
        }
      }

      if (misses.length > 0) {
        yield* this.runInner(
          misses,
          options,
          keys,
          inflightKeys,
          sources,
          aliases,
          ownedInflight,
          bypass,
        );
      }

      if (joined.length > 0 && !options.signal.aborted) {
        const fallbacks: TranslateSegment[] = [];
        for (const item of joined) {
          if (options.signal.aborted) return;
          const result = await awaitWithAbort(item.entry.promise, options.signal);
          if (options.signal.aborted) return;
          if (result && this.accepts(result.final, item.segment.text, options)) {
            const chunk: TranslationChunk = {
              id: item.segment.id,
              final: result.final,
              engine: result.engine,
            };
            yield chunk;
            for (const id of aliases.get(item.inflightKey) ?? []) {
              yield { ...chunk, id };
            }
          } else {
            fallbacks.push(item.segment);
          }
        }

        if (fallbacks.length > 0 && !options.signal.aborted) {
          yield* this.runInner(
            fallbacks,
            options,
            keys,
            inflightKeys,
            sources,
            aliases,
            ownedInflight,
            bypass,
          );
        }
      }
    } finally {
      for (const [inflightKey, entry] of ownedInflight) {
        if (this.inflight.get(inflightKey) === entry) {
          this.inflight.delete(inflightKey);
        }
        settleInflight(entry, null);
      }
    }
  }

  private async *runInner(
    segments: readonly TranslateSegment[],
    options: TranslateOptions,
    keys: ReadonlyMap<string, string>,
    inflightKeys: ReadonlyMap<string, string>,
    sources: ReadonlyMap<string, string>,
    aliases: ReadonlyMap<string, string[]>,
    ownedInflight: ReadonlyMap<string, InflightEntry>,
    bypass: boolean,
  ): AsyncIterable<TranslationChunk> {
    const inner: Engine = this.inner;
    for await (const chunk of inner.translate(segments, options)) {
      if (options.signal.aborted) return;
      const key = keys.get(chunk.id);
      const inflightKey = inflightKeys.get(chunk.id);
      const copies = inflightKey ? (aliases.get(inflightKey) ?? []) : [];
      const source = sources.get(chunk.id) ?? '';
      if (
        !bypass &&
        chunk.final !== undefined &&
        chunk.final.length > 0 &&
        key &&
        chunk.error !== true &&
        this.accepts(chunk.final, source, options)
      ) {
        const engine = chunk.engine ?? this.inner.kind;
        await this.cache.put(key, chunk.final, engine).catch(() => undefined);
        const owned = inflightKey ? ownedInflight.get(inflightKey) : undefined;
        if (owned) {
          if (this.inflight.get(inflightKey!) === owned) this.inflight.delete(inflightKey!);
          settleInflight(owned, { final: chunk.final, engine });
        }
      }
      yield chunk;
      for (const id of copies) {
        yield { ...chunk, id };
      }
    }
  }

  private accepts(text: string, source: string, options: TranslateOptions): boolean {
    return this.accept?.(text, source, options) ?? true;
  }
}
