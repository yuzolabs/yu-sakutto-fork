import type { TableDecoration } from './figures';
import { boxBottom, boxRight, type Box } from './geometry';

interface BackgroundPatch {
  /** CSS pixels relative to the cover's upper left. */
  box: Box;
  color: string;
}

const coverBackgrounds = new WeakMap<HTMLElement, BackgroundPatch[]>();

/** Sets individual PDF rectangles as CSS background layers, behind the translated text. */
export function paintTableBackground(
  cover: HTMLElement,
  background: HTMLElement,
  decorations: readonly TableDecoration[],
  bounds: Box,
  scale: number,
  sourceFontSize: number,
): void {
  const patches: BackgroundPatch[] = [];
  for (const { box, color, kind } of decorations) {
    // Covers may run slightly over a row border. Clip exactly to the cover so a neighbouring
    // cell keeps its own source drawing and a long rule stays continuous at the join.
    // Tall fills may be panel or page backgrounds and must not be copied into individual cells.
    if (kind === 'fill' && box.height > sourceFontSize * 4) continue;
    const left = Math.max(box.x * scale, bounds.x);
    const top = Math.max(box.y * scale, bounds.y);
    const width = Math.min(boxRight(box) * scale, boxRight(bounds)) - left;
    const height = Math.min(boxBottom(box) * scale, boxBottom(bounds)) - top;
    if (width <= 0 || height <= 0) continue;
    patches.push({ color, box: { x: left - bounds.x, y: top - bounds.y, width, height } });
  }

  if (patches.length === 0) {
    if (coverBackgrounds.delete(cover)) {
      background.style.backgroundImage = '';
      background.style.backgroundPosition = '';
      background.style.backgroundSize = '';
      background.style.backgroundRepeat = '';
    }
    return;
  }
  coverBackgrounds.set(cover, patches);
  // CSS paints its first image on top. The PDF paints the last rectangle on top.
  const layers = [...patches].reverse();
  background.style.backgroundImage = layers
    .map(({ color }) => `linear-gradient(${color}, ${color})`)
    .join(', ');
  background.style.backgroundPosition = layers.map(({ box }) => `${box.x}px ${box.y}px`).join(', ');
  background.style.backgroundSize = layers
    .map(({ box }) => `${box.width}px ${box.height}px`)
    .join(', ');
  background.style.backgroundRepeat = 'no-repeat';
}

/** Replays the same rectangles in the PDF export's higher-resolution canvas. */
export function rasterizeTableBackground(
  context: CanvasRenderingContext2D,
  cover: HTMLElement,
  factor: number,
): void {
  for (const { box, color } of coverBackgrounds.get(cover) ?? []) {
    context.fillStyle = color;
    context.fillRect(box.x * factor, box.y * factor, box.width * factor, box.height * factor);
  }
}
