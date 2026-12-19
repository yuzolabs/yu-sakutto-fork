import { expect, it, vi } from 'vitest';
import { createTranslator, MemoryTranslationCacheStore, type LlamaRuntime } from '@sakutto/core';

it('caches SDK translations separately for different contexts', async () => {
  const complete = vi.fn<LlamaRuntime['complete']>(async ({ prompt, onToken }) => {
    onToken(prompt.includes('river') ? '川岸' : '銀行');
  });
  const translator = createTranslator({
    runtime: { backend: 'cpu-wasm', threads: 1, parallel: 1, complete, async dispose() {} },
    cache: { store: new MemoryTranslationCacheStore(), modelId: 'test-model' },
    defaults: { tgt: 'ja' },
  });

  await expect(translator.translateText('bank', { context: 'river' })).resolves.toBe('川岸');
  await expect(translator.translateText('bank', { context: 'finance' })).resolves.toBe('銀行');
  await expect(translator.translateText('bank', { context: 'river' })).resolves.toBe('川岸');
  expect(complete).toHaveBeenCalledTimes(2);
});
