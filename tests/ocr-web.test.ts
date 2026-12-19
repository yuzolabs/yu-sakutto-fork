import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebOcr } from '@sakutto/ocr/web';

afterEach(() => vi.unstubAllGlobals());

describe('web OCR', () => {
  it('refuses off-origin runtime assets before reading models', async () => {
    vi.stubGlobal('location', new URL('https://app.example/ocr'));
    const readFile = vi.fn();
    await expect(
      createWebOcr({ assets: { readFile }, dictionary: '', assetBase: '//other.example/ort' }),
    ).rejects.toThrow('The OCR asset base must be on the current origin.');
    expect(readFile).not.toHaveBeenCalled();
  });

  it('does not load models when already cancelled', async () => {
    const readFile = vi.fn();
    await expect(
      createWebOcr({ assets: { readFile }, dictionary: '', signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(readFile).not.toHaveBeenCalled();
  });
});
