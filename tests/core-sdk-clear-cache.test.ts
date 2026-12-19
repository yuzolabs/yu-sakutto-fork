import { expect, it, vi } from 'vitest';
import {
  createTranslator,
  MemoryTranslationCacheStore,
  type TranslationCacheStore,
} from '@sakutto/core';

function createCountingTranslator(store: TranslationCacheStore) {
  let completionCount = 0;
  const translator = createTranslator({
    runtime: {
      backend: 'cpu-wasm',
      threads: 1,
      parallel: 1,
      async complete({ onToken }) {
        completionCount += 1;
        onToken(completionCount === 1 ? 'こんにちは' : 'やあ');
      },
      async dispose() {},
    },
    cache: { store, modelId: 'test-model' },
    defaults: { tgt: 'ja' },
  });
  return {
    translator,
    completionCount: () => completionCount,
  };
}

it('does not restore cleared SDK cache entries after a hit', async () => {
  vi.useFakeTimers();
  try {
    const store = new MemoryTranslationCacheStore();
    const { translator, completionCount } = createCountingTranslator(store);

    expect(await translator.translateText('Hello')).toBe('こんにちは');
    await vi.advanceTimersByTimeAsync(3000);
    expect(store.size).toBe(1);
    expect(await translator.translateText('Hello')).toBe('こんにちは');
    expect(completionCount()).toBe(1);
    await store.clear();
    await vi.advanceTimersByTimeAsync(3000);
    expect(store.size).toBe(0);
    expect(await translator.translateText('Hello')).toBe('やあ');
    expect(completionCount()).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it('does not restore SDK cache entries cleared immediately after translation', async () => {
  vi.useFakeTimers();
  try {
    const store = new MemoryTranslationCacheStore();
    const { translator, completionCount } = createCountingTranslator(store);

    expect(await translator.translateText('Hello')).toBe('こんにちは');
    await store.clear();
    await vi.advanceTimersByTimeAsync(300);
    expect(store.size).toBe(0);
    expect(await translator.translateText('Hello')).toBe('やあ');
    expect(completionCount()).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it('writes SDK cache entries through before translation resolves', async () => {
  const backing = new MemoryTranslationCacheStore();
  let releaseWrite!: () => void;
  let markWriteStarted!: () => void;
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  const writeStarted = new Promise<void>((resolve) => {
    markWriteStarted = resolve;
  });
  const store: TranslationCacheStore = {
    get: (key) => backing.get(key),
    getMany: (keys) => backing.getMany(keys),
    put: (key, value) => {
      markWriteStarted();
      return writeGate.then(() => backing.put(key, value));
    },
    prune: (maxEntries) => backing.prune(maxEntries),
    clear: () => backing.clear(),
  };
  const { translator } = createCountingTranslator(store);

  let settled = false;
  const translating = translator.translateText('Hello').then((text) => {
    settled = true;
    return text;
  });
  await writeStarted;

  expect(settled).toBe(false);
  releaseWrite();
  await expect(translating).resolves.toBe('こんにちは');
  expect(backing.size).toBe(1);
});
