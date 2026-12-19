import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb } from 'pdf-lib';
import type { Box } from '../../../src/pdf/geometry';
import type { coverPaintLayout, PlacedBlock } from '../../../src/pdf/place';

export interface AnalyzedPdfPage {
  /** Zero-based page index in the source PDF. */
  pageIndex: number;
  pageWidth: number;
  pageHeight: number;
  placed: PlacedBlock[];
  /** Optional highlight boxes (in page points) marking layout/render diffs against a baseline. */
  highlights?: Array<{ box: Box; kind: 'before' | 'after' }>;
}

function sameBox(a: Box | null, b: Box | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return (
    Math.abs(a.x - b.x) <= 2 &&
    Math.abs(a.y - b.y) <= 2 &&
    Math.abs(a.width - b.width) <= 4 &&
    Math.abs(a.height - b.height) <= 4
  );
}

function samePlacedBlock(a: PlacedBlock, b: PlacedBlock): boolean {
  return (
    a.paint === b.paint &&
    a.overflow === b.overflow &&
    a.block.role === b.block.role &&
    a.block.text === b.block.text &&
    sameBox(a.block.box, b.block.box) &&
    sameBox(a.drawn, b.drawn)
  );
}

/**
 * Computes highlight boxes for blocks whose geometry, text grouping, or paint/overflow state
 * changed between `before` and `after` on the same page.
 */
export function diffPlacedPageBoxes(
  before: readonly PlacedBlock[],
  after: readonly PlacedBlock[],
): {
  beforeHighlights: Array<{ box: Box; kind: 'before' }>;
  afterHighlights: Array<{ box: Box; kind: 'after' }>;
} {
  const matchedAfter = new Set<number>();
  const beforeHighlights: Array<{ box: Box; kind: 'before' }> = [];
  for (const prev of before) {
    const matchIndex = after.findIndex(
      (next, index) => !matchedAfter.has(index) && samePlacedBlock(prev, next),
    );
    if (matchIndex >= 0) {
      matchedAfter.add(matchIndex);
    } else {
      beforeHighlights.push({ box: prev.drawn ?? prev.block.box, kind: 'before' });
    }
  }
  const afterHighlights: Array<{ box: Box; kind: 'after' }> = [];
  for (let index = 0; index < after.length; index++) {
    if (matchedAfter.has(index)) continue;
    const next = after[index];
    if (next) afterHighlights.push({ box: next.drawn ?? next.block.box, kind: 'after' });
  }
  return { beforeHighlights, afterHighlights };
}

export interface ExportAnalyzedPdfOptions {
  sourceBytes: Uint8Array;
  pages: readonly AnalyzedPdfPage[];
  fontBytes: Uint8Array;
  coverOf: typeof coverPaintLayout;
  title?: string;
}

function encodableText(text: string, font: Awaited<ReturnType<PDFDocument['embedFont']>>): string {
  try {
    font.encodeText(text);
    return text;
  } catch {
    let out = '';
    for (const ch of text) {
      try {
        font.encodeText(ch);
        out += ch;
      } catch {
        out += ' ';
      }
    }
    return out;
  }
}

/**
 * Overlays white covers and translated text directly onto the analyzed pages of a PDF in Node.js.
 *
 * Unlike the browser reader's raster export, this preserves the source PDF's vector drawings,
 * equations, and untouched text at full resolution with zero browser dependency.
 */
export async function exportAnalyzedPdf(options: ExportAnalyzedPdfOptions): Promise<Uint8Array> {
  if (options.pages.length === 0) throw new Error('No analyzed pages to export.');

  const sourceDoc = await PDFDocument.load(options.sourceBytes, { ignoreEncryption: true });
  const outputDoc = await PDFDocument.create();
  outputDoc.registerFontkit(fontkit);
  if (options.title) outputDoc.setTitle(options.title);

  // Embed the full face rather than a runtime subset: fontkit's subsetter silently drops/mis-maps
  // CJK glyphs in faces covering both kana and Latin (see src/pdf/export.ts).
  const font = await outputDoc.embedFont(options.fontBytes, { subset: false });
  const indices = options.pages.map((entry) => entry.pageIndex);
  const copiedPages = await outputDoc.copyPages(sourceDoc, indices);

  for (let i = 0; i < options.pages.length; i++) {
    const analyzed = options.pages[i];
    const page = copiedPages[i];
    if (!analyzed || !page) continue;
    outputDoc.addPage(page);

    const { width: pdfWidth, height: pdfHeight } = page.getSize();
    const scaleX = analyzed.pageWidth > 0 ? pdfWidth / analyzed.pageWidth : 1;
    const scaleY = analyzed.pageHeight > 0 ? pdfHeight / analyzed.pageHeight : 1;

    for (const item of analyzed.placed) {
      if (item.paint && item.fit && item.drawn) {
        const cover = options.coverOf(
          item.block,
          item.fit.width,
          item.drawn,
          undefined,
          analyzed.pageWidth,
        );
        const cx = cover.x * scaleX;
        const cw = cover.width * scaleX;
        const ch = item.drawn.height * scaleY;
        const cy = pdfHeight - (item.drawn.y + item.drawn.height) * scaleY;

        page.drawRectangle({
          x: cx,
          y: cy,
          width: cw,
          height: ch,
          color: rgb(1, 1, 1),
          opacity: 1,
        });

        const fontSize = Math.max(1, item.fit.fontSize * scaleY);
        const lineHeight = item.fit.lineHeight * scaleY;
        const drawnX = item.drawn.x * scaleX;
        const drawnW = item.drawn.width * scaleX;
        const drawnTopY = pdfHeight - item.drawn.y * scaleY;

        for (let lineIndex = 0; lineIndex < item.fit.lines.length; lineIndex++) {
          const rawLine = item.fit.lines[lineIndex]?.trim();
          if (!rawLine) continue;
          const lineText = encodableText(rawLine, font).trim();
          if (!lineText) continue;
          const baselineY = drawnTopY - fontSize * 0.85 - lineIndex * lineHeight;
          let drawX = drawnX;
          try {
            const measuredWidth = font.widthOfTextAtSize(lineText, fontSize);
            if (item.block.align === 'center') {
              drawX = drawnX + Math.max(0, (drawnW - measuredWidth) / 2);
            } else if (item.block.align === 'right') {
              drawX = drawnX + Math.max(0, drawnW - measuredWidth);
            }
            page.drawText(lineText, {
              x: drawX,
              y: baselineY,
              size: fontSize,
              font,
              color: rgb(0.08, 0.08, 0.08),
            });
          } catch {
            // Skip any line that still cannot be encoded by the bundled font.
          }
        }
      } else if (item.overflow) {
        // Subtle marker at top-right of an overflowing source block, matching reader feedback.
        const mx = (item.block.box.x + item.block.box.width) * scaleX;
        const my = pdfHeight - item.block.box.y * scaleY;
        page.drawCircle({
          x: Math.min(pdfWidth - 4, mx + 2),
          y: Math.max(4, my - 2),
          size: 3,
          borderColor: rgb(0.75, 0.32, 0.12),
          borderWidth: 0.8,
          color: rgb(1, 0.96, 0.92),
        });
      }
    }

    for (const highlight of analyzed.highlights ?? []) {
      const pad = 1.5;
      const hx = Math.max(1, highlight.box.x * scaleX - pad);
      const hy = Math.max(1, pdfHeight - (highlight.box.y + highlight.box.height) * scaleY - pad);
      const hw = Math.min(pdfWidth - hx - 1, highlight.box.width * scaleX + pad * 2);
      const hh = Math.min(pdfHeight - hy - 1, highlight.box.height * scaleY + pad * 2);
      if (hw <= 0 || hh <= 0) continue;
      page.drawRectangle({
        x: hx,
        y: hy,
        width: hw,
        height: hh,
        borderColor: highlight.kind === 'before' ? rgb(0.86, 0.16, 0.16) : rgb(0.08, 0.56, 0.34),
        borderWidth: 1.4,
        borderOpacity: 0.9,
      });
    }
  }

  return outputDoc.save();
}
