import { groupScriptRuns, paintedScriptLines, SCRIPT_OFFSETS, SCRIPT_SCALE } from './inline-script';
import { rasterizeTableBackground } from './table-background';
import type { ExportTextLine } from './export';
import type { Box } from './geometry';

/**
 * Composites the page the reader actually shows into one bitmap for export.
 *
 * The translated pane is a pdf.js canvas with absolutely positioned ".sakutto-cover"
 * elements on top. Re-laying that text out with a second font (as the old PDF writer did)
 * changed sizes, dropped headings and moved lines; the file no longer matched the pane the
 * reader was looking at. This module copies the stage instead: the original bitmap is drawn
 * at full export resolution and each cover is painted from its own DOM geometry and styles.
 * The one rule shared with the reader is the scale factor between the viewer CSS pixels and
 * the exported bitmap pixels, so a vertical cover keeps its rotation and its columns.
 */

import { PDF_PAPER_COLOR } from './render';

/** Additional paper-coloured strips in stage CSS pixels, shared with the reader. */
export const paintedSourceEdges = new WeakMap<HTMLElement, readonly Box[]>();

type PaintedTextLine = ExportTextLine & { width: number };

export interface RasterStageOptions {
  /** The translated pane stage, including its cover layer. */
  stage: HTMLElement;
  /** The original page, rendered by pdf.js at export scale (not the on-screen bitmap). */
  base: HTMLCanvasElement;
  /** Page size in points, which is also the PDF page size. */
  pageWidth: number;
  pageHeight: number;
  /** Bitmap pixels per page point. */
  pixelRatio: number;
  /** CSS pixels per page point used by the viewer layout. */
  viewerScale: number;
  /** Receives the lines painted on each cover, in page points. */
  onTextLine?: (cover: HTMLElement, line: PaintedTextLine) => void;
}

function px(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** CSS rotation of one cover, in degrees; the reader only uses quarter turns. */
function rotationOf(transform: string | undefined): number {
  const match = transform ? /rotate\(\s*(-?[\d.]+)\s*(?:deg)?\s*\)/u.exec(transform) : null;
  const value = match ? Number.parseFloat(match[1] ?? '') : 0;
  return Number.isFinite(value) ? value : 0;
}

/**
 * Paints one cover in its own (pre-transform) coordinates, then lets the canvas rotation
 * place it on the page. This mirrors CSS: the cover has transform-origin 0 0, overflow
 * hidden, a fixed line-height and one pre-formatted line per row.
 */
function paintCover(
  context: CanvasRenderingContext2D,
  node: HTMLElement,
  x: number,
  y: number,
  width: number,
  height: number,
  factor: number,
  layer: 'background' | 'text',
  onTextLine?: RasterStageOptions['onTextLine'],
): void {
  const computed = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
  const angle = rotationOf(node.style.transform || computed?.transform || undefined);
  const radians = (angle * Math.PI) / 180;

  const cutX = (px(node.dataset.floatCutX) ?? 0) * factor;
  const cutY = (px(node.dataset.floatCutY) ?? 0) * factor;
  const indentedLines = Number.parseInt(node.dataset.indentedLines ?? '0', 10) || 0;
  const hasCutout = angle === 0 && cutX > 0 && cutY > 0 && indentedLines > 0;

  context.save();
  context.translate(x, y);
  if (angle !== 0) context.rotate(radians);
  context.beginPath();
  if (hasCutout) {
    context.moveTo(cutX, 0);
    context.lineTo(width, 0);
    context.lineTo(width, height);
    context.lineTo(0, height);
    context.lineTo(0, cutY);
    context.lineTo(cutX, cutY);
    context.closePath();
  } else {
    context.rect(0, 0, width, height);
  }
  context.clip();

  if (layer === 'background') {
    context.fillStyle = PDF_PAPER_COLOR;
    context.fillRect(0, 0, width, height);
    rasterizeTableBackground(context, node, factor);
    context.restore();
    return;
  }

  const lines = (node.textContent ?? '').split(/\r?\n/u);
  if (lines.some((line) => line.length > 0)) {
    const sizeCss = Math.max(1, px(computed?.fontSize) ?? 12);
    const size = sizeCss * factor;
    const family = computed?.fontFamily || 'sans-serif';
    const weight = computed?.fontWeight || '400';
    const fontStyle = computed?.fontStyle || 'normal';
    const fontAt = (fontSize: number): string => {
      const pixels = `${fontSize.toFixed(3)}px`;
      // Canvas silently keeps its previous font if a font shorthand is invalid.
      context.font = `${pixels} sans-serif`;
      context.font = `${fontStyle} ${weight} ${pixels} sans-serif`;
      context.font = `${fontStyle} ${weight} ${pixels} ${family}`;
      return context.font;
    };
    const font = fontAt(size);

    const lineCss = Math.max(1, px(computed?.lineHeight) ?? sizeCss * 1.2);
    const lineHeight = lineCss * factor;
    const metrics = context.measureText('Mg');
    const ascent = metrics.fontBoundingBoxAscent || metrics.actualBoundingBoxAscent || size * 0.82;
    const descent =
      metrics.fontBoundingBoxDescent || metrics.actualBoundingBoxDescent || size * 0.18;
    const firstBaseline = Math.max(0, (lineHeight - ascent - descent) / 2) + ascent;

    const rtl = computed?.direction === 'rtl';
    const align = computed?.textAlign ?? 'start';
    let textX = 0;
    let canvasAlign: CanvasTextAlign = 'left';
    if (align === 'center') {
      textX = width / 2;
      canvasAlign = 'center';
    } else if (align === 'right' || (align === 'end' && !rtl) || (align === 'start' && rtl)) {
      textX = width;
      canvasAlign = 'right';
    }
    context.textAlign = canvasAlign;
    context.textBaseline = 'alphabetic';
    context.fillStyle = computed?.color || '#111111';
    const scripts = rtl ? undefined : paintedScriptLines.get(node);
    const scriptFont = scripts ? fontAt(size * SCRIPT_SCALE) : font;
    context.font = font;

    const alignment = canvasAlign === 'center' ? 0.5 : canvasAlign === 'right' ? 1 : 0;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    const recordLine = (text: string, left: number, baseline: number, lineWidth: number) => {
      // Keep the selectable width inside the same clip as the raster, even for a long line.
      const start = Math.max(left, 0);
      const end = Math.min(left + lineWidth, width);
      if (end <= start) return;
      onTextLine?.(node, {
        text,
        x: x + start * cos - baseline * sin,
        y: y + start * sin + baseline * cos,
        size,
        width: end - start,
        rotation: angle,
      });
    };
    for (const [index, line] of lines.entries()) {
      if (line.length === 0) continue;
      const baseline = firstBaseline + index * lineHeight;
      if (baseline - ascent > height) break;
      const lineX =
        hasCutout && index < indentedLines && canvasAlign === 'left' ? textX + cutX : textX;
      const runs = scripts?.[index];
      if (!runs?.some((run) => run.script)) {
        context.fillText(line, lineX, baseline);
        if (onTextLine) {
          const lineWidth = context.measureText(line).width;
          recordLine(line, lineX - lineWidth * alignment, baseline, lineWidth);
        }
        continue;
      }
      const groups = groupScriptRuns(runs).map((group) => {
        const pieces = group.map((run) => {
          const runFont = run.script ? scriptFont : font;
          context.font = runFont;
          return { ...run, font: runFont, width: context.measureText(run.text).width };
        });
        return { pieces, width: Math.max(...pieces.map((piece) => piece.width)) };
      });
      const lineWidth = groups.reduce((sum, group) => sum + group.width, 0);
      let cursor = lineX - lineWidth * alignment;
      if (onTextLine) recordLine(line, cursor, baseline, lineWidth);
      context.textAlign = 'left';
      for (const group of groups) {
        for (const piece of group.pieces) {
          context.font = piece.font;
          const offset = piece.script ? SCRIPT_OFFSETS[piece.script.position] * size : 0;
          context.fillText(piece.text, cursor, baseline + offset);
        }
        cursor += group.width;
      }
      context.font = font;
      context.textAlign = canvasAlign;
    }
  }

  // A clipped cover fades its last line in the reader, so the reader can tell there is more
  // text behind the marker. Keep that cue in the file too.
  if (node.dataset.clipped === 'true') {
    const fade = Math.max(1, (px(computed?.fontSize) ?? 12) * factor * 1.2);
    const gradient = context.createLinearGradient(0, height - fade, 0, height);
    gradient.addColorStop(0, 'rgba(255, 255, 255, 0)');
    gradient.addColorStop(1, PDF_PAPER_COLOR);
    context.fillStyle = gradient;
    context.fillRect(0, height - fade, width, fade);
  }
  context.restore();
}

/**
 * Draws the translated stage into a fresh canvas at pixelRatio pixels per page point.
 *
 * Geometry comes from the cover inline styles rather than getBoundingClientRect: an
 * off-screen page still has the right layout, while a viewport rect can be far outside the
 * window during an export of the whole document.
 */
export function rasterizeStage(options: RasterStageOptions): HTMLCanvasElement {
  const output = document.createElement('canvas');
  output.width = Math.max(1, Math.round(options.pageWidth * options.pixelRatio));
  output.height = Math.max(1, Math.round(options.pageHeight * options.pixelRatio));
  const context = output.getContext('2d');
  if (!context) return output;

  context.fillStyle = PDF_PAPER_COLOR;
  context.fillRect(0, 0, output.width, output.height);
  context.drawImage(options.base, 0, 0, output.width, output.height);

  // Reader CSS pixels to exported bitmap pixels. Both scales can carry the device ratio.
  const factor = options.pixelRatio / Math.max(0.01, options.viewerScale);
  const onTextLine = options.onTextLine;
  const collectLine: RasterStageOptions['onTextLine'] = onTextLine
    ? (node, line) =>
        onTextLine(node, {
          ...line,
          x: line.x / options.pixelRatio,
          y: line.y / options.pixelRatio,
          size: line.size / options.pixelRatio,
          width: line.width / options.pixelRatio,
        })
    : undefined;
  context.save();
  context.beginPath();
  context.rect(0, 0, output.width, output.height);
  context.clip();
  const covers = options.stage.querySelectorAll<HTMLElement>('.sakutto-cover');
  for (const layer of ['background', 'text'] as const) {
    for (const node of covers) {
      const x = px(node.style.left) ?? node.offsetLeft;
      const y = px(node.style.top) ?? node.offsetTop;
      const width = px(node.style.width) ?? node.offsetWidth;
      const height = px(node.style.height) ?? node.offsetHeight;
      if (width <= 0 || height <= 0) continue;
      paintCover(
        context,
        node,
        x * factor,
        y * factor,
        width * factor,
        height * factor,
        factor,
        layer,
        collectLine,
      );
      if (layer === 'background') {
        context.fillStyle = PDF_PAPER_COLOR;
        for (const patch of paintedSourceEdges.get(node) ?? []) {
          context.fillRect(
            patch.x * factor,
            patch.y * factor,
            patch.width * factor,
            patch.height * factor,
          );
        }
      }
    }
  }
  context.restore();
  return output;
}
