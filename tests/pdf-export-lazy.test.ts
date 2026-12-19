import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { TranslatedPdfOptions } from '../src/pdf/export';

// Counted outside the factory so the test can observe when Vitest first evaluates the
// mocked writer module: it must stay untouched until an export is actually requested.
const writer = vi.hoisted(() => ({ loads: 0, calls: [] as unknown[] }));

vi.mock('../src/pdf/export-writer', () => {
  writer.loads += 1;
  return {
    writeTranslatedPdf: vi.fn(async (options: unknown) => {
      writer.calls.push(options);
      return new Uint8Array([0x25, 0x50, 0x44, 0x46]); // "%PDF"
    }),
  };
});

function options(): TranslatedPdfOptions {
  return {
    pages: [{ index: 0, width: 100, height: 100, image: new Uint8Array([1]), texts: ['訳文'] }],
    font: new Uint8Array([2]),
    targetLanguage: 'ja',
    title: 'paper.pdf',
  };
}

describe('lazy translated-PDF writer', () => {
  it('loads the writer only when an export is requested', async () => {
    const { buildTranslatedPdf, pngBytesFromDataUrl, translatedPdfName } =
      await import('../src/pdf/export');

    // The light helpers the reader needs while simply opening a PDF stay usable…
    expect(translatedPdfName('paper.pdf', 'ja')).toBe('paper_ja.pdf');
    expect(pngBytesFromDataUrl('data:image/png;base64,iVBORw0KGgo=')).toBeInstanceOf(Uint8Array);
    // …and none of that touched the pdf-lib-backed writer.
    expect(writer.loads).toBe(0);
    expect(writer.calls).toHaveLength(0);

    const request = options();
    const bytes = await buildTranslatedPdf(request);

    expect(writer.loads).toBe(1);
    expect(writer.calls).toEqual([request]);
    expect(Buffer.from(bytes).toString('latin1')).toBe('%PDF');
  });

  it('refuses an empty snapshot without loading the writer', async () => {
    const { buildTranslatedPdf } = await import('../src/pdf/export');
    const loadsBefore = writer.loads;

    await expect(
      buildTranslatedPdf({ pages: [], font: new Uint8Array([2]), targetLanguage: 'ja' }),
    ).rejects.toThrow(/no pages/u);

    expect(writer.loads).toBe(loadsBefore);
  });

  it('keeps pdf-lib and fontkit out of the statically imported export module', () => {
    const source = readFileSync(new URL('../src/pdf/export.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/from\s+['"](?:pdf-lib|@pdf-lib\/fontkit)['"]/u);
    expect(source).toMatch(/await import\(['"]\.\/export-writer['"]\)/u);
  });
});
