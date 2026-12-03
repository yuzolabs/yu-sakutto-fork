// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_OCR_DIMENSION, MAX_OCR_PIXELS } from '@/engine/offscreen/protocol';
import { renderPage, type PdfPage } from '@/pdf/extract';
import { rasterizeStage } from '@/pdf/raster-export';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('rasterizeStage translation layers', () => {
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
