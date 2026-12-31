// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PdfSession } from '@/pdf/session';
import {
  focusedPdfPage,
  PdfOcrModelMissingError,
  PdfReader,
  type ReaderLabels,
} from '@/pdf/reader';
import type { PdfDocument, PdfPage } from '@/pdf/extract';
import { paintedSourceEdges } from '@/pdf/raster-export';
import type { PdfEngine } from '@/pdf/session';
import { MAX_PRIORITY, ocrPageTimeoutMs } from '@/engine/offscreen/protocol';
import type { AssetStatus } from '@sakutto/models/asset';
import type { OcrTier } from '@sakutto/models/ocr-catalog';
import type { OcrResult } from '@sakutto/ocr/types';

const labels: ReaderLabels = {
  translate: 'Translate',
  restore: 'Restore',
  translating: 'Translating',
  translated: 'Translated',
  progress: (done, total) => `${String(done)}/${String(total)}`,
  emptyPage: 'Empty',
  renderFailed: 'Could not draw',
  noText: 'No text',
  scanning: (page, of) => `${String(page)}/${String(of)}`,
  failed: 'Failed',
  selectionTranslating: '…',
  selectionFailed: 'failed',
  overflowOpen: 'Open',
  compareOriginal: 'Original',
  compareTranslated: 'Translated',
  pdfBilingual: 'Bilingual',
  ocrReading: (page, of) => `OCR ${String(page)}/${String(of)}`,
  ocrFailed: 'OCR failed',
  ocrDownload: 'Download OCR (23 MB)',
  ocrDownloadFailed: 'Download failed',
  ocrDownloadProgress: (status) => `${String(Math.round(status.progress * 100))}%`,
};

type ObserverRecord = {
  root: unknown;
  rootMargin: string | undefined;
  callback: IntersectionObserverCallback;
};

const observerRecords: ObserverRecord[] = [];
let resizeCallback: ResizeObserverCallback | null = null;

class FakeIntersectionObserver {
  readonly records: Element[] = [];
  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    observerRecords.push({
      root: options?.root ?? null,
      rootMargin: options?.rootMargin,
      callback,
    });
  }
  observe(target: Element): void {
    this.records.push(target);
  }
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

class FakeResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    resizeCallback = callback;
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function fakePage(renders: { count: number }): PdfPage {
  return {
    getViewport: ({ scale }) => ({
      width: 200 * scale,
      height: 280 * scale,
      transform: [scale, 0, 0, -scale, 0, 280 * scale],
    }),
    getTextContent: async () => ({ items: [], styles: {} }),
    getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
    commonObjs: { get: () => null },
    render: () => {
      renders.count += 1;
      return { promise: Promise.resolve() };
    },
  };
}

/** Native prose plus a label inside a large partial raster: a mixed page that still needs OCR. */
function mixedScanPage(renders: { count: number }, scanned: boolean): PdfPage {
  return {
    getViewport: ({ scale }) => ({
      width: 200 * scale,
      height: 280 * scale,
      transform: [scale, 0, 0, -scale, 0, 280 * scale],
    }),
    getTextContent: async () => ({
      items: [
        {
          // PDF y grows upward, then the image flip puts this at y 250..260 inside the raster.
          str: 'Native label inside the raster figure',
          transform: [10, 0, 0, 10, 20, 20],
          width: 120,
          height: 10,
          fontName: 'F1',
        },
        {
          // y 20..30, above the image: real prose that must still be translated.
          str: 'Native prose outside the raster figure.',
          transform: [10, 0, 0, 10, 20, 250],
          width: 120,
          height: 10,
          fontName: 'F1',
        },
      ],
      styles: {},
    }),
    getOperatorList: async () =>
      scanned
        ? { fnArray: [1, 2], argsArray: [[140, 0, 0, 200, 30, 20], []] }
        : { fnArray: [], argsArray: [] },
    commonObjs: { get: () => null },
    render: () => {
      renders.count += 1;
      return { promise: Promise.resolve() };
    },
  };
}

/** A native header painted over a page-sized raster: the raster is the scan, not a figure. */
function fullPageScanPage(renders: { count: number }): PdfPage {
  return {
    getViewport: ({ scale }) => ({
      width: 200 * scale,
      height: 280 * scale,
      transform: [scale, 0, 0, -scale, 0, 280 * scale],
    }),
    getTextContent: async () => ({
      items: [
        {
          str: 'Native header on the full-page scan',
          transform: [10, 0, 0, 10, 20, 250],
          width: 160,
          height: 10,
          fontName: 'F1',
        },
      ],
      styles: {},
    }),
    getOperatorList: async () => ({
      fnArray: [1, 2],
      argsArray: [[200, 0, 0, 280, 0, 0], []],
    }),
    commonObjs: { get: () => null },
    render: () => {
      renders.count += 1;
      return { promise: Promise.resolve() };
    },
  };
}

function fakeDocument(
  renders: { count: number },
  pages = 3,
  requested: number[] = [],
): PdfDocument {
  return {
    numPages: pages,
    getPage: async (number) => {
      requested.push(number);
      return fakePage(renders);
    },
    getMetadata: async () => null,
    loadingTask: { destroy: async () => undefined },
  };
}

const silentEngine: PdfEngine = {
  async *translate() {
    /* no chunks */
  },
};

function geometries(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    index,
    width: 200,
    height: 280,
  }));
}

function viewportRect(top: number): DOMRect {
  return {
    top,
    bottom: top + 280,
    left: 0,
    right: 200,
    width: 200,
    height: 280,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

const scannedResult: OcrResult = (() => {
  const region = {
    text: 'Recovered scanned body text',
    confidence: 0.95,
    recognitionConfidence: 0.95,
    vertical: false,
    quad: [
      { x: 20, y: 20 },
      { x: 180, y: 20 },
      { x: 180, y: 50 },
      { x: 20, y: 50 },
    ],
    symbolScores: [0.95],
  } as const;
  return {
    regions: [region],
    lines: [{ orientation: 'horizontal', items: [region], indices: [0] }],
    text: region.text,
  };
})();

/** Scanned text below the native figure label, in the 2x OCR raster's coordinates. */
const mixedScannedResult: OcrResult = (() => {
  const region = {
    text: 'Scanned body beside the raster figure',
    confidence: 0.95,
    recognitionConfidence: 0.95,
    vertical: false,
    quad: [
      { x: 20, y: 120 },
      { x: 180, y: 120 },
      { x: 180, y: 140 },
      { x: 20, y: 140 },
    ],
    symbolScores: [0.95],
  } as const;
  return {
    regions: [region],
    lines: [{ orientation: 'horizontal', items: [region], indices: [0] }],
    text: region.text,
  };
})();

function ocrCanvas(): void {
  const getContext = function (this: HTMLCanvasElement): CanvasRenderingContext2D {
    return {
      setTransform: () => undefined,
      fillRect: () => undefined,
      getImageData: () => ({
        width: this.width,
        height: this.height,
        data: new Uint8ClampedArray(this.width * this.height * 4),
      }),
    } as unknown as CanvasRenderingContext2D;
  };
  HTMLCanvasElement.prototype.getContext =
    getContext as unknown as typeof HTMLCanvasElement.prototype.getContext;
}

function cancelledError(): Error {
  const error = new Error('Rendering cancelled');
  error.name = 'RenderingCancelledException';
  return error;
}

function placeHost(host: HTMLElement, top: number): void {
  host.getBoundingClientRect = () => viewportRect(top);
}

function intersect(host: HTMLElement, top = 20): void {
  placeHost(host, top);
  const record = observerRecords[0];
  record?.callback(
    [
      {
        target: host,
        isIntersecting: true,
        boundingClientRect: viewportRect(top),
      } as unknown as IntersectionObserverEntry,
    ],
    record as unknown as IntersectionObserver,
  );
}

function leaveBand(host: HTMLElement): void {
  const record = observerRecords[0];
  record?.callback(
    [{ target: host, isIntersecting: false } as unknown as IntersectionObserverEntry],
    record as unknown as IntersectionObserver,
  );
}

function stubCanvas(): void {
  HTMLCanvasElement.prototype.getContext = (() => ({
    setTransform: () => undefined,
    fillRect: () => undefined,
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
}

function pageHost(root: HTMLElement, index: number): HTMLElement {
  const host = root.querySelector(`[data-page="${String(index)}"]`);
  if (!(host instanceof HTMLElement)) throw new Error(`expected page ${String(index)}`);
  return host;
}

describe('focusedPdfPage', () => {
  it('picks the page covering the viewport, not a far page in the parse band', () => {
    expect(
      focusedPdfPage(
        [
          { index: 0, top: 20, bottom: 400 },
          { index: 1, top: 420, bottom: 800 },
          { index: 4, top: 1800, bottom: 2200 },
        ],
        600,
      ),
    ).toBe(0);
    expect(
      focusedPdfPage(
        [
          { index: 0, top: -200, bottom: 80 },
          { index: 1, top: 100, bottom: 480 },
          { index: 2, top: 900, bottom: 1280 },
        ],
        600,
      ),
    ).toBe(1);
    expect(
      focusedPdfPage(
        [
          { index: 3, top: 1400, bottom: 1780 },
          { index: 4, top: 1800, bottom: 2180 },
        ],
        600,
      ),
    ).toBeNull();
  });
});

describe('PdfReader viewport observer', () => {
  afterEach(() => {
    observerRecords.length = 0;
    resizeCallback = null;
    vi.unstubAllGlobals();
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  it('tracks the larger visible page inside the preload band, without scanning the book', () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('innerHeight', 400);
    stubCanvas();

    const frames: FrameRequestCallback[] = [];
    const schedule = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback) => frames.push(callback));
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
    const focus = vi.spyOn(PdfSession.prototype, 'focusPage');
    let scroll = 0;
    let reads = 0;
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        reads += 1;
        return viewportRect(Number(this.dataset.page ?? 0) * 300 - scroll);
      });
    const toolbar = document.createElement('header');
    // At scroll 80 page 1 covers 200px and page 2 covers 180px, but 50px of page 1
    // are behind the sticky toolbar. Neither page crossed the observer's preload margin.
    toolbar.getBoundingClientRect = () => viewportRect(-230);
    const root = document.createElement('div');
    const reader = new PdfReader(root, geometries(100), {
      document: fakeDocument({ count: 0 }, 100),
      engine: silentEngine,
      toolbar,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });
    try {
      const fire = () => window.dispatchEvent(new Event('scroll'));
      focus.mockClear();
      reads = 0;
      scroll = 40;
      fire();
      scroll = 80;
      fire();
      expect(reads).toBe(0);
      expect(frames).toHaveLength(1);
      frames.shift()?.(0);
      expect(focus).toHaveBeenCalledExactlyOnceWith(1);
      expect(reads).toBeLessThan(10);
      fire();
      frames.shift()?.(16);
      expect(focus).toHaveBeenCalledTimes(1);
      scroll = 0;
      fire();
      frames.shift()?.(32);
      expect(focus).toHaveBeenLastCalledWith(0);
      fire();
      const pending = schedule.mock.results.at(-1)?.value;
      reader.destroy();
      expect(cancel).toHaveBeenCalledWith(pending);
      const count = schedule.mock.calls.length;
      fire();
      expect(schedule).toHaveBeenCalledTimes(count);
    } finally {
      reader.destroy();
      bounds.mockRestore();
      focus.mockRestore();
      schedule.mockRestore();
      cancel.mockRestore();
    }
  });

  it('keeps short pages drawn across focus changes and releases on a distant exit', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('innerHeight', 800);
    stubCanvas();
    let scroll = 0;
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        return new DOMRect(0, Number(this.dataset.page ?? 0) * 100 - scroll, 500, 80);
      });
    const root = document.createElement('div');
    const renders = { count: 0 };
    const stale = Promise.withResolvers<void>();
    const cancel = vi.fn();
    const reader = new PdfReader(
      root,
      geometries(12).map((g) => ({ ...g, width: 500, height: 80 })),
      {
        document: {
          ...fakeDocument(renders, 12),
          getPage: async (number) => ({
            ...fakePage(renders),
            render: () => {
              renders.count += 1;
              return number === 12 && !cancel.mock.calls.length
                ? { promise: stale.promise, cancel }
                : { promise: Promise.resolve() };
            },
          }),
        },
        engine: silentEngine,
        labels,
        targetLanguage: 'ja',
        form: 'plain',
        onProgress: () => undefined,
      },
    );
    try {
      const last = pageHost(root, 11);
      const width = () =>
        last.querySelector<HTMLCanvasElement>('.sakutto-page__pane--translated canvas')?.width;
      await vi.waitFor(() => expect(renders.count).toBe(12));
      for (scroll of [100, 400, 0]) {
        window.dispatchEvent(new Event('scroll'));
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
        expect(width()).toBeGreaterThan(0);
      }
      leaveBand(last);
      expect(width()).toBe(0);
      expect(cancel).toHaveBeenCalledOnce();
      intersect(last, 1000);
      await vi.waitFor(() => expect(width()).toBeGreaterThan(0));
      stale.reject(new Error('late failure after re-entry'));
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
      expect(last.dataset.renderFailed).toBeUndefined();
      expect(width()).toBeGreaterThan(0);
      expect(renders.count).toBe(13);
    } finally {
      stale.resolve();
      reader.destroy();
      bounds.mockRestore();
    }
  });

  it('parses the newly visible scan next without duplicating in-flight OCR', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('innerHeight', 400);
    ocrCanvas();
    const waiting = Promise.withResolvers<void>();
    const recognize = vi.fn(async () => {
      await waiting.promise;
      return scannedResult;
    });
    const extracted: number[] = [];
    let scroll = 0;
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        return viewportRect(Number(this.dataset.page ?? 0) * 300 - scroll);
      });
    const reader = new PdfReader(document.createElement('div'), geometries(4), {
      ocr: { recognize },
      document: {
        ...fakeDocument({ count: 0 }, 4),
        getPage: async (number) => ({
          ...fakePage({ count: 0 }),
          getTextContent: async () => {
            extracted.push(number);
            return { items: [], styles: {} };
          },
        }),
      },
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });
    try {
      await vi.waitFor(() => expect(recognize).toHaveBeenCalledOnce());
      scroll = 560;
      window.dispatchEvent(new Event('scroll'));
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
      expect(extracted).toEqual([1]);
      waiting.resolve();
      await vi.waitFor(() => expect(reader.parsedPages()).toHaveLength(4));
      expect(recognize).toHaveBeenCalledTimes(4);
      expect(extracted.slice(0, 2)).toEqual([1, 3]);
      expect(extracted.toSorted()).toEqual([1, 2, 3, 4]);
    } finally {
      reader.destroy();
      waiting.resolve();
      bounds.mockRestore();
    }
  });

  it('can prefetch forward after inspecting an unparsed reference on the previous page', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('innerHeight', 400);
    stubCanvas();

    let focused = 2;
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        return viewportRect(this.dataset.page === String(focused) ? 20 : 3000);
      });
    const idleCallbacks: Array<() => void> = [];
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => idleCallbacks.push(callback));
    const previous = Promise.withResolvers<void>();
    const later = Promise.withResolvers<void>();
    const extracted: number[] = [];
    const document_: PdfDocument = {
      numPages: 6,
      getPage: async (number) => ({
        ...fakePage({ count: 0 }),
        getTextContent: async () => {
          extracted.push(number);
          if (number === 2) await previous.promise;
          if (number === 5) await later.promise;
          const text =
            number === 2
              ? '[53] A. Example, “What matters'
              : number === 3
                ? 'in learning from demonstrations,” in Conference on Robot Learning, 2021.'
                : '';
          return {
            items: text
              ? [
                  {
                    str: text,
                    transform: [10, 0, 0, 10, 12, number === 2 ? 20 : 257],
                    width: 176,
                    height: 10,
                    fontName: 'F1',
                  },
                ]
              : [],
            styles: {},
          };
        },
      }),
      getMetadata: async () => null,
      loadingTask: { destroy: async () => undefined },
    };
    const root = document.createElement('div');
    document.body.append(root);
    const reader = new PdfReader(root, geometries(6), {
      document: document_,
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });
    try {
      reader.start();
      await vi.waitFor(() => expect(extracted).toEqual([3, 2]));
      // While the previous page is being inspected, jump past the next page.
      focused = 4;
      intersect(pageHost(root, focused));
      previous.resolve();
      await vi.waitFor(() => expect(extracted).toContain(5));
      expect(idleCallbacks).toHaveLength(1);
      idleCallbacks[0]?.();
      await vi.waitFor(() => expect(extracted).toEqual([3, 2, 5, 4]));
    } finally {
      reader.destroy();
      previous.resolve();
      later.resolve();
      bounds.mockRestore();
    }
  });

  it('observes the window, not #pages, and redraws visible pages on resize', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const renders = { count: 0 };
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 240 });
    document.body.append(root);

    HTMLCanvasElement.prototype.getContext = (() => ({
      setTransform: () => undefined,
      fillRect: () => undefined,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    const reader = new PdfReader(root, geometries(3), {
      document: fakeDocument(renders, 3),
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });

    expect(observerRecords.length).toBeGreaterThan(0);
    expect(observerRecords[0]?.root).toBeNull();

    const firstHost = root.querySelector('.sakutto-page');
    if (!(firstHost instanceof HTMLElement)) throw new Error('expected a page host');
    firstHost.getBoundingClientRect = () =>
      ({
        top: 20,
        bottom: 300,
        left: 0,
        right: 200,
        width: 200,
        height: 280,
        x: 0,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect;

    observerRecords[0]?.callback(
      [
        {
          target: firstHost,
          isIntersecting: true,
          boundingClientRect: firstHost.getBoundingClientRect(),
        } as unknown as IntersectionObserverEntry,
      ],
      observerRecords[0] as unknown as IntersectionObserver,
    );
    const started = Date.now();
    while (renders.count === 0 && Date.now() - started < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const afterDraw = renders.count;
    expect(afterDraw).toBeGreaterThan(0);

    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    resizeCallback?.([], {} as ResizeObserver);
    const resized = Date.now();
    while (renders.count === afterDraw && Date.now() - resized < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(renders.count).toBeGreaterThan(afterDraw);

    reader.destroy();
  });

  it('does not parse a far page first when only that page entered the observer band', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('innerHeight', 600);

    const renders = { count: 0 };
    const requested: number[] = [];
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 240 });
    document.body.append(root);
    stubCanvas();

    const reader = new PdfReader(root, geometries(5), {
      document: fakeDocument(renders, 5, requested),
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });

    const hosts = [...root.querySelectorAll('.sakutto-page')];
    expect(hosts).toHaveLength(5);
    hosts.forEach((host, index) => {
      if (!(host instanceof HTMLElement)) return;
      const top = index === 0 ? 20 : 400 + index * 400;
      host.getBoundingClientRect = () => viewportRect(top);
    });
    const far = hosts[4];
    if (!(far instanceof HTMLElement)) throw new Error('expected a far page');

    observerRecords[0]?.callback(
      [
        {
          target: far,
          isIntersecting: true,
          boundingClientRect: far.getBoundingClientRect(),
        } as unknown as IntersectionObserverEntry,
      ],
      observerRecords[0] as unknown as IntersectionObserver,
    );
    reader.start();
    const started = Date.now();
    while (requested.length < 2 && Date.now() - started < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(requested[0]).toBe(1);
    expect(requested.slice(0, 2)).not.toContain(5);
    reader.destroy();
  });

  it('keeps the scanned-page notice after a resize redraws the canvas', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const renders = { count: 0 };
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 240 });
    document.body.append(root);
    HTMLCanvasElement.prototype.getContext = (() => ({
      setTransform: () => undefined,
      fillRect: () => undefined,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    const reader = new PdfReader(root, geometries(1), {
      document: fakeDocument(renders, 1),
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });
    const host = root.querySelector('.sakutto-page');
    if (!(host instanceof HTMLElement)) throw new Error('expected a page host');
    host.getBoundingClientRect = () =>
      ({
        top: 20,
        bottom: 300,
        left: 0,
        right: 200,
        width: 200,
        height: 280,
        x: 0,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect;

    reader.start();
    const parsed = Date.now();
    while (host.dataset.pageEmpty !== 'true' && Date.now() - parsed < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(host.dataset.pageEmpty).toBe('true');
    expect(host.querySelector('.sakutto-page__missing')?.textContent).toBe('Empty');

    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    resizeCallback?.([], {} as ResizeObserver);
    const resized = Date.now();
    while (Date.now() - resized < 50) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(host.dataset.pageEmpty).toBe('true');
    expect(host.dataset.renderFailed).toBeUndefined();
    expect(host.hasAttribute('data-empty')).toBe(false);

    reader.destroy();
  });

  it('does not show the scanned-page notice when a page with text fails to render', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 240 });
    document.body.append(root);
    stubCanvas();

    let draws = 0;
    const page: PdfPage = {
      getViewport: ({ scale }) => ({
        width: 200 * scale,
        height: 280 * scale,
        transform: [scale, 0, 0, -scale, 0, 280 * scale],
      }),
      getTextContent: async () => ({
        items: [
          {
            str: 'A paragraph of selectable source text on this page.',
            transform: [10, 0, 0, 10, 40, 200],
            width: 160,
            height: 10,
            fontName: 'F1',
          },
        ],
        styles: {},
      }),
      getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
      commonObjs: { get: () => null },
      render: () => {
        draws += 1;
        return { promise: Promise.reject(new Error('draw failed')) };
      },
    };
    const document_: PdfDocument = {
      numPages: 1,
      getPage: async () => page,
      getMetadata: async () => null,
      loadingTask: { destroy: async () => undefined },
    };

    const reader = new PdfReader(root, geometries(1), {
      document: document_,
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });
    const host = root.querySelector('.sakutto-page');
    if (!(host instanceof HTMLElement)) throw new Error('expected a page host');
    host.getBoundingClientRect = () =>
      ({
        top: 20,
        bottom: 300,
        left: 0,
        right: 200,
        width: 200,
        height: 280,
        x: 0,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect;

    reader.start();
    const started = Date.now();
    while (host.dataset.renderFailed !== 'true' && Date.now() - started < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(draws).toBeGreaterThanOrEqual(2);
    expect(host.dataset.renderFailed).toBe('true');
    expect(host.dataset.pageEmpty).toBeUndefined();
    expect(host.hasAttribute('data-empty')).toBe(false);
    expect(host.querySelector('.sakutto-page__render-failed')?.textContent).toBe('Could not draw');

    reader.destroy();
  });

  it('cancels an in-flight page render when a newer draw starts', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const renders = { started: 0, cancelled: 0 };
    let release: (() => void) | null = null;
    const page: PdfPage = {
      getViewport: ({ scale }) => ({
        width: 200 * scale,
        height: 280 * scale,
        transform: [scale, 0, 0, -scale, 0, 280 * scale],
      }),
      getTextContent: async () => ({ items: [], styles: {} }),
      getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
      commonObjs: { get: () => null },
      render: () => {
        renders.started += 1;
        let cancelled = false;
        const promise = new Promise<void>((resolve, reject) => {
          release = () => {
            if (cancelled) reject(cancelledError());
            else resolve();
          };
        });
        return {
          promise,
          cancel: () => {
            renders.cancelled += 1;
            cancelled = true;
            release?.();
          },
        };
      },
    };
    const document_: PdfDocument = {
      numPages: 1,
      getPage: async () => page,
      getMetadata: async () => null,
      loadingTask: { destroy: async () => undefined },
    };

    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 240 });
    document.body.append(root);
    HTMLCanvasElement.prototype.getContext = (() => ({
      setTransform: () => undefined,
      fillRect: () => undefined,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    const reader = new PdfReader(root, geometries(1), {
      document: document_,
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });
    const host = root.querySelector('.sakutto-page');
    if (!(host instanceof HTMLElement)) throw new Error('expected a page host');
    host.getBoundingClientRect = () =>
      ({
        top: 20,
        bottom: 300,
        left: 0,
        right: 200,
        width: 200,
        height: 280,
        x: 0,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect;

    const waiting = Date.now();
    while (renders.started === 0 && Date.now() - waiting < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(renders.started).toBeGreaterThan(0);

    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    resizeCallback?.([], {} as ResizeObserver);
    const resized = Date.now();
    while (renders.cancelled === 0 && Date.now() - resized < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(renders.cancelled).toBeGreaterThan(0);
    const second = Date.now();
    while (renders.started <= 1 && Date.now() - second < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(renders.started).toBeGreaterThan(1);
    const settled = Date.now();
    while (Date.now() - settled < 50) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(host.dataset.renderFailed).toBeUndefined();

    reader.destroy();
  });

  it('does not evict a nearby in-flight draw when a far page enters the parse band', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('innerHeight', 600);
    stubCanvas();

    const pages = 10;
    const started = Array.from({ length: pages }, () => 0);
    const cancelled = Array.from({ length: pages }, () => 0);

    const hungPage = (index: number): PdfPage => ({
      getViewport: ({ scale }) => ({
        width: 200 * scale,
        height: 280 * scale,
        transform: [scale, 0, 0, -scale, 0, 280 * scale],
      }),
      getTextContent: async () => ({ items: [], styles: {} }),
      getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
      commonObjs: { get: () => null },
      render: () => {
        started[index] = (started[index] ?? 0) + 1;
        return {
          promise: new Promise<void>(() => undefined),
          cancel: () => {
            cancelled[index] = (cancelled[index] ?? 0) + 1;
          },
        };
      },
    });

    const document_: PdfDocument = {
      numPages: pages,
      getPage: async (number) => hungPage(number - 1),
      getMetadata: async () => null,
      loadingTask: { destroy: async () => undefined },
    };

    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 240 });
    document.body.append(root);

    const reader = new PdfReader(root, geometries(pages), {
      document: document_,
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });

    for (let index = 0; index < pages; index += 1) {
      placeHost(pageHost(root, index), index <= 1 ? 20 + index * 280 : 1800 + index * 400);
    }
    intersect(pageHost(root, 0), 20);
    const waiting = Date.now();
    while (started[0] === 0 && Date.now() - waiting < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(started[0]).toBeGreaterThan(0);

    observerRecords[0]?.callback(
      [
        {
          target: pageHost(root, 9),
          isIntersecting: true,
          boundingClientRect: viewportRect(2200),
        } as unknown as IntersectionObserverEntry,
      ],
      observerRecords[0] as unknown as IntersectionObserver,
    );
    const delayed = Date.now();
    while (Date.now() - delayed < 50) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(cancelled[0]).toBe(0);

    reader.destroy();
  });

  it('redraws a page whose in-flight draw was evicted, without a render-failed notice', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    stubCanvas();

    const pages = 10;
    const started = Array.from({ length: pages }, () => 0);
    const cancelled = Array.from({ length: pages }, () => 0);
    const succeed = new Set<number>();
    const releases: Array<(() => void) | undefined> = Array.from({ length: pages });

    const hungPage = (index: number): PdfPage => ({
      getViewport: ({ scale }) => ({
        width: 200 * scale,
        height: 280 * scale,
        transform: [scale, 0, 0, -scale, 0, 280 * scale],
      }),
      getTextContent: async () => ({ items: [], styles: {} }),
      getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
      commonObjs: { get: () => null },
      render: () => {
        started[index] = (started[index] ?? 0) + 1;
        if (succeed.has(index)) return { promise: Promise.resolve() };
        const promise = new Promise<void>((_, reject) => {
          releases[index] = () => {
            reject(cancelledError());
          };
        });
        return {
          promise,
          cancel: () => {
            cancelled[index] = (cancelled[index] ?? 0) + 1;
            releases[index]?.();
          },
        };
      },
    });

    const document_: PdfDocument = {
      numPages: pages,
      getPage: async (number) => hungPage(number - 1),
      getMetadata: async () => null,
      loadingTask: { destroy: async () => undefined },
    };

    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 240 });
    document.body.append(root);

    const reader = new PdfReader(root, geometries(pages), {
      document: document_,
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });

    vi.stubGlobal('innerHeight', 600);
    const waiting = Date.now();
    while (started[2] === 0 && Date.now() - waiting < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(started[2]).toBeGreaterThan(0);

    for (let index = 0; index < pages; index += 1) {
      placeHost(pageHost(root, index), index === 9 ? 10 : 2400 + index * 400);
    }
    leaveBand(pageHost(root, 2));
    intersect(pageHost(root, 9), 10);
    const dropped = Date.now();
    while (cancelled[2] === 0 && Date.now() - dropped < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(cancelled[2]).toBeGreaterThan(0);
    const afterCancel = Date.now();
    while (Date.now() - afterCancel < 50) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(pageHost(root, 2).dataset.renderFailed).toBeUndefined();

    const beforeRedraw = started[2] ?? 0;
    succeed.add(2);
    for (let index = 0; index < pages; index += 1) {
      placeHost(pageHost(root, index), index === 2 ? 20 : 2400 + index * 400);
    }
    intersect(pageHost(root, 2), 20);
    const redrawn = Date.now();
    while ((started[2] ?? 0) === beforeRedraw && Date.now() - redrawn < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(started[2] ?? 0).toBeGreaterThan(beforeRedraw);
    const painted = Date.now();
    while (Date.now() - painted < 50) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(pageHost(root, 2).dataset.renderFailed).toBeUndefined();
    expect(pageHost(root, 2).querySelector('canvas')).toBeInstanceOf(HTMLCanvasElement);

    reader.destroy();
  });

  it('does not promote PDF work dispatched after hiding the tab, then resumes on show', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      setTransform: () => undefined,
      fillRect: () => undefined,
      measureText: (text: string) => ({ width: text.length * 6 }),
    } as unknown as CanvasRenderingContext2D);
    const requests: Parameters<PdfEngine['translate']>[1][] = [];
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const page = {
      ...fakePage({ count: 0 }),
      getTextContent: async () => ({
        items: [240, 150, 60].map((y) => ({
          str: `Example library paragraph number ${String(y)}.`,
          transform: [10, 0, 0, 10, 15, y],
          width: 165,
          height: 10,
          fontName: 'F1',
        })),
        styles: {},
      }),
    };
    const reader = new PdfReader(document.createElement('div'), geometries(1), {
      document: { ...fakeDocument({ count: 0 }, 1), getPage: async () => page },
      engine: {
        async *translate(segments, options) {
          const gate = gates[requests.length];
          requests.push(options);
          if (gate) await gate.promise;
          for (const { id } of segments) yield { id, final: '図書館の例文です。' };
        },
      },
      labels,
      concurrency: 1,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });
    try {
      reader.start();
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      expect(requests[0]).toMatchObject({ eager: true, preempt: true });
      reader.setVisible(false);
      expect(requests[0]?.signal.aborted).toBe(false);
      gates[0]!.resolve();
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      expect(requests[1]).toMatchObject({ priority: MAX_PRIORITY, eager: false, preempt: false });
      reader.setVisible(true);
      gates[1]!.resolve();
      await vi.waitFor(() => expect(requests).toHaveLength(3));
      expect(requests[2]).toMatchObject({ eager: true, preempt: true });
      expect(requests[2]?.priority).toBe(requests[0]?.priority);
    } finally {
      for (const gate of gates) gate.resolve();
      reader.destroy();
    }
  });

  it('respects a tab hidden before construction, including when export starts parsing', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      setTransform: () => undefined,
      fillRect: () => undefined,
      measureText: (text: string) => ({ width: text.length * 6 }),
    } as unknown as CanvasRenderingContext2D);
    const priorities: number[] = [];
    const reader = new PdfReader(document.createElement('div'), geometries(1), {
      document: {
        ...fakeDocument({ count: 0 }, 1),
        getPage: async () => fullPageScanPage({ count: 0 }),
      },
      engine: {
        async *translate(segments, options) {
          priorities.push(options.priority);
          for (const { id } of segments) yield { id, final: '図書館です。' };
        },
      },
      labels,
      initiallyVisible: false,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });
    try {
      reader.start();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(reader.parsedPages()).toEqual([]);
      await reader.prepareExport({ timeoutMs: 2000 });
      expect(priorities).toEqual([MAX_PRIORITY]);
      expect(reader.parsedPages()).toEqual([0]);
    } finally {
      reader.destroy();
    }
  });

  it('does not mark OCR aborted by a quick hide and re-show as failed', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    ocrCanvas();
    let started = 0;
    const recognize = vi.fn((_image: unknown, signal: AbortSignal) => {
      started += 1;
      if (started > 1) return Promise.resolve(scannedResult);
      return new Promise<OcrResult>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    });
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);
    const reader = new PdfReader(root, geometries(1), {
      document: fakeDocument({ count: 0 }, 1),
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
      ocr: { recognize },
    });

    reader.start();
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledOnce());
    reader.setVisible(false);
    reader.setVisible(true);
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(reader.coverage(0)).toHaveLength(1));

    expect(pageHost(root, 0).querySelector('.sakutto-page__missing')?.textContent).not.toBe(
      labels.ocrFailed,
    );
    expect(reader.coverage(0)[0]?.sourceText).toBe(scannedResult.text);
    reader.destroy();
  });

  it('shows the empty-page label after OCR returns no text', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    ocrCanvas();
    const emptyResult: OcrResult = { regions: [], lines: [], text: '' };
    const recognize = vi.fn().mockResolvedValue(emptyResult);
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);
    const reader = new PdfReader(root, geometries(1), {
      document: fakeDocument({ count: 0 }, 1),
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
      ocr: { recognize },
    });

    reader.start();
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(reader.coverage(0)).toHaveLength(0));
    await vi.waitFor(() =>
      expect(pageHost(root, 0).querySelector('.sakutto-page__missing')?.textContent).toBe(
        labels.emptyPage,
      ),
    );
    expect(pageHost(root, 0).dataset.pageEmpty).toBe('true');
    reader.destroy();
  });

  it('reports a transient OCR failure and replaces its fallback on retry', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    ocrCanvas();
    const recognize = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary model initialization failure'))
      .mockResolvedValueOnce(scannedResult);
    const reports: { parsed: number; pages: number }[] = [];
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);
    const reader = new PdfReader(root, geometries(1), {
      document: fakeDocument({ count: 0 }, 1),
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: (state) => reports.push(state),
      ocr: { recognize },
    });

    reader.start();
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(reports.at(-1)).toMatchObject({ parsed: 1, pages: 1 }));
    expect(reader.coverage(0)).toHaveLength(0);
    expect(pageHost(root, 0).querySelector('.sakutto-page__missing')?.textContent).toBe(
      labels.ocrFailed,
    );

    reader.retryOcr();
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(reader.coverage(0)).toHaveLength(1));
    expect(reader.coverage(0)[0]?.sourceText).toBe(scannedResult.text);
    expect(reports.at(-1)).toMatchObject({ parsed: 1, pages: 1 });
    reader.destroy();
  });

  it('backs off a retryable page when getPage throws before OCR is attempted', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    ocrCanvas();
    let recognizeCalls = 0;
    const recognize = vi.fn(() => {
      recognizeCalls += 1;
      if (recognizeCalls === 1) return Promise.reject(new Error('first OCR failure'));
      return Promise.resolve(scannedResult);
    });
    const requested: number[] = [];
    let failFirstPage = false;
    const renders = { count: 0 };
    const textPage: PdfPage = {
      ...fakePage(renders),
      getTextContent: async () => ({
        items: [
          {
            str: 'A paragraph of selectable source text on this page.',
            transform: [10, 0, 0, 10, 40, 200],
            width: 160,
            height: 10,
            fontName: 'F1',
          },
        ],
        styles: {},
      }),
    };
    const document_: PdfDocument = {
      numPages: 2,
      getPage: async (number) => {
        requested.push(number);
        if (failFirstPage && number === 1) throw new Error('page load failed before OCR');
        return number === 1 ? fullPageScanPage(renders) : textPage;
      },
      getMetadata: async () => null,
      loadingTask: { destroy: async () => undefined },
    };
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);
    const reader = new PdfReader(root, geometries(2), {
      document: document_,
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
      ocr: { recognize },
      ops: { transform: 1, paintImageXObject: 2 },
    });

    reader.start();
    await vi.waitFor(() => expect(recognizeCalls).toBe(1));
    await vi.waitFor(() => expect(pageHost(root, 0).dataset.ocrFailed).toBe('true'));
    // The first failure makes page zero retryable; a fresh getPage failure on that
    // retry used to re-enter parseNext immediately in the same turn, forever.
    failFirstPage = true;
    const before = requested.filter((number) => number === 1).length;
    reader.retryOcr();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(requested.filter((number) => number === 1).length - before).toBeLessThanOrEqual(2);
    // The backed-off page must not starve the page behind it.
    expect(requested).toContain(2);
    reader.destroy();
  });

  describe('scanned page model availability', () => {
    const status = (
      state: AssetStatus<OcrTier>['state'],
      id: OcrTier = 'standard',
    ): AssetStatus<OcrTier> => ({ id, state, progress: 0.5, received: 5, total: 10 });

    function scan(inspect: (tier: OcrTier) => Promise<AssetStatus<OcrTier> | null>, count = 1) {
      vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);
      ocrCanvas();
      const root = document.createElement('div');
      Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
      document.body.append(root);
      const renders = { count: 0 };
      const download = vi.fn(async () => true);
      const recognize = vi.fn(async () => scannedResult);
      const reader = new PdfReader(root, geometries(count), {
        document: fakeDocument(renders, count),
        engine: silentEngine,
        labels,
        targetLanguage: 'ja',
        form: 'plain',
        onProgress: () => undefined,
        onOcrDownload: download,
        ocr: { tier: 'standard', inspect, recognize },
      });
      return { reader, renders, recognize, download, root };
    }

    it.each(['absent', 'partial', 'downloading', 'verifying'] as const)(
      'stops after a confirmed miss for a %s bundle and resumes all pages on readiness',
      async (state) => {
        vi.useFakeTimers();
        const inspect = vi.fn(async () => status(state));
        const { reader, root, renders, recognize, download } = scan(inspect, 3);
        recognize.mockRejectedValueOnce(new PdfOcrModelMissingError('Need OCR'));
        try {
          reader.start();
          await vi.advanceTimersByTimeAsync(65_000);
          expect(reader.parsedPages()).toEqual([0, 1, 2]);
          // Three display rasters plus only the first recognition, never a full retry per scan.
          expect(renders.count).toBe(4);
          expect(recognize).toHaveBeenCalledOnce();
          expect(inspect).toHaveBeenCalledTimes(6);
          expect(download).not.toHaveBeenCalled();
          expect(root.querySelectorAll('[data-ocr-model-missing="true"]')).toHaveLength(3);
          const busy = state === 'downloading' || state === 'verifying';
          const buttons = [...root.querySelectorAll<HTMLButtonElement>('.sakutto-ocr-download')];
          expect(buttons).toHaveLength(3);
          expect(buttons.every((button) => button.disabled === busy)).toBe(true);
          if (busy) expect(root.querySelector('.sakutto-ocr-progress')?.textContent).toBe('50%');
          buttons[0]?.click();
          expect(download).toHaveBeenCalledTimes(busy ? 0 : 1);
          reader.updateOcrDownload(status('ready', 'high'));
          await vi.advanceTimersByTimeAsync(0);
          expect(renders.count).toBe(4);
          reader.updateOcrDownload(status('ready'));
          await vi.advanceTimersByTimeAsync(0);
          expect(recognize).toHaveBeenCalledTimes(4);
          expect(renders.count).toBe(7);
          expect(root.querySelectorAll('.sakutto-ocr-download')).toHaveLength(0);
          expect(reader.coverage(2)[0]?.sourceText).toBe(scannedResult.text);
        } finally {
          reader.destroy();
          vi.useRealTimers();
        }
      },
    );

    it.each(['reader', 'another tab'] as const)(
      'does not block installed OCR on file verification broadcasts from the %s',
      async (source) => {
        vi.useFakeTimers();
        const inspect = vi.fn(() => new Promise<null>(() => undefined));
        const { reader, root, recognize, renders } = scan(inspect, 3);
        // Reading the installed weights also emits verifying, without a following ready.
        const readFiles = () => {
          reader.updateOcrDownload(status('verifying'));
          reader.updateOcrDownload(status('verifying'));
        };
        if (source === 'another tab') readFiles();
        else
          recognize.mockImplementationOnce(async () => {
            readFiles();
            return scannedResult;
          });
        try {
          reader.start();
          await vi.advanceTimersByTimeAsync(0);
          expect(recognize).toHaveBeenCalledTimes(3);
          expect(renders.count).toBe(6);
          expect(inspect).not.toHaveBeenCalled();
          expect(root.querySelectorAll('.sakutto-ocr-download')).toHaveLength(0);
        } finally {
          reader.destroy();
          vi.useRealTimers();
        }
      },
    );

    it.each(['ready', 'loaded', 'loading'] as const)(
      'resumes even without a ready broadcast if the host reports %s',
      async (state) => {
        vi.useFakeTimers();
        const inspect = vi.fn(async () => status(state)).mockResolvedValueOnce(status('verifying'));
        const { reader, recognize, root } = scan(inspect, 3);
        recognize.mockRejectedValueOnce(new PdfOcrModelMissingError('Need OCR'));
        try {
          reader.start();
          await vi.advanceTimersByTimeAsync(0);
          expect(recognize).toHaveBeenCalledOnce();
          expect(root.querySelectorAll('.sakutto-ocr-download')).toHaveLength(3);
          await vi.advanceTimersByTimeAsync(65_000);
          expect(inspect).toHaveBeenCalledTimes(2);
          expect(recognize).toHaveBeenCalledTimes(4);
          expect(root.querySelectorAll('.sakutto-ocr-download')).toHaveLength(0);
        } finally {
          reader.destroy();
          vi.useRealTimers();
        }
      },
    );

    it.each(['ready', 'tier', 'reshow', 'destroy'] as const)(
      'does not wait for or accept a stale check after %s',
      async (mode) => {
        vi.useFakeTimers();
        const pending = Promise.withResolvers<AssetStatus<OcrTier>>();
        const inspect = vi.fn(() => pending.promise);
        const { reader, recognize, root, renders } = scan(inspect, 3);
        recognize.mockRejectedValueOnce(new PdfOcrModelMissingError('Need OCR'));
        try {
          reader.start();
          await vi.advanceTimersByTimeAsync(0);
          expect(inspect).toHaveBeenCalledOnce();
          expect(renders.count).toBe(4);
          expect(root.querySelectorAll('.sakutto-ocr-download')).toHaveLength(3);
          if (mode === 'ready') reader.updateOcrDownload(status('ready'));
          if (mode === 'tier') reader.setOcrTier('high');
          if (mode === 'reshow') {
            reader.setVisible(false);
            reader.setVisible(true);
          }
          if (mode === 'destroy') reader.destroy();
          await vi.advanceTimersByTimeAsync(0);
          expect(recognize).toHaveBeenCalledTimes(mode === 'destroy' ? 1 : 4);
          pending.resolve(status('absent'));
          await vi.advanceTimersByTimeAsync(65_000);
          expect(root.querySelectorAll('.sakutto-ocr-download')).toHaveLength(0);
          expect(inspect).toHaveBeenCalledOnce();
          expect(recognize).toHaveBeenCalledTimes(mode === 'destroy' ? 1 : 4);
        } finally {
          if (mode !== 'destroy') reader.destroy();
          vi.useRealTimers();
        }
      },
    );

    it.each(['ready', 'loaded', 'tier', 'reshow'] as const)(
      'retires all download prompts before slow recognition resumes on %s',
      async (mode) => {
        vi.useFakeTimers();
        const { reader, recognize, root, download } = scan(async () => status('absent'), 3);
        const pending = Promise.withResolvers<OcrResult>();
        recognize.mockRejectedValueOnce(new PdfOcrModelMissingError('Need OCR'));
        recognize.mockImplementationOnce(() => pending.promise);
        try {
          reader.start();
          await vi.advanceTimersByTimeAsync(0);
          const queued = pageHost(root, 2);
          const stale = queued.querySelector<HTMLButtonElement>('.sakutto-ocr-download');
          expect(stale?.disabled).toBe(false);
          if (mode === 'ready') {
            reader.updateOcrDownload(status('downloading'));
            expect(queued.querySelector('.sakutto-ocr-progress')?.textContent).toBe('50%');
          }
          if (mode === 'tier') reader.setOcrTier('high');
          else if (mode === 'reshow') {
            reader.setVisible(false);
            reader.setVisible(true);
          } else reader.updateOcrDownload(status(mode));
          expect(root.querySelectorAll('.sakutto-ocr-prompt')).toHaveLength(0);
          await vi.advanceTimersByTimeAsync(15_000);
          expect(recognize).toHaveBeenCalledTimes(2);
          expect(queued.dataset.ocrFailed).toBeUndefined();
          expect(queued.dataset.pageEmpty).not.toBe('true');
          stale?.click();
          expect(download).not.toHaveBeenCalled();
          pending.resolve(scannedResult);
          await vi.advanceTimersByTimeAsync(0);
          expect(reader.coverage(2)[0]?.sourceText).toBe(scannedResult.text);
        } finally {
          pending.resolve(scannedResult);
          reader.destroy();
          vi.useRealTimers();
        }
      },
    );

    it('ignores a late failure and a detached button after a fresh miss', async () => {
      vi.useFakeTimers();
      const { reader, recognize, root, download } = scan(async () => status('absent'));
      const response = Promise.withResolvers<boolean>();
      recognize.mockRejectedValue(new PdfOcrModelMissingError('Need OCR'));
      download.mockImplementationOnce(() => response.promise);
      try {
        reader.start();
        await vi.advanceTimersByTimeAsync(0);
        const stale = root.querySelector<HTMLButtonElement>('.sakutto-ocr-download');
        stale?.click();
        expect(download).toHaveBeenCalledOnce();
        reader.retryOcr();
        await vi.advanceTimersByTimeAsync(0);
        response.resolve(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(root.querySelector('.sakutto-ocr-message')?.textContent).toBe('Need OCR');
        const fresh = root.querySelector<HTMLButtonElement>('.sakutto-ocr-download');
        expect(fresh?.disabled).toBe(false);
        stale?.dispatchEvent(new MouseEvent('click'));
        expect(download).toHaveBeenCalledOnce();
        fresh?.click();
        expect(download).toHaveBeenCalledTimes(2);
      } finally {
        response.resolve(false);
        reader.destroy();
        vi.useRealTimers();
      }
    });

    it('bounds retries when the status and recognition disagree', async () => {
      vi.useFakeTimers();
      const inspect = vi.fn(async () => status('ready'));
      const { reader, recognize, root } = scan(inspect, 3);
      recognize.mockRejectedValue(new PdfOcrModelMissingError('Need OCR'));
      try {
        reader.start();
        await vi.advanceTimersByTimeAsync(65_000);
        expect(inspect).toHaveBeenCalledTimes(6);
        expect(recognize.mock.calls.length).toBeLessThanOrEqual(7);
        expect(root.querySelectorAll('.sakutto-ocr-download')).toHaveLength(3);
      } finally {
        reader.destroy();
        vi.useRealTimers();
      }
    });

    it('keeps download progress ahead of an outdated status check after a click', async () => {
      vi.useFakeTimers();
      const pending = Promise.withResolvers<AssetStatus<OcrTier>>();
      const { reader, recognize, root, download } = scan(() => pending.promise, 3);
      recognize.mockRejectedValueOnce(new PdfOcrModelMissingError('Need OCR'));
      try {
        reader.start();
        await vi.advanceTimersByTimeAsync(0);
        const button = root.querySelector<HTMLButtonElement>('.sakutto-ocr-download');
        button?.click();
        expect(download).toHaveBeenCalledOnce();
        reader.updateOcrDownload(status('downloading'));
        pending.resolve(status('absent'));
        await vi.advanceTimersByTimeAsync(0);
        expect(button?.disabled).toBe(true);
        expect(root.querySelector('.sakutto-ocr-progress')?.textContent).toBe('50%');
      } finally {
        reader.destroy();
        vi.useRealTimers();
      }
    });

    it('does not inspect a readable page or delay a native page behind missing scans', async () => {
      vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);
      ocrCanvas();
      const root = document.createElement('div');
      document.body.append(root);
      const renders = { count: 0 };
      const inspect = vi.fn(async () => status('absent'));
      const recognize = vi.fn(async () => {
        throw new PdfOcrModelMissingError('Need OCR');
      });
      const order: string[] = [];
      const reader = new PdfReader(root, geometries(3), {
        document: {
          ...fakeDocument(renders),
          getPage: async (n) => mixedScanPage(renders, n === 2),
        },
        engine: silentEngine,
        labels,
        targetLanguage: 'ja',
        form: 'plain',
        onProgress: ({ parsed }) => {
          if (parsed) order.push(String(parsed));
        },
        ops: { transform: 1, paintImageXObject: 2 },
        ocr: {
          inspect: async () => {
            order.push('inspect');
            return inspect();
          },
          recognize,
        },
      });
      try {
        reader.start();
        await vi.waitFor(() => expect(reader.parsedPages()).toEqual([0, 1, 2]));
        expect(order.indexOf('1')).toBeLessThan(order.indexOf('inspect'));
        expect(inspect).toHaveBeenCalledOnce();
        expect(recognize).toHaveBeenCalledOnce();
        for (const index of [0, 1, 2]) {
          expect(pageHost(root, index).querySelector('.sakutto-page__text')?.textContent).toContain(
            'Native prose outside the raster figure.',
          );
          expect(pageHost(root, index).dataset.ocrModelMissing).toBe(
            index === 1 ? 'true' : undefined,
          );
        }
      } finally {
        reader.destroy();
      }
    });
  });

  it('re-queues a model-missing page after its retry budget runs out and OCR becomes ready', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    ocrCanvas();
    let modelsReady = false;
    const recognize = vi.fn(() => {
      if (!modelsReady) throw new PdfOcrModelMissingError('OCR models are not downloaded.');
      return Promise.resolve(scannedResult);
    });
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);
    const reader = new PdfReader(root, geometries(1), {
      document: fakeDocument({ count: 0 }, 1),
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
      ocr: { recognize },
    });

    reader.start();
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledOnce());
    // Six failures exhaust the ordinary backoff budget while the download is still running.
    for (let call = 2; call <= 6; call += 1) {
      reader.retryOcr();
      await vi.waitFor(() => expect(recognize).toHaveBeenCalledTimes(call));
    }
    expect(pageHost(root, 0).dataset.ocrFailed).toBe('true');
    expect(reader.coverage(0)).toHaveLength(0);

    // An `ocr:progress` message with state `ready` makes the reader call retryOcr().
    modelsReady = true;
    reader.retryOcr();
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledTimes(7));
    await vi.waitFor(() => expect(reader.coverage(0)).toHaveLength(1));
    expect(reader.coverage(0)[0]?.sourceText).toBe(scannedResult.text);
    expect(pageHost(root, 0).dataset.ocrFailed).toBeUndefined();
    reader.destroy();
  });

  it('offers an inline OCR download on a missing page without downloading on its own', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    ocrCanvas();
    const recognize = vi.fn(() => {
      throw new PdfOcrModelMissingError('Need OCR models');
    });
    const download = vi.fn(async () => true);
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);
    const reader = new PdfReader(root, geometries(1), {
      document: fakeDocument({ count: 0 }, 1),
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
      ocr: { recognize, tier: 'standard' },
      onOcrDownload: download,
    });

    reader.start();
    await vi.waitFor(() => expect(pageHost(root, 0).dataset.ocrModelMissing).toBe('true'));
    const overlay = pageHost(root, 0).querySelector<HTMLElement>('.sakutto-page__missing');
    expect(overlay?.textContent).toContain('Need OCR models');
    const button = overlay?.querySelector<HTMLButtonElement>('button.sakutto-ocr-download');
    expect(button?.textContent).toBe(labels.ocrDownload);
    expect(button?.getAttribute('data-sakutto')).toBe('ocr-download');
    expect(download).not.toHaveBeenCalled();

    button?.click();
    await vi.waitFor(() => expect(download).toHaveBeenCalledWith('standard'));

    reader.updateOcrDownload({
      id: 'standard',
      state: 'downloading',
      received: 5,
      total: 10,
      progress: 0.5,
    });
    expect(overlay?.querySelector('.sakutto-ocr-progress')?.textContent).toBe('50%');
    expect(button?.disabled).toBe(true);

    reader.updateOcrDownload({
      id: 'high',
      state: 'downloading',
      received: 9,
      total: 10,
      progress: 0.9,
    });
    expect(overlay?.querySelector('.sakutto-ocr-progress')?.textContent).toBe('50%');
    reader.updateOcrDownload({
      id: 'standard',
      state: 'error',
      received: 0,
      total: 0,
      progress: 0,
      error: 'offline',
    });
    expect(overlay?.textContent).toContain(labels.ocrDownloadFailed);

    reader.retryOcr();
    await vi.waitFor(() => expect(pageHost(root, 0).dataset.ocrModelMissing).toBeUndefined());
    reader.destroy();
  });
  it('surfaces a failed OCR pass on a mixed page but not on a page that never ran OCR', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    ocrCanvas();
    const recognize = vi.fn().mockRejectedValue(new Error('OCR is unavailable'));
    const renders = { count: 0 };
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);
    const document_: PdfDocument = {
      numPages: 2,
      getPage: async (number) => mixedScanPage(renders, number === 1),
      getMetadata: async () => null,
      loadingTask: { destroy: async () => undefined },
    };
    const reader = new PdfReader(root, geometries(2), {
      document: document_,
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
      ocr: { recognize },
      ops: { transform: 1, paintImageXObject: 2 },
    });

    reader.start();
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(reader.parsedPages()).toEqual([0, 1]));
    await vi.waitFor(() => expect(pageHost(root, 0).dataset.ocrFailed).toBe('true'));

    const mixed = pageHost(root, 0);
    // Native fallback blocks keep the page readable, but the OCR error must still be shown.
    expect(mixed.dataset.pageEmpty).toBe('false');
    expect(mixed.querySelector('.sakutto-page__missing')?.textContent).toBe(labels.ocrFailed);
    const textOnly = pageHost(root, 1);
    expect(textOnly.dataset.ocrFailed).toBeUndefined();
    expect(textOnly.querySelector('.sakutto-page__missing')?.textContent).not.toBe(
      labels.ocrFailed,
    );
    expect(recognize).toHaveBeenCalledTimes(1);
    reader.destroy();
  });

  it('keeps a native figure label skipped when mixed-page OCR succeeds', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    ocrCanvas();
    const recognize = vi.fn().mockResolvedValue(mixedScannedResult);
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);
    const document_: PdfDocument = {
      numPages: 1,
      getPage: async () => mixedScanPage({ count: 0 }, true),
      getMetadata: async () => null,
      loadingTask: { destroy: async () => undefined },
    };
    const reader = new PdfReader(root, geometries(1), {
      document: document_,
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
      ocr: { recognize },
      ops: { transform: 1, paintImageXObject: 2 },
    });

    reader.start();
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(reader.coverage(0)).toHaveLength(2));
    const texts = reader.coverage(0).map((entry) => entry.sourceText);
    expect(texts).toContain('Native prose outside the raster figure.');
    expect(texts).toContain(mixedScannedResult.text);
    expect(texts).not.toContain('Native label inside the raster figure');
    expect(pageHost(root, 0).dataset.ocrFailed).toBeUndefined();
    reader.destroy();
  });

  it('keeps a native figure label skipped when mixed-page OCR fails', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    ocrCanvas();
    const recognize = vi.fn().mockRejectedValue(new Error('OCR is unavailable'));
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);
    const document_: PdfDocument = {
      numPages: 1,
      getPage: async () => mixedScanPage({ count: 0 }, true),
      getMetadata: async () => null,
      loadingTask: { destroy: async () => undefined },
    };
    const reader = new PdfReader(root, geometries(1), {
      document: document_,
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
      ocr: { recognize },
      ops: { transform: 1, paintImageXObject: 2 },
    });

    reader.start();
    await vi.waitFor(() => expect(pageHost(root, 0).dataset.ocrFailed).toBe('true'));
    expect(reader.coverage(0).map((entry) => entry.sourceText)).toEqual([
      'Native prose outside the raster figure.',
    ]);
    reader.destroy();
  });

  it('keeps a native header translatable when the full-page scan OCR fails', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    ocrCanvas();
    const recognize = vi.fn().mockRejectedValue(new Error('OCR is unavailable'));
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);
    const document_: PdfDocument = {
      numPages: 1,
      getPage: async () => fullPageScanPage({ count: 0 }),
      getMetadata: async () => null,
      loadingTask: { destroy: async () => undefined },
    };
    const reader = new PdfReader(root, geometries(1), {
      document: document_,
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
      ocr: { recognize },
      ops: { transform: 1, paintImageXObject: 2 },
    });

    reader.start();
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(pageHost(root, 0).dataset.ocrFailed).toBe('true'));
    expect(reader.coverage(0).map((entry) => entry.sourceText)).toEqual([
      'Native header on the full-page scan',
    ]);
    expect(pageHost(root, 0).dataset.pageEmpty).toBe('false');
    reader.destroy();
  });

  it('uses the live OCR tier for the local timeout after a settings change', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);
      ocrCanvas();
      const recognize = vi.fn(() => new Promise<OcrResult>(() => undefined));
      const root = document.createElement('div');
      Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
      document.body.append(root);
      const reader = new PdfReader(root, geometries(1), {
        document: fakeDocument({ count: 0 }, 1),
        engine: silentEngine,
        labels,
        targetLanguage: 'ja',
        form: 'plain',
        onProgress: () => undefined,
        ocr: { recognize, tier: 'standard' },
      });

      // Settings change while the reader is open, before this scan page is recognized.
      reader.setOcrTier('high');
      reader.start();
      for (let index = 0; index < 20 && recognize.mock.calls.length === 0; index += 1) {
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(recognize).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(ocrPageTimeoutMs('standard') + 1);
      expect(pageHost(root, 0).dataset.ocrFailed).toBeUndefined();
      await vi.advanceTimersByTimeAsync(ocrPageTimeoutMs('high') - ocrPageTimeoutMs('standard'));
      expect(pageHost(root, 0).dataset.ocrFailed).toBe('true');
      reader.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('paints and translates native prose while OCR is still pending on a mixed page', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    ocrCanvas();

    const pending: { resolve: ((result: OcrResult) => void) | null } = { resolve: null };
    const recognize = vi.fn(
      (_image: unknown, signal: AbortSignal) =>
        new Promise<OcrResult>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          pending.resolve = resolve;
        }),
    );
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);
    const renders = { count: 0 };
    const reader = new PdfReader(root, geometries(1), {
      document: {
        numPages: 1,
        getPage: async () => mixedScanPage(renders, true),
        getMetadata: async () => null,
        loadingTask: { destroy: async () => undefined },
      },
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
      ocr: { recognize },
      ops: { transform: 1, paintImageXObject: 2 },
    });

    reader.start();
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledOnce());

    // The native text layer is already selectable and handed to the session; the OCR pass is
    // deliberately still pending here. No empty-page notice may cover the readable prose.
    const host = pageHost(root, 0);
    await vi.waitFor(() =>
      expect(host.querySelector('.sakutto-page__text')?.textContent).toContain(
        'Native prose outside the raster figure.',
      ),
    );
    expect(host.dataset.pageEmpty).not.toBe('true');
    expect(host.querySelector('.sakutto-page__missing')?.textContent).not.toBe(
      labels.ocrReading(1, 1),
    );

    pending.resolve?.(scannedResult);
    await vi.waitFor(() => expect(host.dataset.pageEmpty).toBe('false'));
    reader.destroy();
  });

  it.each(['overlay', 'compare', 'bilingual'])(
    'exports every page without warming off-screen %s viewer canvases',
    async (mode) => {
      vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);
      vi.stubGlobal('innerHeight', 400);
      const bounds = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function (this: HTMLElement) {
          return viewportRect(this.dataset.page === '0' ? 20 : 3000);
        });
      const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        setTransform: () => undefined,
        fillRect: () => undefined,
        drawImage: () => undefined,
        save: () => undefined,
        beginPath: () => undefined,
        rect: () => undefined,
        clip: () => undefined,
        restore: () => undefined,
      } as unknown as CanvasRenderingContext2D);
      const encode = vi
        .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
        .mockReturnValue('data:image/png;base64,AQ==');
      const root = document.createElement('div');
      document.body.append(root);
      const renders = { count: 0 };
      const reader = new PdfReader(root, geometries(6), {
        document: fakeDocument(renders, 6),
        engine: silentEngine,
        labels,
        targetLanguage: 'ja',
        form: 'plain',
        onProgress: () => undefined,
      });
      try {
        if (mode === 'compare') reader.setCompare(true);
        if (mode === 'bilingual') reader.setBilingual(true);
        await reader.prepareExport({ timeoutMs: 2000 });
        const before = renders.count;
        const pages = await reader.exportRasterPages();
        expect(pages.map((page) => page.index)).toEqual([0, 1, 2, 3, 4, 5]);
        // One high-resolution render per page. A second, viewer-sized render would stay
        // allocated even after the download and would prevent this later lazy draw.
        expect(renders.count - before).toBe(6);
        intersect(pageHost(root, 5));
        await vi.waitFor(() => expect(renders.count - before).toBe(7));
      } finally {
        reader.destroy();
        encode.mockRestore();
        context.mockRestore();
        bounds.mockRestore();
      }
    },
  );

  it('toggles a side-by-side original and translated layout', () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    stubCanvas();

    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);

    const reader = new PdfReader(root, geometries(1), {
      document: fakeDocument({ count: 0 }, 1),
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });

    const host = pageHost(root, 0);
    expect(root.dataset.compare).toBe('false');
    expect(reader.isCompare()).toBe(false);
    expect(host.querySelector('.sakutto-page__pane--original')).toBeInstanceOf(HTMLElement);
    expect(host.querySelector('.sakutto-page__pane--translated')).toBeInstanceOf(HTMLElement);
    expect(host.querySelector('.sakutto-page__canvas--original')).toBeInstanceOf(HTMLCanvasElement);
    expect(host.querySelectorAll('.sakutto-page__pane')).toHaveLength(2);

    reader.setCompare(true);
    expect(root.dataset.compare).toBe('true');
    expect(reader.isCompare()).toBe(true);
    const captions = [...host.querySelectorAll('.sakutto-page__caption')].map(
      (node) => node.textContent,
    );
    expect(captions).toEqual(['Original', 'Translated']);
    expect(host.style.width.endsWith('px')).toBe(true);

    reader.setCompare(false);
    expect(root.dataset.compare).toBe('false');
    expect(reader.isCompare()).toBe(false);

    reader.destroy();
  });

  it('copies the original canvas only while compare is on', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    stubCanvas();

    const renders = { count: 0 };
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);

    const reader = new PdfReader(root, geometries(1), {
      document: fakeDocument(renders, 1),
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });

    const host = pageHost(root, 0);
    placeHost(host, 20);
    intersect(host, 20);
    const started = Date.now();
    while (renders.count === 0 && Date.now() - started < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(renders.count).toBeGreaterThan(0);
    const original = host.querySelector('.sakutto-page__canvas--original');
    if (!(original instanceof HTMLCanvasElement)) throw new Error('expected original canvas');
    expect(original.width).toBe(0);

    reader.setCompare(true);
    const copied = Date.now();
    while (original.width === 0 && Date.now() - copied < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(original.width).toBeGreaterThan(0);

    reader.setCompare(false);
    expect(original.width).toBe(0);

    reader.destroy();
  });

  it('toggles a reflowed bilingual layout without breaking compare', () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    stubCanvas();
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);
    const reader = new PdfReader(root, geometries(1), {
      document: fakeDocument({ count: 0 }, 1),
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });
    const host = pageHost(root, 0);
    expect(host.querySelector('.sakutto-bilingual')).toBeInstanceOf(HTMLElement);
    expect(root.dataset.bilingual).toBe('false');

    reader.setBilingual(true);
    expect(reader.isBilingual()).toBe(true);
    expect(root.dataset.bilingual).toBe('true');
    expect(host.querySelectorAll('.sakutto-page__pane')).toHaveLength(2);
    expect(
      [...host.querySelectorAll('.sakutto-page__caption')].map((node) => node.textContent),
    ).toEqual(['Original', 'Translated']);

    reader.setCompare(true);
    expect(reader.isBilingual()).toBe(false);
    expect(reader.isCompare()).toBe(true);
    expect(root.dataset.bilingual).toBe('false');

    reader.setBilingual(true);
    expect(reader.isCompare()).toBe(false);
    reader.destroy();
  });

  it('keeps the original canvas and two-column sizing through bilingual redraws', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    stubCanvas();
    const renders = { count: 0 };
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 520 });
    document.body.append(root);

    const reader = new PdfReader(root, geometries(1), {
      document: fakeDocument(renders, 1),
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });
    const host = pageHost(root, 0);
    placeHost(host, 20);
    intersect(host, 20);
    const waitForRender = async (count: number): Promise<void> => {
      const started = Date.now();
      while (renders.count < count && Date.now() - started < 1000) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(renders.count).toBeGreaterThanOrEqual(count);
    };
    await waitForRender(1);
    const original = host.querySelector('.sakutto-page__canvas--original');
    if (!(original instanceof HTMLCanvasElement)) throw new Error('expected original canvas');
    expect(original.width).toBe(0);

    reader.setBilingual(true);
    await waitForRender(2);
    // Both panes share the row: two page widths plus the gap, no fixed row height, and the
    // translated stage grows with its reflowed rows while the original keeps the page height.
    expect(Number.parseFloat(host.style.width)).toBeCloseTo(200 * 1.18 * 2 + 12, 1);
    expect(host.style.height).toBe('');
    const stages = [...host.querySelectorAll('.sakutto-page__stage')] as HTMLElement[];
    expect(Number.parseFloat(stages[0]?.style.height ?? '')).toBeCloseTo(280 * 1.18, 1);
    expect(stages[1]?.style.height).toBe('');
    expect(original.width).toBeGreaterThan(0);

    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 600 });
    resizeCallback?.([], {} as ResizeObserver);
    await waitForRender(3);
    expect(Number.parseFloat(host.style.width)).toBeCloseTo(200 * 1.38 * 2 + 12, 1);
    expect(original.width).toBeGreaterThan(0);

    reader.destroy();
  });

  it('places source edge strips at the same coordinates used by PDF export', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      setTransform: () => undefined,
      fillRect: () => undefined,
      measureText: (text: string) => ({ width: text.length * 6 }),
    } as unknown as CanvasRenderingContext2D);
    const page: PdfPage = {
      ...fakePage({ count: 0 }),
      getViewport: ({ scale }) => ({
        width: 612 * scale,
        height: 792 * scale,
        transform: [scale, 0, 0, -scale, 0, 792 * scale],
      }),
      getTextContent: async () => ({
        items: [
          ['Left column prose extends a little past the cutoff.', 79.2, 620, 224.04],
          ['The following sentence continues at the same width.', 79.2, 608, 224.04],
          ['Right column prose begins well inside its column.', 322, 620, 218],
          ['The second line of the right column ends here.', 322, 608, 218],
        ].map(([str, x, y, width]) => ({
          str: String(str),
          transform: [10, 0, 0, 10, Number(x), Number(y)],
          width: Number(width),
          height: 10,
          fontName: 'F1',
        })),
        styles: {},
      }),
    };
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { value: 750 });
    document.body.append(root);
    const reader = new PdfReader(root, [{ index: 0, width: 612, height: 792 }], {
      document: {
        numPages: 1,
        getPage: async () => page,
        getMetadata: async () => null,
        loadingTask: { destroy: async () => undefined },
      },
      engine: {
        async *translate(segments) {
          for (const segment of segments) yield { id: segment.id, final: '翻訳された段落です。' };
        },
      },
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      ops: {},
      onProgress: () => undefined,
    });
    try {
      reader.start();
      const host = pageHost(root, 0);
      intersect(host, 20);
      await vi.waitFor(() => {
        expect(host.querySelectorAll('.sakutto-cover[data-state="done"]')).toHaveLength(2);
      });
      const [left, right] = host.querySelectorAll<HTMLElement>('.sakutto-cover');
      const background = left?.previousElementSibling;
      if (!left || !right || !(background instanceof HTMLElement)) {
        throw new Error('expected covers for both columns');
      }
      expect(background.className).toBe('sakutto-cover-background');
      const strips = [...background.querySelectorAll<HTMLElement>('div')];
      const patches = paintedSourceEdges.get(left);
      expect(strips).toHaveLength(2);
      expect(patches).toHaveLength(2);
      for (const [index, strip] of strips.entries()) {
        const patch = patches?.[index];
        expect(
          Number.parseFloat(background.style.left) + Number.parseFloat(strip.style.left),
        ).toBeCloseTo(patch?.x ?? NaN, 2);
        expect(
          Number.parseFloat(background.style.top) + Number.parseFloat(strip.style.top),
        ).toBeCloseTo(patch?.y ?? NaN, 2);
        expect(Number.parseFloat(strip.style.width)).toBeCloseTo(patch?.width ?? NaN, 2);
        expect(Number.parseFloat(strip.style.height)).toBeCloseTo(patch?.height ?? NaN, 2);
      }
      expect(paintedSourceEdges.has(right)).toBe(false);
    } finally {
      reader.destroy();
      vi.restoreAllMocks();
    }
  });

  it('paints an L-shaped polygon clip-path and inline spacer around a floated badge image', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    HTMLCanvasElement.prototype.getContext = (() => ({
      font: '',
      setTransform: () => undefined,
      fillRect: () => undefined,
      measureText: (text: string) => ({ width: text.length * 6 }),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    const ops = { save: 1, restore: 2, transform: 3, paintImageXObject: 4 };
    const page: PdfPage = {
      getViewport: ({ scale }) => ({
        width: 300 * scale,
        height: 400 * scale,
        transform: [scale, 0, 0, -scale, 0, 400 * scale],
      }),
      getTextContent: async () => ({
        items: [
          {
            str: 'A Unit represents a cohesive self-contained element',
            transform: [10, 0, 0, 10, 95, 290],
            width: 185,
            height: 10,
            fontName: 'F1',
          },
          {
            str: 'derived from an Intent specifically designed to deliver',
            transform: [10, 0, 0, 10, 36, 276],
            width: 244,
            height: 10,
            fontName: 'F1',
          },
          {
            str: 'measurable value across independent functional blocks.',
            transform: [10, 0, 0, 10, 36, 262],
            width: 244,
            height: 10,
            fontName: 'F1',
          },
        ],
        styles: {},
      }),
      getOperatorList: async () => ({
        fnArray: [ops.save, ops.transform, ops.paintImageXObject, ops.restore],
        argsArray: [[], [55, 0, 0, 28, 36, 288], ['Im0', 55, 28], []],
      }),
      commonObjs: { get: () => null },
      render: () => ({ promise: Promise.resolve() }),
    };
    const document_: PdfDocument = {
      numPages: 1,
      getPage: async () => page,
      getMetadata: async () => null,
      loadingTask: { destroy: async () => undefined },
    };
    const translatingEngine: PdfEngine = {
      async *translate(segments) {
        for (const segment of segments) {
          yield {
            id: segment.id,
            final:
              'ユニットとは、Intentから派生した測定可能な価値を提供するために設計された自己完結型の作業要素です。',
          };
        }
      },
    };

    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 340 });
    document.body.append(root);

    const reader = new PdfReader(root, [{ index: 0, width: 300, height: 400 }], {
      document: document_,
      engine: translatingEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      ops,
      onProgress: () => undefined,
    });
    reader.start();

    const host = pageHost(root, 0);
    intersect(host, 20);
    const started = Date.now();
    while (!host.querySelector('.sakutto-cover') && Date.now() - started < 1500) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const cover = host.querySelector('.sakutto-cover');
    expect(cover).toBeInstanceOf(HTMLElement);
    if (!(cover instanceof HTMLElement)) throw new Error('expected cover');
    const background = host.querySelector<HTMLElement>('.sakutto-cover-background');
    expect(background?.getAttribute('aria-hidden')).toBe('true');
    expect(background?.style.clipPath).toBe(cover.style.clipPath);
    expect(background?.style.height).toBe(cover.style.height);
    expect(cover.style.clipPath).toMatch(/^polygon\(/u);
    expect(cover.style.textAlign).toBe('start');
    const spacers = cover.querySelectorAll('span');
    expect(spacers.length).toBeGreaterThanOrEqual(1);
    expect((spacers[0] as HTMLElement).style.display).toBe('inline-block');
    expect(parseFloat((spacers[0] as HTMLElement).style.width)).toBeGreaterThan(40);
    expect(cover.textContent).toContain('ユニットとは');

    reader.destroy();
  });

  it('does not rewrite a finished cover when an unrelated block streams, but repaints on zoom', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      setTransform: () => undefined,
      fillRect: () => undefined,
      measureText: (text: string) => ({ width: text.length * 6 }),
    } as unknown as CanvasRenderingContext2D);

    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const engine: PdfEngine = {
      async *translate(segments) {
        for (const segment of segments) {
          if (segment.text.includes('Second')) {
            yield { id: segment.id, textDelta: '第二段落' };
            await secondGate;
            yield { id: segment.id, final: '第二段落の翻訳です。' };
          } else {
            yield { id: segment.id, final: '第一段落の翻訳です。' };
          }
        }
      },
    };
    const page: PdfPage = {
      ...fakePage({ count: 0 }),
      getViewport: ({ scale }) => ({
        width: 612 * scale,
        height: 792 * scale,
        transform: [scale, 0, 0, -scale, 0, 792 * scale],
      }),
      getTextContent: async () => ({
        items: [
          {
            str: 'First paragraph of source text for testing.',
            transform: [10, 0, 0, 10, 79.2, 620],
            width: 254,
            height: 10,
            fontName: 'F1',
          },
          {
            str: 'Second paragraph of source text for testing.',
            transform: [10, 0, 0, 10, 79.2, 400],
            width: 254,
            height: 10,
            fontName: 'F1',
          },
        ],
        styles: {},
      }),
    };

    let width = 750;
    const root = document.createElement('div');
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => width });
    document.body.append(root);
    const reader = new PdfReader(root, [{ index: 0, width: 612, height: 792 }], {
      document: {
        numPages: 1,
        getPage: async () => page,
        getMetadata: async () => null,
        loadingTask: { destroy: async () => undefined },
      },
      engine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      ops: {},
      onProgress: () => undefined,
    });
    try {
      reader.start();
      const host = pageHost(root, 0);
      intersect(host, 20);
      const covers = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.sakutto-cover')];
      const byText = (part: string): HTMLElement => {
        const cover = covers().find((node) => node.textContent?.includes(part));
        if (!cover) throw new Error(`expected cover containing ${part}`);
        return cover;
      };

      // First block finishes while the second is still streaming its partial text.
      await vi.waitFor(() => {
        expect(byText('第一段落').dataset.state).toBe('done');
        expect(byText('第二段落').dataset.state).toBe('running');
        expect(byText('第二段落').textContent).toBe('第二段落');
      });
      const firstCover = byText('第一段落');
      const secondCover = byText('第二段落');
      const firstTextNode = firstCover.firstChild;
      const secondTextNode = secondCover.firstChild;
      expect(firstTextNode).toBeInstanceOf(Text);

      // Count every DOM mutation inside the finished first cover from here on.
      const mutations: MutationRecord[] = [];
      const observer = new MutationObserver((records) => {
        mutations.push(...records);
      });
      observer.observe(firstCover, {
        childList: true,
        characterData: true,
        attributes: true,
        subtree: true,
      });

      releaseSecond();

      // The second block finishes; its own cover updates to the final text.
      await vi.waitFor(() => {
        expect(byText('第二段落の翻訳です。').dataset.state).toBe('done');
      });
      // Let MutationObserver delivery (a microtask) drain before reading the record.
      await new Promise((resolve) => setTimeout(resolve, 0));
      observer.disconnect();

      // Metric proof: the unchanged first block was not rewritten at all.
      expect(firstCover.isConnected).toBe(true);
      expect(firstCover.textContent).toBe('第一段落の翻訳です。');
      expect(firstCover.firstChild).toBe(firstTextNode);
      expect(mutations).toHaveLength(0);
      expect(byText('第二段落の翻訳です。')).toBe(secondCover);
      expect(secondCover.textContent).toBe('第二段落の翻訳です。');
      expect(secondCover.firstChild).not.toBe(secondTextNode);

      // Zoom (scale change) is a real invalidation: the same cover must repaint.
      const fontSizeBefore = firstCover.style.fontSize;
      width = 420;
      resizeCallback?.([], {} as ResizeObserver);
      await vi.waitFor(() => {
        expect(firstCover.firstChild).not.toBe(firstTextNode);
        expect(firstCover.style.fontSize).not.toBe(fontSizeBefore);
      });
      expect(firstCover.textContent).toBe('第一段落の翻訳です。');
    } finally {
      reader.destroy();
      vi.restoreAllMocks();
    }
  });
});

describe('PdfReader teardown', () => {
  afterEach(() => {
    observerRecords.length = 0;
    resizeCallback = null;
    vi.unstubAllGlobals();
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  it('releases the document through its loading task, which pdf.js 6 requires', () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const root = document.createElement('div');
    document.body.append(root);

    // pdf.js 6 documents have no `destroy` of their own; calling one throws a TypeError.
    const release = vi.fn(async () => undefined);
    const document_: PdfDocument = {
      numPages: 1,
      getPage: async () => fakePage({ count: 0 }),
      getMetadata: async () => null,
      loadingTask: { destroy: release },
    };
    const reader = new PdfReader(root, geometries(1), {
      document: document_,
      engine: silentEngine,
      labels,
      targetLanguage: 'ja',
      form: 'plain',
      onProgress: () => undefined,
    });

    expect(() => reader.destroy()).not.toThrow();
    expect(release).toHaveBeenCalledTimes(1);
    expect(root.childElementCount).toBe(0);
  });
});
