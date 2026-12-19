import fontkit from '@pdf-lib/fontkit';
import {
  concatTransformationMatrix,
  PDFDocument,
  popGraphicsState,
  pushGraphicsState,
} from 'pdf-lib';
import type { ExportTextLine, TranslatedPdfOptions } from './export';

/**
 * The heavy half of translated-PDF export, kept out of `export.ts` on purpose.
 *
 * `buildTranslatedPdf` reaches this module through a dynamic `import()`, so opening the reader
 * never downloads, parses or evaluates pdf-lib/fontkit; they load only when the user actually
 * asks for the download. The named static imports below keep the bundler's tree-shaking: the
 * lazy chunk contains only the symbols this writer uses. Nothing else may import this module
 * statically, or the split is undone.
 */
export async function writeTranslatedPdf(options: TranslatedPdfOptions): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  document.registerFontkit(fontkit);
  if (options.title) document.setTitle(options.title);
  if (options.pages.length === 0) throw new Error('no pages to export');

  // The whole face is embedded, rather than a runtime subset: fontkit's subsetter silently
  // mis-maps some CJK glyphs in the faces that cover both kana and Latin. It is never used
  // to paint a visible glyph, only to make the search layer extractable.
  const font = await document.embedFont(options.font, { subset: false });

  for (const source of options.pages) {
    const page = document.addPage([source.width, source.height]);
    const image = await document.embedPng(source.image);
    page.drawImage(image, { x: 0, y: 0, width: source.width, height: source.height });

    // Older snapshots carry plain search strings. Reader exports now supply the geometry of
    // the rasterized lines, so the PDF selection can cover the same words and columns.
    const lines: readonly ExportTextLine[] =
      source.textLines ??
      (source.texts ?? []).map((text, index) => ({
        text,
        x: 1,
        y: Math.min(source.height - 0.5, 1 + (index % 8)),
        size: 1,
      }));
    for (const line of lines) {
      const text = line.text.trim().replace(/\s+/gu, ' ');
      if (text.length === 0) continue;
      try {
        const fontWidth = font.widthOfTextAtSize(text, line.size);
        const scale = line.width && fontWidth > 0 ? line.width / fontWidth : 1;
        const angle = (-(line.rotation ?? 0) * Math.PI) / 180;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        page.pushOperators(
          pushGraphicsState(),
          concatTransformationMatrix(
            cos * scale,
            sin * scale,
            -sin,
            cos,
            line.x,
            source.height - line.y,
          ),
        );
        try {
          page.drawText(text, { x: 0, y: 0, size: line.size, font, opacity: 0 });
        } finally {
          page.pushOperators(popGraphicsState());
        }
      } catch {
        // A glyph outside the face cannot be encoded; the raster still shows it.
      }
    }
  }
  return document.save();
}
