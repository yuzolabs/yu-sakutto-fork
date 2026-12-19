// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_OCR_DIMENSION, MAX_OCR_PIXELS } from '@/engine/offscreen/protocol';
import type { ExportTextLine } from '@/pdf/export';
import { renderPage, type PdfPage } from '@/pdf/extract';
import { paintedScriptLines, scriptLineNodes, wrapScriptRuns } from '@/pdf/inline-script';
import { paintedSourceEdges, rasterizeStage } from '@/pdf/raster-export';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('rasterizeStage translation layers', () => {
  it('paints the DOM script stack with smaller fallback fonts and shared horizontal positions', () => {
    const stage = document.createElement('div');
    const cover = document.createElement('div');
    cover.className = 'sakutto-cover';
    cover.style.cssText = 'left:5px;top:10px;width:90px;height:36px';
    paintedSourceEdges.set(cover, [{ x: 95, y: 12, width: 2, height: 8 }]);
    stage.append(cover);

    const runs = wrapScriptRuns(
      'Xi, j∗  next',
      ['Xi, j∗', 'next'],
      [
        { start: 1, end: 5, position: 'sub' },
        { start: 5, end: 6, position: 'super', stacked: true },
      ],
    );
    if (!runs?.[0]) throw new Error('Missing inline scripts');
    cover.append(...scriptLineNodes(runs[0]), '\nnext');
    paintedScriptLines.set(cover, runs);
    const stack = cover.querySelector('span');
    expect(stack?.style.display).toBe('inline-grid');
    expect(stack?.querySelector('sub')?.textContent).toBe('i, j');
    expect(stack?.querySelector('sup')?.textContent).toBe('∗');

    vi.stubGlobal('getComputedStyle', () => ({
      fontSize: '10px',
      fontFamily: 'invalid-family',
      lineHeight: '12px',
    }));
    // Like a canvas, retain the current value when a font shorthand is rejected.
    let font = '10px serif';
    const measure = vi.fn((text: string) => ({
      width: text.length * (font.includes('7.000px') ? 3.5 : 5),
      fontBoundingBoxAscent: 8,
      fontBoundingBoxDescent: 2,
    }));
    const draw = vi.fn<(text: string, x: number, y: number, font: string) => void>();
    const rect = vi.fn();
    const fillRect = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      get font() {
        return font;
      },
      set font(value: string) {
        if (!value.includes('invalid-family')) font = value;
      },
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      beginPath: vi.fn(),
      rect,
      clip: vi.fn(),
      drawImage: vi.fn(),
      fillRect,
      measureText: measure,
      fillText: (text: string, x: number, y: number) => draw(text, x, y, font),
    } as unknown as CanvasRenderingContext2D);

    const record = vi.fn();
    rasterizeStage({
      stage,
      base: document.createElement('canvas'),
      pageWidth: 100,
      pageHeight: 100,
      pixelRatio: 1,
      viewerScale: 1,
      onTextLine: record,
    });

    expect(fillRect.mock.calls).toEqual([
      [0, 0, 100, 100],
      [0, 0, 90, 36],
      [95, 12, 2, 8],
    ]);
    expect(rect.mock.calls).toEqual([
      [0, 0, 100, 100],
      [0, 0, 90, 36],
      [0, 0, 90, 36],
    ]);
    expect(draw.mock.calls).toEqual([
      ['X', 0, 9, 'normal 400 10.000px sans-serif'],
      ['i, j', 5, 10.8, 'normal 400 7.000px sans-serif'],
      ['∗', 5, 5.8, 'normal 400 7.000px sans-serif'],
      ['next', 0, 21, 'normal 400 10.000px sans-serif'],
    ]);
    expect(record.mock.calls).toEqual([
      [cover, { text: 'Xi, j∗', x: 5, y: 19, size: 10, width: 19, rotation: 0 }],
      [cover, { text: 'next', x: 5, y: 31, size: 10, width: 20, rotation: 0 }],
    ]);
  });

  it.each([
    { align: 'center', rotation: 90, x: 40.5, y: 55 },
    { align: 'right', rotation: -90, x: 49.5, y: 10 },
  ])('positions $align-aligned search text after a $rotation-degree rotation', (expected) => {
    const stage = document.createElement('div');
    const cover = document.createElement('div');
    cover.className = 'sakutto-cover';
    cover.style.cssText = `left:90px;top:80px;width:80px;height:36px;transform:rotate(${expected.rotation}deg)`;
    cover.textContent = '訳文の行';
    stage.append(cover);
    vi.stubGlobal('getComputedStyle', () => ({
      fontSize: '10px',
      lineHeight: '12px',
      textAlign: expected.align,
    }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      measureText: () => ({ width: 30, fontBoundingBoxAscent: 12, fontBoundingBoxDescent: 3 }),
    } as unknown as CanvasRenderingContext2D);

    const record = vi.fn<(node: HTMLElement, line: ExportTextLine) => void>();
    rasterizeStage({
      stage,
      base: document.createElement('canvas'),
      pageWidth: 100,
      pageHeight: 100,
      pixelRatio: 3,
      viewerScale: 2,
      onTextLine: record,
    });

    expect(record).toHaveBeenCalledExactlyOnceWith(
      cover,
      expect.objectContaining({
        text: '訳文の行',
        width: 10,
        size: 5,
        rotation: expected.rotation,
      }),
    );
    const line = record.mock.lastCall?.[1];
    expect(line?.x).toBeCloseTo(expected.x);
    expect(line?.y).toBeCloseTo(expected.y);
  });

  it('paints both backgrounds before drawing text in overlapping covers', () => {
    const draw = vi.fn<(pass: 'background' | 'text', value: number | string) => void>();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
      measureText: () => ({ fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2 }),
      fillRect: (_x: number, _y: number, width: number) => draw('background', width),
      fillText: (text: string) => draw('text', text),
    } as unknown as CanvasRenderingContext2D);
    const stage = document.createElement('div');
    const upper = document.createElement('div');
    const lower = document.createElement('div');
    upper.className = lower.className = 'sakutto-cover';
    upper.style.cssText = 'left:5px;top:10px;width:80px;height:22px;background:white';
    lower.style.cssText = 'left:5px;top:30px;width:90px;height:22px;background:white';
    upper.textContent = 'Upper translation';
    lower.textContent = 'Lower translation';
    stage.append(upper, lower);

    rasterizeStage({
      stage,
      base: document.createElement('canvas'),
      pageWidth: 100,
      pageHeight: 100,
      pixelRatio: 1,
      viewerScale: 1,
    });

    expect(draw.mock.calls).toEqual([
      ['background', 100],
      ['background', 80],
      ['background', 90],
      ['text', 'Upper translation'],
      ['text', 'Lower translation'],
    ]);
  });
});

describe('renderPage OCR raster budget', () => {
  it('bounds an A4 scale-2 raster on a DPR-3 display before OCR encoding', async () => {
    vi.stubGlobal('devicePixelRatio', 3);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      {} as CanvasRenderingContext2D,
    );
    const render = vi.fn(() => ({ promise: Promise.resolve() }));
    const page: PdfPage = {
      getViewport: ({ scale }) => ({ width: 595.28 * scale, height: 841.89 * scale }),
      getTextContent: async () => ({ items: [], styles: {} }),
      getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
      commonObjs: { get: () => null },
      render,
    };
    const canvas = document.createElement('canvas');

    await renderPage(page, 2, canvas, {
      maxPixels: MAX_OCR_PIXELS,
      maxDimension: MAX_OCR_DIMENSION,
    }).promise;

    // The uncapped request would be 3571×5051 = 18,037,121 pixels.
    expect(595.28 * 2 * 3).toBeGreaterThan(3500);
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(MAX_OCR_PIXELS);
    expect(canvas.width).toBeLessThanOrEqual(MAX_OCR_DIMENSION);
    expect(canvas.height).toBeLessThanOrEqual(MAX_OCR_DIMENSION);
    expect(render).toHaveBeenCalledOnce();
  });
});
