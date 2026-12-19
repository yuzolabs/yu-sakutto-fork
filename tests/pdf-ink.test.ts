// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { HINTING_WRAP } from '@/pdf/fit';
import { DEFAULT_PAINT_SCALE, HINTING_GROWTH, HINTING_PAD_PX, coverPaintWidth } from '@/pdf/place';
import { PdfReader } from '@/pdf/reader';
import { COVER_INK_MIN_SCALE, coverInkOverflowPx, coverStyle } from '@/pdf/render';

describe('cover ink overflow', () => {
  it('reports zero when Chromium scrollWidth does not exceed the cover', () => {
    expect(coverInkOverflowPx({ scrollWidth: 160, clientWidth: 160 })).toBe(0);
    expect(coverInkOverflowPx({ scrollWidth: 161.2, clientWidth: 160 })).toBeCloseTo(1.2, 5);
  });

  it('paints a cover wider than a hinted line at the reader scale', () => {
    const wrapPt = 120;
    const fontPt = 9.4;
    const scale = DEFAULT_PAINT_SCALE;
    const paintPx = coverPaintWidth(wrapPt, wrapPt, scale) * scale;
    const linePt = wrapPt * HINTING_WRAP;
    const hintedPx = linePt * HINTING_GROWTH * scale;
    expect(HINTING_PAD_PX).toBe(2);
    expect(hintedPx).toBeLessThanOrEqual(paintPx);

    const node = document.createElement('div');
    node.className = 'sakutto-cover';
    node.style.cssText = `${coverStyle(
      { x: 0, y: 0, width: paintPx, height: fontPt * scale * 1.3 },
      fontPt * scale,
      fontPt * scale * 1.3,
      { family: 'serif', bold: false, italic: false },
      'left',
      'ja',
    )};overflow:hidden;white-space:pre`;
    node.textContent = 'translated line';
    document.body.append(node);
    expect(coverInkOverflowPx(node)).toBe(0);
    node.remove();
  });

  it('stops shrinking a clipped cover at 75% of its fitted size', () => {
    const node = document.createElement('div');
    Object.defineProperty(node, 'clientWidth', { value: 100 });
    Object.defineProperty(node, 'scrollWidth', { value: 200 });
    const cover = { node, fontSize: 20, key: 'overflowing' };

    const reader = Object.create(PdfReader.prototype) as PdfReader;
    const internals = reader as unknown as {
      inkCorrections: WeakMap<HTMLElement, { key: string; fontSize: number }>;
      correctCoverInk: (
        covers: readonly { node: HTMLElement; fontSize: number; key: string }[],
      ) => void;
    };
    internals.inkCorrections = new WeakMap();
    internals.correctCoverInk([cover]);

    const floor = 20 * COVER_INK_MIN_SCALE;
    expect(floor).toBeCloseTo(15, 5);
    expect(cover.fontSize).toBeCloseTo(floor, 5);
    expect(Number.parseFloat(node.style.fontSize)).toBeCloseTo(floor, 2);
  });
});
