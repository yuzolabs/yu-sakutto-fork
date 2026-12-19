import type { Box } from './geometry';
import { figureAreas, rasterCoverage, type FigureAreas, type PdfOperatorList } from './figures';
import { traitsOfStyle, type FontTraits } from './fonts';
import { groupLines, isRotated, type TextLine, type TextPiece } from './lines';

/**
 * The parts of pdf.js's page proxy this reader touches, written out rather than imported.
 *
 * `import type { PDFPageProxy } from 'pdfjs-dist'` would be erased at build time, but it would
 * also make the type check depend on the package's own `.d.ts`, which describes a much larger
 * surface than anything here uses — including a worker entry point the bundler would try to
 * resolve. A structural type keeps the dependency to the packaged file and to a dynamic
 * import.
 */
export interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  fontName: string;
}

export interface PdfTextContent {
  items: Array<PdfTextItem | { type: string }>;
  styles: Record<string, { fontFamily?: string } | undefined>;
}

export interface PdfViewport {
  width: number;
  height: number;
  /**
   * pdf.js's 6-number page transform. `/Rotate 90` and `/Rotate 270` swap the page's axes,
   * and glyph positions in `item.transform` are still in unrotated PDF space; multiplying
   * through this matrix is what puts a cover on the canvas the reader actually drew.
   */
  transform?: number[];
}

export interface PdfPage {
  getViewport: (options: { scale: number }) => PdfViewport;
  getTextContent: () => Promise<PdfTextContent>;
  getOperatorList: () => Promise<PdfOperatorList>;
  commonObjs: { get: (name: string) => unknown };
  render: (options: Record<string, unknown>) => PdfRenderTask;
}

/** What `page.render` returns: the draw, and a way to abandon it when a newer draw starts. */
export interface PdfRenderTask {
  promise: Promise<void>;
  cancel?: () => void;
}

export type { PdfOperatorList } from './figures';

/** The pdf.js operator codes the figure detection needs, passed in by the caller. */
export interface PdfOperatorCodes {
  OPS: Record<string, number>;
}

export interface PdfDocument {
  numPages: number;
  getPage: (index: number) => Promise<PdfPage>;
  getMetadata: () => Promise<{ info?: unknown } | null>;
  /**
   * The task that opened the document. Destroying it is how the document is released: pdf.js 6
   * removed `PDFDocumentProxy.destroy`, which was only an alias for this.
   */
  loadingTask: { destroy: () => Promise<void> };
}

/**
 * One page of a PDF, as the reader needs it: the text laid out as lines, and the page's size
 * in points.
 */
export interface ExtractedPage {
  index: number;
  width: number;
  height: number;
  lines: TextLine[];
  /** Where the page paints its pictures, so the text inside them can be left alone. */
  figures: FigureAreas;
  /** The page carries no text layer, so there is nothing here to translate. */
  empty: boolean;
}

export interface OpenedDocument {
  document: PdfDocument;
  pageCount: number;
  /** Title from the document's metadata, or null when it has none. */
  title: string | null;
}

/**
 * Reads the title out of a document's metadata.
 *
 * A PDF's `/Title` is whatever the authoring tool wrote and is often the file name, so it is
 * only used when it carries a letter and is not simply the file's own name.
 */
export function titleFromMetadata(info: unknown, fileName: string): string | null {
  if (!info || typeof info !== 'object') return null;
  const title = (info as { Title?: unknown }).Title;
  if (typeof title !== 'string') return null;
  const trimmed = title.trim();
  if (trimmed.length === 0) return null;
  if (!/\p{L}/u.test(trimmed)) return null;
  if (trimmed === fileName) return null;
  return trimmed.slice(0, 300);
}

/**
 * Reads one page's text.
 *
 * pdf.js reports glyph positions in PDF space, where y grows upwards from the bottom of the
 * page. Everything downstream — the layout parser, the renderer, the DOM — works in the
 * browser's space, where y grows downwards from the top, so the flip happens here and only
 * here.
 */
export async function extractPage(
  page: PdfPage,
  index: number,
  codes: Record<string, number> | null = null,
): Promise<ExtractedPage> {
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const fonts = await readFonts(page, content);
  const pieces: TextPiece[] = [];
  const rotatedFigurePieces: TextPiece[] = [];

  for (const item of content.items) {
    if (!('str' in item)) continue;
    const font = fonts.get(item.fontName);
    const extension = font?.legacyMathExtension ? CMEX_FALLBACK.get(item.str) : undefined;
    const text = normalizeGlyphRun(extension?.text ?? item.str);
    if (text.length === 0) continue;
    const placed = placeTextItem(item, viewport);
    // This font draws its large glyphs below their PDF origin. Use the nearby text
    // baseline so an extensible parenthesis stays on its own equation's row.
    if (extension && placed.orientation === 0 && placed.displayed === 0) {
      const shift = placed.size * extension.baselineOffset;
      placed.baseline += shift;
      placed.box.y += shift;
    }

    const piece: TextPiece = {
      text,
      box: placed.box,
      baseline: placed.baseline,
      fontName: item.fontName,
      family: font?.traits.family ?? 'serif',
      bold: font?.traits.bold ?? false,
      italic: font?.traits.italic ?? false,
      math: font?.traits.math ?? false,
      orientation: placed.orientation,
      size: placed.size,
      displayed: placed.displayed,
    };
    pieces.push(piece);
    if (codes && placed.orientation !== 0) {
      // Figure detection counts line centres against a 50% page-text threshold.
      // Keep its page-axis measurements and grouping independent of obstacle geometry.
      rotatedFigurePieces.push({ ...piece, ...mapTextItem(item, viewport, 'page') });
    }
  }

  const lines = groupLines(pieces);
  // The drawing areas have to be read from the operator list, which the font pass already
  // forced; this reuses it rather than parsing the content stream a third time.
  const operators = await page
    .getOperatorList()
    .then((value) => value as PdfOperatorList)
    .catch(() => null);
  const figureLines = rotatedFigurePieces.length
    ? [...lines.filter((line) => !isRotated(line)), ...groupLines(rotatedFigurePieces)]
    : lines;
  const figures =
    codes === null
      ? { images: [] }
      : figureAreas(
          operators,
          codes,
          viewport.height,
          viewport.width,
          figureLines,
          viewport.transform,
        );

  return {
    index,
    width: viewport.width,
    height: viewport.height,
    lines,
    figures,
    empty: isImageOnlyPage(lines, figures, viewport.width, viewport.height),
  };
}

/**
 * True when the page has nothing a translator can read.
 *
 * A scanned page is a bitmap with no text layer, or a full-page image with only a stamp or
 * a watermark on top. Those pages are shown as drawn, with a note, rather than guessed at:
 * a transcription that invented words would be translated as if it were the source, which
 * is worse than leaving the image.
 */
export function isImageOnlyPage(
  lines: readonly TextLine[],
  figures: FigureAreas,
  width: number,
  height: number,
): boolean {
  const upright = lines.filter((line) => !isRotated(line) && line.text.trim().length > 0);
  if (upright.length === 0) return true;

  let chars = 0;
  for (const line of upright) chars += line.text.replace(/\s+/gu, '').length;
  if (chars < 12) return true;

  // Raster-only union coverage: large vector figures are drawings with native labels, not a
  // scan, and overlapping tiles must not be counted twice. Matches the OCR gate.
  return rasterCoverage(figures, width, height) > 0.8 && chars < 80;
}

/** Expands the ligatures and invisible spacing PDF fonts put in glyph runs. */
export function normalizeGlyphRun(text: string): string {
  const LIGATURES: Readonly<Record<string, string>> = {
    '\ufb00': 'ff',
    '\ufb01': 'fi',
    '\ufb02': 'fl',
    '\ufb03': 'ffi',
    '\ufb04': 'ffl',
    '\ufb05': 'st',
    '\ufb06': 'st',
  };
  return text
    .replaceAll('\0', '')
    .normalize('NFC')
    .replace(/[\ufb00-\ufb06]/gu, (character) => LIGATURES[character] ?? character)
    .replace(/[\u00ad\u200b\u2060]/gu, '')
    .replace(/[\u00a0\u202f]/gu, ' ');
}

/**
 * Maps one glyph run from PDF user space into the viewport the canvas was drawn in.
 *
 * pdf.js reports `item.transform` in unrotated page space. The viewport's own 6-number
 * matrix (`Util.transform` in pdf.js) includes `/Rotate`. The run's transformed corners
 * define the overlay's axis-aligned box. Without the viewport transform, a rotated page
 * can place covers outside the canvas.
 *
 * Line grouping keys off the baseline perpendicular to the writing direction *after* that
 * rotation: `/Rotate 90` and `/Rotate 270` put a column of body lines on the same `origin.y`,
 * so the grouping coordinate has to be `origin.x` or every line in the column collapses into
 * one. The piece's `orientation` stays the text matrix's own angle — a page rotate does not
 * turn body text into a stamp — while `orientationOf` still sees the composed writing
 * direction so it can pick that axis.
 */
export function placeTextItem(
  item: PdfTextItem,
  viewport: PdfViewport,
): { box: Box; baseline: number; orientation: number; size: number; displayed: number } {
  return mapTextItem(item, viewport, 'text');
}

function mapTextItem(item: PdfTextItem, viewport: PdfViewport, axes: 'text' | 'page') {
  const [a = 1, b = 0, c = 0, d = 0, e = 0, f = 0] = item.transform;
  const emSize = Math.hypot(c, d);
  const orientation = orientationOf(a, b);
  const rotated = axes === 'text' && orientation !== 0;
  const directionSize = Math.hypot(a, b) || 1;
  // pdf.js can report zero height when the em vector is missing.
  const height = emSize || item.height || (rotated ? directionSize : 1);
  const matrix =
    viewport.transform && viewport.transform.length >= 6
      ? viewport.transform
      : [1, 0, 0, -1, 0, viewport.height];
  // pdf.js measures width along the writing direction, including upside-down runs.
  const advance = item.width / directionSize;
  const alongX = rotated ? a * advance : item.width;
  const alongY = rotated ? b * advance : 0;
  // With no em vector, use the perpendicular to the advance direction.
  const emX = rotated ? (emSize ? c : (-b / directionSize) * height) : 0;
  const emY = rotated ? (emSize ? d : (a / directionSize) * height) : height;
  const origin = applyViewport(matrix, e, f);
  const end = applyViewport(matrix, e + alongX, f + alongY);
  const top = applyViewport(matrix, e + emX, f + emY);
  const far = applyViewport(matrix, e + alongX + emX, f + alongY + emY);
  const xs = [origin.x, end.x, top.x, far.x];
  const ys = [origin.y, end.y, top.y, far.y];
  const left = Math.min(...xs);
  const north = Math.min(...ys);
  const displayed = orientationOf(a, b, matrix);
  const size = Math.hypot(top.x - origin.x, top.y - origin.y) || height;
  return {
    box: {
      x: left,
      y: north,
      width: Math.max(...xs) - left,
      height: Math.max(...ys) - north,
    },
    baseline: displayed === 90 || displayed === 270 ? origin.x : origin.y,
    orientation,
    size,
    displayed,
  };
}

function applyViewport(matrix: readonly number[], x: number, y: number): { x: number; y: number } {
  return {
    x: (matrix[0] ?? 0) * x + (matrix[2] ?? 0) * y + (matrix[4] ?? 0),
    y: (matrix[1] ?? 0) * x + (matrix[3] ?? 0) * y + (matrix[5] ?? 0),
  };
}

function orientationOf(a: number, b: number, matrix?: readonly number[]): number {
  let dx = a;
  let dy = b;
  if (matrix && matrix.length >= 6) {
    dx = (matrix[0] ?? 0) * a + (matrix[2] ?? 0) * b;
    dy = (matrix[1] ?? 0) * a + (matrix[3] ?? 0) * b;
  }
  if (dx === 0 && dy === 0) return 0;
  const degrees = (Math.atan2(dy, dx) * 180) / Math.PI;
  const normalized = ((degrees % 360) + 360) % 360;
  if (normalized < 45 || normalized >= 315) return 0;
  return normalized < 135 ? 90 : normalized < 225 ? 180 : 270;
}

// Raw OMX codes exposed by PDF.js when a CMEX font lacks Unicode mappings.
// https://tug.org/fontname/texmext.html
const CMEX_FALLBACK = new Map([
  ['\0', { text: '(', baselineOffset: 0.8 }],
  ['\x01', { text: ')', baselineOffset: 0.8 }],
  ['L', { text: '⨁', baselineOffset: 0.75 }],
  // The raw summation already groups with its surrounding line at the original baseline.
  ['P', { text: '∑', baselineOffset: 0 }],
]);

interface ExtractedFont {
  traits: FontTraits;
  legacyMathExtension: boolean;
}

/**
 * The text content only knows PDF.js's internal aliases (`g_d0_f2`). The embedded names
 * identify font traits and legacy encodings. The operator list resolves these names and
 * is reused by the first render.
 */
async function readFonts(
  page: PdfPage,
  content: PdfTextContent,
): Promise<Map<string, ExtractedFont>> {
  const names = new Set<string>();
  const samples = new Map<string, string>();
  for (const item of content.items) {
    if (!('str' in item)) continue;
    names.add(item.fontName);
    const previous = samples.get(item.fontName) ?? '';
    if (previous.length < 120) samples.set(item.fontName, `${previous}${item.str}`);
  }

  if (names.size > 0) await page.getOperatorList().catch(() => null);

  const fonts = new Map<string, ExtractedFont>();
  for (const name of names) {
    let fontName = name;
    try {
      const font = page.commonObjs.get(name) as { name?: string; fallbackName?: string } | null;
      fontName = font?.name ?? font?.fallbackName ?? name;
    } catch {
      // The font was not resolved; the alias is all there is, and it carries no traits.
    }
    fonts.set(name, {
      traits: traitsOfStyle(content.styles[name]?.fontFamily, fontName, samples.get(name) ?? ''),
      legacyMathExtension: /^(?:[a-z]{6}\+)?cmex(?:[7-9]|10)(?:-regular)?$/iu.test(fontName),
    });
  }
  return fonts;
}

interface PdfRenderOptions {
  /** Maximum encoded raster area, used for OCR rather than the interactive page display. */
  maxPixels?: number;
  /** Maximum width or height accepted by the consumer. */
  maxDimension?: number;
}

/** Renders one page into a canvas at the given scale. */
export function renderPage(
  page: PdfPage,
  scale: number,
  canvas: HTMLCanvasElement,
  options: PdfRenderOptions = {},
): PdfRenderTask {
  const viewport = page.getViewport({ scale });
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) return { promise: Promise.resolve() };

  // The page is drawn at the device's own resolution so a zoomed page stays sharp, and the
  // CSS size keeps it at the scale the reader asked for. OCR has a fixed wire-format budget,
  // so DPR cannot multiply its actual raster beyond what the offscreen validator accepts.
  let ratio = Math.min(3, Math.max(1, globalThis.devicePixelRatio || 1));
  if (options.maxPixels !== undefined) {
    ratio = Math.min(ratio, Math.sqrt(options.maxPixels / (viewport.width * viewport.height)));
  }
  if (options.maxDimension !== undefined) {
    ratio = Math.min(
      ratio,
      options.maxDimension / viewport.width,
      options.maxDimension / viewport.height,
    );
  }
  canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
  canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
  canvas.style.width = `${String(viewport.width)}px`;
  canvas.style.height = `${String(viewport.height)}px`;

  const task = page.render({
    canvasContext: context,
    viewport,
    ...(ratio === 1 ? {} : { transform: [ratio, 0, 0, ratio, 0, 0] }),
  });
  return {
    promise: task.promise,
    ...(typeof task.cancel === 'function' ? { cancel: () => task.cancel?.() } : {}),
  };
}

/** The box the page's text occupies, used for the reader's own layout decisions. */
export function textBounds(lines: readonly TextLine[]): Box | null {
  const first = lines[0];
  if (!first) return null;
  let left = first.box.x;
  let top = first.box.y;
  let right = first.box.x + first.box.width;
  let bottom = first.box.y + first.box.height;
  for (const line of lines) {
    left = Math.min(left, line.box.x);
    top = Math.min(top, line.box.y);
    right = Math.max(right, line.box.x + line.box.width);
    bottom = Math.max(bottom, line.box.y + line.box.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}
