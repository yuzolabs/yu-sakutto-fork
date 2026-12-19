import { describe, expect, it, vi } from 'vitest';
import { CachingEngine } from '@sakutto/core/engine/cache/caching-engine';
import { TranslationCache } from '@sakutto/core/engine/cache/cache';
import { buildTranslationCacheKey, glossaryVersion } from '@sakutto/core/engine/cache/key';
import {
  MemoryTranslationCacheStore,
  type CachedTranslation,
  type TranslationCacheStore,
} from '@sakutto/core/engine/cache/store';
import type { TranslateOptions } from '@sakutto/core/engine/types';
import { MAX_GLOSSARY_ENTRIES } from '@sakutto/core/shared/glossary';
import { collectChunks, fakeEngine } from './support/fakes';

function options(overrides: Partial<TranslateOptions> = {}): TranslateOptions {
  return {
    tgt: 'ja',
    form: 'polite',
    priority: 10,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function cachedTranslation(text: string, timestamp = 1): CachedTranslation {
  return { text, engine: 'plamo', createdAt: timestamp, lastUsedAt: timestamp };
}

describe('translation cache keys', () => {
  it('changes when the model, direction, form, glossary or text changes', () => {
    const base = {
      model: 'plamo-0.8b',
      tgt: 'ja',
      form: 'polite' as const,
      text: 'Sign in to continue',
      src: 'en',
    };
    const key = buildTranslationCacheKey(base);

    expect(buildTranslationCacheKey({ ...base })).toBe(key);
    expect(buildTranslationCacheKey({ ...base, model: 'chrome' })).not.toBe(key);
    expect(buildTranslationCacheKey({ ...base, tgt: 'en' })).not.toBe(key);
    expect(buildTranslationCacheKey({ ...base, form: 'plain' })).not.toBe(key);
    expect(buildTranslationCacheKey({ ...base, src: undefined })).not.toBe(key);
    expect(buildTranslationCacheKey({ ...base, text: 'Sign in' })).not.toBe(key);
    expect(buildTranslationCacheKey({ ...base, backend: 'webgpu' })).not.toBe(
      buildTranslationCacheKey({ ...base, backend: 'cpu-wasm' }),
    );
    expect(buildTranslationCacheKey({ ...base, src: 'en-US', tgt: 'ja-JP' })).toBe(key);
    expect(
      buildTranslationCacheKey({
        ...base,
        glossary: [{ source: 'Runner', target: 'ランナー機能' }],
      }),
    ).not.toBe(key);
  });

  it('keeps Japanese and Easy Japanese targets in separate cache entries', () => {
    const base = {
      model: 'plamo-0.8b',
      tgt: 'ja',
      form: 'polite' as const,
      text: 'Sign in to continue',
      src: 'en',
    };
    const japanese = buildTranslationCacheKey(base);
    const easy = buildTranslationCacheKey({ ...base, tgt: 'ja-easy' });

    expect(easy).not.toBe(japanese);
    expect(easy.split('|')[4]).toBe('ja-easy');
    expect(buildTranslationCacheKey({ ...base, tgt: 'JA_EASY' })).toBe(easy);
  });

  it('includes a SHA-256 hash of the source text', () => {
    const key = buildTranslationCacheKey({
      model: 'model',
      tgt: 'ja',
      form: 'polite',
      text: 'Hello.',
    });
    const segments = key.split('|');

    expect(segments).toHaveLength(8);
    expect(segments.at(-1)).toMatch(/^[0-9a-f]{64}$/);
    expect(segments.slice(0, 4)).toEqual(['v2', 'model', 'unspecified', 'auto']);
  });

  it('keeps a line translated with context apart from the same line without it', () => {
    const base = {
      model: 'plamo-0.8b',
      tgt: 'ja',
      form: 'polite' as const,
      text: 'It was light.',
      src: 'en',
    };
    const plain = buildTranslationCacheKey(base);
    const box = buildTranslationCacheKey({ ...base, context: 'The box weighed almost nothing.' });
    const room = buildTranslationCacheKey({ ...base, context: 'The room had huge windows.' });

    expect(new Set([plain, box, room]).size).toBe(3);
    expect(buildTranslationCacheKey({ ...base, context: 'The box weighed almost nothing.' })).toBe(
      box,
    );
    // No context, an empty one, and whitespace build the same prompt.
    expect(buildTranslationCacheKey({ ...base, context: undefined })).toBe(plain);
    expect(buildTranslationCacheKey({ ...base, context: '' })).toBe(plain);
    expect(buildTranslationCacheKey({ ...base, context: ' \n' })).toBe(plain);
    // Non-empty context is inserted verbatim into the prompt, so surrounding whitespace matters.
    expect(
      buildTranslationCacheKey({ ...base, context: 'The box weighed almost nothing.\n' }),
    ).not.toBe(box);
    expect(
      buildTranslationCacheKey({ ...base, context: ' The box weighed almost nothing.' }),
    ).not.toBe(box);
  });

  it('fingerprints the glossary independently of the cache key', () => {
    expect(glossaryVersion(undefined)).toBe('none');
    expect(glossaryVersion([])).toBe('none');
    expect(glossaryVersion([{ source: 'a', target: 'b' }])).toBe(
      glossaryVersion([{ source: 'a', target: 'b' }]),
    );
    expect(glossaryVersion([{ source: 'a', target: 'b' }])).not.toBe(
      glossaryVersion([{ source: 'b', target: 'a' }]),
    );
    expect(glossaryVersion([{ source: 'a', target: 'b' }])).not.toBe(
      glossaryVersion([
        { source: 'a', target: 'b' },
        { source: 'c', target: 'd' },
      ]),
    );

    const large = Array.from({ length: MAX_GLOSSARY_ENTRIES }, (_, index) => ({
      source: `term-${String(index)}`,
      target: `訳-${String(index)}`,
    }));
    const tweaked = large.map((entry, index) =>
      index === MAX_GLOSSARY_ENTRIES - 1 ? { source: entry.source, target: '別訳' } : entry,
    );
    expect(glossaryVersion(large)).toBe(glossaryVersion(large));
    expect(glossaryVersion(large)).not.toBe(glossaryVersion(tweaked));
  });
});

describe('TranslationCache', () => {
  it('serves L1 hits without touching the backing store', async () => {
    const store = new MemoryTranslationCacheStore();
    const cache = new TranslationCache(store);

    await cache.put('a', 'A', 'plamo');
    const get = vi.spyOn(store, 'get');
    const getMany = vi.spyOn(store, 'getMany');

    expect(await cache.get('a')).toEqual({ text: 'A', engine: 'plamo' });
    expect(get).not.toHaveBeenCalled();
    expect(getMany).not.toHaveBeenCalled();
  });

  it('reads multiple L1 misses through one store getMany call', async () => {
    const store = new MemoryTranslationCacheStore();
    await store.put('a', cachedTranslation('A'));
    await store.put('b', cachedTranslation('B'));
    const cache = new TranslationCache(store, { refreshOnHit: false });
    const getMany = vi.spyOn(store, 'getMany');

    const hits = await cache.getMany(['a', 'b', 'missing']);

    expect(getMany).toHaveBeenCalledTimes(1);
    expect(getMany).toHaveBeenCalledWith(['a', 'b', 'missing']);
    expect(hits.get('a')).toEqual({ text: 'A', engine: 'plamo' });
    expect(hits.get('b')).toEqual({ text: 'B', engine: 'plamo' });
    expect(hits.has('missing')).toBe(false);
  });

  it('batches write-behind entries into one putMany call', async () => {
    const store = new MemoryTranslationCacheStore();
    const cache = new TranslationCache(store);
    const putMany = vi.spyOn(store, 'putMany');

    await cache.put('a', 'A', 'plamo');
    await cache.put('b', 'B', 'plamo');
    await cache.flush();

    expect(putMany).toHaveBeenCalledTimes(1);
    expect(putMany.mock.calls.at(0)?.at(0)).toEqual([
      expect.objectContaining({ key: 'a', text: 'A' }),
      expect.objectContaining({ key: 'b', text: 'B' }),
    ]);
  });

  it('writes through and serves in-flight entries when L1 is disabled', async () => {
    const entries = new Map<string, CachedTranslation>();
    let releaseWrite!: () => void;
    let markWriteStarted!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const writeStarted = new Promise<void>((resolve) => {
      markWriteStarted = resolve;
    });
    const store: TranslationCacheStore = {
      async get() {
        return undefined;
      },
      put(key, value) {
        markWriteStarted();
        return writeGate.then(() => {
          entries.set(key, value);
        });
      },
      async prune() {
        return 0;
      },
      async clear() {
        entries.clear();
      },
    };
    const cache = new TranslationCache(store, { l1MaxEntries: 0, refreshOnHit: false });

    let writeSettled = false;
    const writing = cache.put('a', 'A', 'plamo').then(() => {
      writeSettled = true;
    });
    await writeStarted;

    expect(writeSettled).toBe(false);
    expect(await cache.get('a')).toEqual({ text: 'A', engine: 'plamo' });
    releaseWrite();
    await writing;
    expect(writeSettled).toBe(true);
    expect(entries.get('a')?.text).toBe('A');
  });

  it('evicts the least recently used L1 entry beyond 2,000 entries', async () => {
    const store = new MemoryTranslationCacheStore();
    const cache = new TranslationCache(store, { refreshOnHit: false });

    for (let index = 0; index < 2000; index += 1) {
      await cache.put(`key-${index}`, `value-${index}`, 'plamo');
    }
    await cache.flush();

    expect(await cache.get('key-0')).toEqual({ text: 'value-0', engine: 'plamo' });
    await cache.put('key-2000', 'value-2000', 'plamo');
    await cache.flush();

    const getMany = vi.spyOn(store, 'getMany');
    expect(await cache.get('key-1')).toEqual({ text: 'value-1', engine: 'plamo' });
    expect(getMany).toHaveBeenCalledTimes(1);
    expect(await cache.get('key-0')).toEqual({ text: 'value-0', engine: 'plamo' });
    expect(getMany).toHaveBeenCalledTimes(1);
  });

  it('keeps a newer L1 write when an older store read resolves later', async () => {
    const entries = new Map<string, CachedTranslation>();
    let releaseRead!: () => void;
    let markReadStarted!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    const store: TranslationCacheStore = {
      get() {
        markReadStarted();
        return readGate.then(() => cachedTranslation('old'));
      },
      async put(key, value) {
        entries.set(key, value);
      },
      async prune() {
        return 0;
      },
      async clear() {
        entries.clear();
      },
    };
    const cache = new TranslationCache(store);

    const reading = cache.get('a');
    await readStarted;
    await cache.put('a', 'new', 'plamo');
    releaseRead();

    expect(await reading).toEqual({ text: 'new', engine: 'plamo' });
    await cache.flush();
    expect(entries.get('a')?.text).toBe('new');
  });

  it('discards pending write-behind entries when cleared', async () => {
    vi.useFakeTimers();
    try {
      const store = new MemoryTranslationCacheStore();
      const cache = new TranslationCache(store);

      await cache.put('a', 'A', 'plamo');
      await cache.clear();
      await vi.advanceTimersByTimeAsync(200);

      expect(store.size).toBe(0);
      expect(await cache.get('a')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not resurrect an in-flight write after clear', async () => {
    const entries = new Map<string, CachedTranslation>();
    let releaseWrite!: () => void;
    let markWriteStarted!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const writeStarted = new Promise<void>((resolve) => {
      markWriteStarted = resolve;
    });
    const store: TranslationCacheStore = {
      async get() {
        return undefined;
      },
      put(key, value) {
        markWriteStarted();
        return writeGate.then(() => {
          entries.set(key, value);
        });
      },
      async prune() {
        return 0;
      },
      async clear() {
        entries.clear();
      },
    };
    const cache = new TranslationCache(store);

    await cache.put('a', 'A', 'plamo');
    const flushing = cache.flush();
    await writeStarted;
    const clearing = cache.clear();
    releaseWrite();
    await Promise.all([flushing, clearing]);

    expect(entries.has('a')).toBe(false);
    expect(await cache.get('a')).toBeUndefined();
  });

  it('removes the least recently used rows beyond the limit', async () => {
    const store = new MemoryTranslationCacheStore();
    let now = 100;
    const cache = new TranslationCache(store, { maxEntries: 2, now: () => now });

    await cache.put('a', 'A', 'plamo');
    now = 200;
    await cache.put('b', 'B', 'plamo');
    now = 300;
    await cache.get('a');
    now = 400;
    await cache.put('c', 'C', 'plamo');
    await cache.prune();

    expect(store.size).toBe(2);
    expect(await cache.get('b')).toBeUndefined();
    expect(await cache.get('a')).toEqual({ text: 'A', engine: 'plamo' });
    expect(await cache.get('c')).toEqual({ text: 'C', engine: 'plamo' });
  });
});

describe('CachingEngine', () => {
  it('yields a completed chunk without waiting for write-behind persistence', async () => {
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const written: string[] = [];
    const store: TranslationCacheStore = {
      async get() {
        return undefined;
      },
      put(key) {
        written.push(key);
        return writeGate;
      },
      async prune() {
        return 0;
      },
      async clear() {},
    };
    const cache = new TranslationCache(store);
    const inner = fakeEngine('plamo', [{ id: 'a', final: 'サインイン', engine: 'plamo' }]);
    const engine = new CachingEngine(inner, cache, 'plamo-0.8b');
    const iterator = engine
      .translate([{ id: 'a', text: 'Sign in' }], options())
      [Symbol.asyncIterator]();
    const firstPromise = iterator.next();

    const outcome = await Promise.race([
      firstPromise.then(() => 'yielded' as const),
      new Promise<'timeout'>((resolve) => {
        setTimeout(() => resolve('timeout'), 50);
      }),
    ]);
    releaseWrite();

    expect(outcome).toBe('yielded');
    expect((await firstPromise).value).toEqual({
      id: 'a',
      final: 'サインイン',
      engine: 'plamo',
    });
    await cache.flush();
    expect(written).toHaveLength(1);
  });

  it('loads cached entries for a batch through one getMany call', async () => {
    const store = new MemoryTranslationCacheStore();
    const keyA = buildTranslationCacheKey({
      model: 'plamo-0.8b',
      tgt: 'ja',
      form: 'polite',
      text: 'Sign in',
    });
    const keyB = buildTranslationCacheKey({
      model: 'plamo-0.8b',
      tgt: 'ja',
      form: 'polite',
      text: 'Settings',
    });
    await store.put(keyA, cachedTranslation('サインイン'));
    await store.put(keyB, cachedTranslation('設定'));
    const cache = new TranslationCache(store, { refreshOnHit: false });
    const getMany = vi.spyOn(store, 'getMany');
    const inner = fakeEngine('plamo', []);
    const engine = new CachingEngine(inner, cache, 'plamo-0.8b');

    const chunks = await collectChunks(
      engine.translate(
        [
          { id: 'a', text: 'Sign in' },
          { id: 'b', text: 'Settings' },
        ],
        options(),
      ),
    );

    expect(getMany).toHaveBeenCalledTimes(1);
    expect(getMany).toHaveBeenCalledWith([keyA, keyB]);
    expect(chunks).toEqual([
      { id: 'a', final: 'サインイン', engine: 'plamo' },
      { id: 'b', final: '設定', engine: 'plamo' },
    ]);
    expect(inner.calls).toBe(0);
  });

  it('asks the model again when the same line arrives with another context', async () => {
    // PLaMo reads the context with the line: a caption after a sentence about a box and the
    // same caption after a sentence about windows are two translations.
    const asked: Array<string | undefined> = [];
    const inner = {
      kind: 'plamo' as const,
      async *translate(
        segments: readonly { id: string; text: string }[],
        translateOptions: TranslateOptions,
      ) {
        asked.push(translateOptions.context);
        for (const segment of segments) {
          yield {
            id: segment.id,
            final: `${translateOptions.context ?? 'none'} -> ${segment.text}`,
            engine: 'plamo' as const,
          };
        }
      },
    };
    const engine = new CachingEngine(
      inner,
      new TranslationCache(new MemoryTranslationCacheStore()),
      'plamo-0.8b',
    );
    const line = [{ id: 'a', text: 'It was light.' }];
    const finalFor = async (context?: string) =>
      (
        await collectChunks(
          engine.translate(line, options(context === undefined ? {} : { context })),
        )
      ).at(-1)?.final;

    expect(await finalFor('The box weighed almost nothing.')).toBe(
      'The box weighed almost nothing. -> It was light.',
    );
    expect(await finalFor('The room had huge windows.')).toBe(
      'The room had huge windows. -> It was light.',
    );
    // A page asks for the same sentence without context.
    expect(await finalFor()).toBe('none -> It was light.');
    expect(asked).toHaveLength(3);

    // Each of the three is served from the cache when it comes again.
    expect(await finalFor('The box weighed almost nothing.')).toBe(
      'The box weighed almost nothing. -> It was light.',
    );
    expect(await finalFor()).toBe('none -> It was light.');
    expect(asked).toHaveLength(3);
  });

  it('serves a repeated segment from the cache without touching the inner engine', async () => {
    const store = new MemoryTranslationCacheStore();
    const inner = fakeEngine('plamo', [{ id: 'a', final: 'サインイン', engine: 'plamo' }]);
    const engine = new CachingEngine(inner, new TranslationCache(store), 'plamo-0.8b');
    const segments = [{ id: 'a', text: 'Sign in' }];

    const first = await collectChunks(engine.translate(segments, options()));
    expect(first).toEqual([{ id: 'a', final: 'サインイン', engine: 'plamo' }]);

    const second = await collectChunks(engine.translate(segments, options()));
    expect(second).toEqual([{ id: 'a', final: 'サインイン', engine: 'plamo' }]);
    expect(inner.calls).toBe(1);
  });

  it('keeps cached engine provenance and only sends misses to the inner engine', async () => {
    const store = new MemoryTranslationCacheStore();
    const cache = new TranslationCache(store);
    const key = buildTranslationCacheKey({
      model: 'plamo-0.8b',
      tgt: 'ja',
      form: 'polite',
      text: 'Sign in',
    });
    await cache.put(key, '簡易訳', 'chrome');

    const inner = fakeEngine('plamo', [{ id: 'b', final: '設定', engine: 'plamo' }]);
    const engine = new CachingEngine(inner, cache, 'plamo-0.8b');

    const chunks = await collectChunks(
      engine.translate(
        [
          { id: 'a', text: 'Sign in' },
          { id: 'b', text: 'Settings' },
        ],
        options(),
      ),
    );

    expect(chunks).toEqual([
      { id: 'a', final: '簡易訳', engine: 'chrome' },
      { id: 'b', final: '設定', engine: 'plamo' },
    ]);
    expect(inner.calls).toBe(1);
  });

  it('translates repeated misses once and fans the result out', async () => {
    const store = new MemoryTranslationCacheStore();
    const inner = fakeEngine('plamo', [
      { id: 'a', textDelta: 'サ', engine: 'plamo' },
      { id: 'a', final: 'サインイン', engine: 'plamo' },
    ]);
    const engine = new CachingEngine(inner, new TranslationCache(store), 'plamo-0.8b');

    const chunks = await collectChunks(
      engine.translate(
        [
          { id: 'a', text: 'Sign in' },
          { id: 'b', text: 'Sign in' },
        ],
        options(),
      ),
    );

    expect(inner.calls).toBe(1);
    expect(chunks).toEqual([
      { id: 'a', textDelta: 'サ', engine: 'plamo' },
      { id: 'b', textDelta: 'サ', engine: 'plamo' },
      { id: 'a', final: 'サインイン', engine: 'plamo' },
      { id: 'b', final: 'サインイン', engine: 'plamo' },
    ]);
  });

  it('isolates cache entries by target language and form', async () => {
    const store = new MemoryTranslationCacheStore();
    const inner = fakeEngine('plamo', [{ id: 'a', final: 'Hello.', engine: 'plamo' }]);
    const engine = new CachingEngine(inner, new TranslationCache(store), 'plamo-0.8b');
    const segments = [{ id: 'a', text: 'こんにちは。' }];

    await collectChunks(engine.translate(segments, options({ tgt: 'en', src: 'ja' })));
    await collectChunks(
      engine.translate(segments, options({ tgt: 'en', src: 'ja', form: 'plain' })),
    );

    expect(inner.calls).toBe(2);
  });

  it('does not cache an empty completion', async () => {
    const store = new MemoryTranslationCacheStore();
    const inner = fakeEngine('plamo', [{ id: 'a', final: '', engine: 'plamo' }]);
    const engine = new CachingEngine(inner, new TranslationCache(store), 'plamo-0.8b');
    const segments = [{ id: 'a', text: 'Sign in' }];

    await collectChunks(engine.translate(segments, options()));
    await collectChunks(engine.translate(segments, options()));
    expect(inner.calls).toBe(2);
  });

  it('caches a legitimate repeated Chrome translation', async () => {
    const store = new MemoryTranslationCacheStore();
    const cache = new TranslationCache(store);
    const repeated = 'ハ'.repeat(18);
    const inner = fakeEngine('chrome', [{ id: 'a', final: repeated, engine: 'chrome' }]);
    const engine = new CachingEngine(inner, cache, 'chrome', 'chrome');
    const segments = [{ id: 'a', text: 'Hahaha…' }];

    const chunks = await collectChunks(engine.translate(segments, options()));
    expect(chunks.at(-1)?.final).toBe(repeated);
    await cache.flush();
    expect(store.size).toBe(1);
  });

  it('does not cache an output the accept predicate rejects', async () => {
    const store = new MemoryTranslationCacheStore();
    const source = 'The detector compares every configuration on the same tokens.';
    const inner = fakeEngine('plamo', [{ id: 'a', final: source, engine: 'plamo' }]);
    const engine = new CachingEngine(
      inner,
      new TranslationCache(store),
      'plamo-0.8b',
      'unspecified',
      (text, original) => text !== original,
    );

    await collectChunks(engine.translate([{ id: 'a', text: source }], options()));
    await collectChunks(engine.translate([{ id: 'a', text: source }], options()));
    expect(inner.calls).toBe(2);
    expect(store.size).toBe(0);
  });

  it('bypasses a cached echo when a failed block is retried', async () => {
    const store = new MemoryTranslationCacheStore();
    const cache = new TranslationCache(store);
    const source = 'The detector compares every configuration on the same tokens.';
    const key = buildTranslationCacheKey({
      model: 'plamo-0.8b',
      tgt: 'ja',
      form: 'polite',
      text: source,
    });
    await cache.put(key, source, 'plamo');

    const inner = fakeEngine('plamo', [
      { id: 'a', final: '評価器は同じトークンで比較します。', engine: 'plamo' },
    ]);
    const engine = new CachingEngine(
      inner,
      cache,
      'plamo-0.8b',
      'unspecified',
      (text, original) => text !== original,
    );

    const retried = await collectChunks(
      engine.translate([{ id: 'a', text: source }], options({ bypassCache: true })),
    );
    expect(retried.at(-1)?.final).toBe('評価器は同じトークンで比較します。');
    expect(inner.calls).toBe(1);
  });
});
