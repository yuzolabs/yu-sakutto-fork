import type { ImageCaptureRect } from '@/shared/image';
import { appendOnTop, attachUiShadow } from './overlay';

/** Smaller drags are treated as a stray click and leave the selector open. */
export const MIN_REGION_PX = 8;

export interface RegionSelection {
  /** The dragged viewport rectangle, or `null` when the reader cancelled. */
  result: Promise<ImageCaptureRect | null>;
  cancel(): void;
}

const STYLE = [
  '.layer { position: fixed; inset: 0; cursor: crosshair; touch-action: none; user-select: none; outline: none; background: rgba(0, 0, 0, 0.35); }',
  '.layer.dragging { background: transparent; }',
  '.box { position: fixed; box-sizing: border-box; border: 2px solid #fff; outline: 1px solid rgba(0, 0, 0, 0.6); box-shadow: 0 0 0 100vmax rgba(0, 0, 0, 0.35); }',
  '.box[hidden] { display: none; }',
  '.hint { position: fixed; top: 16px; left: 50%; transform: translateX(-50%); width: max-content; max-width: calc(100vw - 32px); box-sizing: border-box; padding: 8px 14px; border-radius: 8px; background: rgba(20, 24, 32, 0.92); color: #fff; font: 14px/1.5 system-ui, sans-serif; pointer-events: none; }',
].join('\n');

export function dragRect(
  start: { x: number; y: number },
  end: { x: number; y: number },
  viewport: { width: number; height: number },
): ImageCaptureRect {
  const clampX = (x: number): number => Math.max(0, Math.min(viewport.width, x));
  const clampY = (y: number): number => Math.max(0, Math.min(viewport.height, y));
  const x = Math.min(clampX(start.x), clampX(end.x));
  const y = Math.min(clampY(start.y), clampY(end.y));
  return {
    x,
    y,
    width: Math.max(clampX(start.x), clampX(end.x)) - x,
    height: Math.max(clampY(start.y), clampY(end.y)) - y,
  };
}

/** Covers the viewport until the reader drags a rectangle, presses Esc or right-clicks. */
export function selectRegion(doc: Document, hint: string): RegionSelection {
  const view = doc.defaultView ?? window;
  const host = doc.createElement('div');
  host.dataset.sakuttoRegionSelect = '';
  host.setAttribute('translate', 'no');
  host.style.cssText =
    'position: fixed; left: 0; top: 0; width: 100%; height: 100%; z-index: 2147483647;';
  const shadow = attachUiShadow(host);

  const style = doc.createElement('style');
  style.textContent = STYLE;
  const layer = doc.createElement('div');
  layer.className = 'layer';
  layer.tabIndex = -1;
  layer.setAttribute('role', 'application');
  layer.setAttribute('aria-label', hint);
  const box = doc.createElement('div');
  box.className = 'box';
  box.hidden = true;
  const note = doc.createElement('div');
  note.className = 'hint';
  note.textContent = hint;
  layer.append(box, note);
  shadow.append(style, layer);

  let start: { x: number; y: number; pointerId: number } | null = null;
  let settle: (rect: ImageCaptureRect | null) => void = () => undefined;
  const result = new Promise<ImageCaptureRect | null>((resolve) => {
    settle = resolve;
  });
  const previousFocus = doc.activeElement;
  let done = false;

  const finish = (rect: ImageCaptureRect | null): void => {
    if (done) return;
    done = true;
    view.removeEventListener('keydown', onKeyDown, true);
    view.removeEventListener('blur', cancel);
    view.removeEventListener('resize', cancel);
    host.remove();
    if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
    settle(rect);
  };
  const cancel = (): void => finish(null);
  const rectTo = (event: PointerEvent, from: { x: number; y: number }): ImageCaptureRect =>
    dragRect(
      from,
      { x: event.clientX, y: event.clientY },
      { width: view.innerWidth, height: view.innerHeight },
    );
  const reset = (): void => {
    start = null;
    box.hidden = true;
    layer.classList.remove('dragging');
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    finish(null);
  };

  layer.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.button !== 0) return;
    start = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    try {
      layer.setPointerCapture(event.pointerId);
    } catch {
      // Without capture a drag that leaves the window is finished by the next release.
    }
  });
  layer.addEventListener('pointermove', (event) => {
    if (start?.pointerId !== event.pointerId) return;
    const rect = rectTo(event, start);
    layer.classList.add('dragging');
    box.hidden = false;
    box.style.left = `${rect.x}px`;
    box.style.top = `${rect.y}px`;
    box.style.width = `${rect.width}px`;
    box.style.height = `${rect.height}px`;
  });
  layer.addEventListener('pointerup', (event) => {
    if (event.button !== 0 || start?.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = rectTo(event, start);
    if (rect.width < MIN_REGION_PX || rect.height < MIN_REGION_PX) reset();
    else finish(rect);
  });
  layer.addEventListener('pointercancel', reset);
  // Cancelling here rather than on pointerdown keeps the browser menu from opening.
  layer.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
    finish(null);
  });
  layer.addEventListener('wheel', (event) => event.preventDefault(), { passive: false });
  view.addEventListener('keydown', onKeyDown, true);
  view.addEventListener('blur', cancel);
  view.addEventListener('resize', cancel);

  appendOnTop(doc, host);
  layer.focus({ preventScroll: true });

  return { result, cancel };
}
