import { describe, expect, it } from 'vitest';
import {
  buildTranslationCacheKey,
  TRANSLATION_CACHE_DB_NAME,
  TRANSLATION_CACHE_STORE_NAME,
} from '@sakutto/core';

describe('core compatibility golden values', () => {
  it('keeps the v2 translation cache key byte format', () => {
    expect(
      buildTranslationCacheKey({
        model: 'plamo-3-translate-0.8b-q4_k_m',
        backend: 'webgpu',
        tgt: 'en',
        form: 'polite',
        text: 'hello',
      }),
    ).toBe(
      'v2|plamo-3-translate-0.8b-q4_k_m|webgpu|auto|en|polite|none|2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    );
  });

  it('keeps existing IndexedDB names', () => {
    expect(TRANSLATION_CACHE_DB_NAME).toBe('sakutto-translations');
    expect(TRANSLATION_CACHE_STORE_NAME).toBe('translations');
  });
});
