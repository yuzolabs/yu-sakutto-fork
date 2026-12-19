import { describe, expect, it } from 'vitest';
import type { Engine, TranslationChunk } from '@sakutto/core';
import {
  collectTranslation,
  createTranslator,
  MemoryTranslationCacheStore,
  translateText,
} from '@sakutto/core';

function fakeEngine(chunks: TranslationChunk[]): Engine {
  return {
    async *translate() {
      yield* chunks;
    },
  };
}

describe('public core facade', () => {
  it('requires only tgt and applies polite priority-zero defaults', async () => {
    let seen: unknown;
    const engine: Engine = {
      async *translate(_segments, options) {
        seen = options;
        yield { id: 'text', final: 'こんにちは' };
      },
    };
    await expect(translateText(engine, 'hello', { tgt: 'ja' })).resolves.toBe('こんにちは');
    expect(seen).toMatchObject({ tgt: 'ja', form: 'polite', priority: 0 });
  });

  it('handles restart chunks by discarding earlier partial output', async () => {
    const engine = fakeEngine([
      { id: 'a', textDelta: 'wrong' },
      { id: 'a', textDelta: '', restart: true },
      { id: 'a', textDelta: 'right' },
      { id: 'a', final: 'right' },
    ]);
    await expect(
      collectTranslation(engine, [{ id: 'a', text: 'hello' }], { tgt: 'ja' }),
    ).resolves.toEqual(new Map([['a', 'right']]));
  });

  it('rejects error chunks instead of returning source text as a translation', async () => {
    const engine = fakeEngine([{ id: 'a', final: 'hello', error: true }]);
    await expect(
      collectTranslation(engine, [{ id: 'a', text: 'hello' }], { tgt: 'ja' }),
    ).rejects.toThrow('Translation failed');
  });

  it('creates a small reusable translator facade', async () => {
    const engine = fakeEngine([{ id: 'text', final: 'done' }]);
    const translator = createTranslator({ engine, defaults: { tgt: 'en' } });
    await expect(translator.translateText('hello')).resolves.toBe('done');
  });

  it('does not expose extension routing in the public stream', async () => {
    const engine: Engine = {
      async *translate() {
        yield { id: 'a', final: 'done', engine: 'chrome' };
      },
    };
    const translator = createTranslator({ engine });
    await expect(
      Array.fromAsync(translator.translate([{ id: 'a', text: 'hello' }], { tgt: 'en' })),
    ).resolves.toEqual([{ id: 'a', final: 'done' }]);
  });

  it('creates an engine from a runtime and caches results by model', async () => {
    let completions = 0;
    const translator = createTranslator({
      runtime: {
        backend: 'cpu-wasm',
        threads: 1,
        parallel: 1,
        async complete({ onToken }) {
          completions++;
          onToken('こんにちは');
        },
        async dispose() {},
      },
      cache: { store: new MemoryTranslationCacheStore(), modelId: 'test-model' },
    });
    await expect(translator.translateText('Hello', { tgt: 'ja' })).resolves.toBe('こんにちは');
    await expect(translator.translateText('Hello', { tgt: 'ja' })).resolves.toBe('こんにちは');
    expect(completions).toBe(1);
  });

  it('rejects with the abort reason rather than an incomplete-translation error', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled by caller');
    const engine: Engine = {
      async *translate() {
        yield { id: 'text', textDelta: 'partial' };
        controller.abort(reason);
      },
    };
    await expect(
      translateText(engine, 'hello', { tgt: 'en', signal: controller.signal }),
    ).rejects.toBe(reason);
  });

  it('leaves room for the prompt and generation in a WebGPU slot', async () => {
    let generationBudget = 0;
    const translator = createTranslator({
      runtime: {
        backend: 'webgpu',
        threads: 1,
        parallel: 4,
        async tokenize(text) {
          return text.includes('<|plamo:tag|>') ? 980 : 20;
        },
        async complete({ maxTokens, onToken }) {
          generationBudget = maxTokens;
          onToken('こんにちは');
        },
        async dispose() {},
      },
    });
    // The long context puts the estimate on the exact-count path, where the tokenizer
    // decides how much room the slot has left.
    await expect(
      translator.translateText('Hello', { tgt: 'ja', context: 'C'.repeat(2500) }),
    ).resolves.toBe('こんにちは');
    expect(generationBudget).toBe(1024 - 980 - 8);
  });

  it('uses per-slot context budget for parallel CPU runtimes', async () => {
    let generationBudget = 0;
    const translator = createTranslator({
      runtime: {
        backend: 'cpu-wasm',
        threads: 4,
        parallel: 4,
        async tokenize(text) {
          return text.includes('<|plamo:tag|>') ? 980 : 20;
        },
        async complete({ maxTokens, onToken }) {
          generationBudget = maxTokens;
          onToken('こんにちは');
        },
        async dispose() {},
      },
    });
    await expect(
      translator.translateText('Hello', { tgt: 'ja', context: 'C'.repeat(2500) }),
    ).resolves.toBe('こんにちは');
    expect(generationBudget).toBe(1024 - 980 - 8);
  });
});
