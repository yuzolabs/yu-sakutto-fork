// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageTranslationController } from '@/dom/image-translation';
import { uiShadow } from '@/dom/overlay';
import { createDefaultSettings } from '@/shared/settings';
import type { OcrResult } from '@sakutto/ocr/types';

const extension = vi.hoisted(() => ({
  sendMessage: vi.fn<(message: unknown) => Promise<unknown>>(),
}));

vi.mock('wxt/browser', () => ({
  browser: {
    i18n: { getMessage: () => '', getUILanguage: () => 'en' },
    runtime: { sendMessage: (message: unknown) => extension.sendMessage(message) },
  },
}));

const line = {
  text: 'Hello',
  recognitionConfidence: 0.95,
  quad: [
    { x: 0, y: 0 },
    { x: 50, y: 0 },
    { x: 50, y: 12 },
    { x: 0, y: 12 },
  ],
};
const ocr = {
  text: 'Hello',
  regions: [line],
  lines: [{ orientation: 'horizontal', items: [{ text: 'Hello' }] }],
} as unknown as OcrResult;

const labels = {
  heading: 'Image translation',
  pending: 'Working',
  failed: 'Failed',
  empty: 'Empty',
  close: 'Close',
  original: 'Recognized text',
  permission: 'Permission',
  copy: 'Copy',
  copied: 'Copied',
  copyFailed: 'Could not copy',
  resize: 'Resize',
};

function settings() {
  return createDefaultSettings('en');
}

function stubCanvas(): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    return {
      drawImage: vi.fn(),
      getImageData: () => ({
        width: this.width,
        height: this.height,
        data: new Uint8ClampedArray(this.width * this.height * 4).fill(255),
      }),
    } as unknown as CanvasRenderingContext2D;
  });
}

afterEach(() => {
  extension.sendMessage.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement
    .querySelectorAll('[data-sakutto-image-translation]')
    .forEach((node) => node.remove());
});

describe('ImageTranslationController screen region', () => {
  const rect = { x: 10, y: 20, width: 200, height: 100 };

  function fakeScreenshot(): void {
    vi.stubGlobal(
      'Image',
      class {
        naturalWidth = window.innerWidth * 2;
        naturalHeight = window.innerHeight * 2;
        src = '';
        async decode(): Promise<void> {}
      },
    );
  }

  function regionController(capture: () => Promise<unknown>) {
    const sendMessage = vi.fn(capture);
    extension.sendMessage.mockImplementation(async (message) =>
      (message as { type?: string }).type === 'image:capture' ? sendMessage() : null,
    );
    const recognize = vi.fn<(payload: unknown) => Promise<OcrResult>>(async () => ocr);
    const controller = new ImageTranslationController({
      labels: { ...labels, captureFailed: 'Capture failed' },
      recognize,
      translate: async function* () {
        yield { id: 'line-0', final: 'translated', engine: 'plamo' } as const;
      },
      loadSettings: async () => settings(),
    });
    const body = () =>
      uiShadow(
        document.querySelector<HTMLElement>('[data-sakutto-image-translation]'),
      )?.querySelector('.body')?.textContent;
    return { controller, recognize, sendMessage, body };
  }

  it('captures before showing the panel, crops at device resolution and anchors below', async () => {
    stubCanvas();
    fakeScreenshot();
    let frames = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames += 1;
      queueMicrotask(() => callback(0));
      return frames;
    });
    const atCapture: Array<{ frames: number; panel: Element | null }> = [];
    const { controller, recognize, body } = regionController(async () => {
      atCapture.push({
        frames,
        panel: document.querySelector('[data-sakutto-image-translation]'),
      });
      return 'data:image/png;base64,cG5n';
    });
    await controller.startRegion(rect);

    expect(extension.sendMessage).toHaveBeenCalledWith({ type: 'image:capture', rect });
    expect(atCapture).toEqual([{ frames: 2, panel: null }]);
    expect(recognize.mock.calls[0]?.[0]).toMatchObject({ width: 400, height: 200 });
    expect(body()).toBe('translated');
    const host = document.querySelector<HTMLElement>('[data-sakutto-image-translation]');
    expect(Number.parseFloat(host?.style.top ?? '')).toBeGreaterThanOrEqual(rect.y + rect.height);

    controller.close();
  });

  it('reuses the captured pixels when retrying after the OCR model download', async () => {
    stubCanvas();
    fakeScreenshot();
    let modelsReady = false;
    const sent: Array<{ type?: string; image?: unknown }> = [];
    extension.sendMessage.mockImplementation(async (message) => {
      const request = message as { type?: string };
      sent.push(request);
      if (request.type === 'image:capture') return 'data:image/png;base64,cG5n';
      if (request.type !== 'ocr:recognize') return null;
      return modelsReady ? ocr : { __ocrError: 'model-missing' };
    });
    const controller = new ImageTranslationController({
      labels: { ...labels, ocrMissing: 'Need OCR models' },
      translate: async function* () {
        yield { id: 'line-0', final: 'translated', engine: 'plamo' } as const;
      },
      loadSettings: async () => settings(),
    });
    await controller.startRegion(rect);
    modelsReady = true;
    controller.updateOcrDownload({
      id: 'standard',
      state: 'ready',
      received: 1,
      total: 1,
      progress: 1,
    });

    await vi.waitFor(() =>
      expect(
        uiShadow(
          document.querySelector<HTMLElement>('[data-sakutto-image-translation]'),
        )?.querySelector('.body')?.textContent,
      ).toBe('translated'),
    );
    expect(sent.filter((message) => message.type === 'image:capture')).toHaveLength(1);
    const recognized = sent.filter((message) => message.type === 'ocr:recognize');
    expect(recognized).toHaveLength(2);
    expect(recognized[1]?.image).toEqual(recognized[0]?.image);
    controller.close();
  });

  it('asks for the licence instead of offering a download that would be refused', async () => {
    stubCanvas();
    fakeScreenshot();
    let current = settings();
    const sent: string[] = [];
    extension.sendMessage.mockImplementation(async (message) => {
      const { type } = message as { type: string };
      sent.push(type);
      if (type === 'image:capture') return 'data:image/png;base64,cG5n';
      return type === 'ocr:recognize' ? { __ocrError: 'model-missing' } : true;
    });
    const controller = new ImageTranslationController({
      labels: {
        ...labels,
        ocrMissing: 'Need OCR models',
        needsConsent: 'Accept the licence first',
        openSetup: 'Open setup',
      },
      ocrDownloadLabel: () => 'Download',
      loadSettings: async () => current,
    });
    await controller.startRegion(rect);
    const shadow = uiShadow(
      document.querySelector<HTMLElement>('[data-sakutto-image-translation]'),
    );
    const button = () =>
      document.querySelector<HTMLElement>('[data-sakutto-image-translation]') &&
      uiShadow(
        document.querySelector<HTMLElement>('[data-sakutto-image-translation]'),
      )?.querySelector<HTMLButtonElement>('.ocr-download');

    expect(shadow?.querySelector('.ocr-message')?.textContent).toBe('Accept the licence first');
    expect(button()?.textContent).toBe('Open setup');
    button()?.click();
    await vi.waitFor(() => expect(sent).toContain('ui:open-setup'));
    expect(sent).not.toContain('ocr:download');

    current = {
      ...current,
      consent: {
        license: 'plamo-community',
        version: '2026-11-05',
        notice: '2026-11-06',
        acceptedAt: '2026-11-05T00:00:00.000Z',
        ageNoticeShown: true,
      },
    };
    await controller.resumeAfterConsent();
    await vi.waitFor(() => expect(button()?.textContent).toBe('Download'));
    button()?.click();
    await vi.waitFor(() => expect(sent).toContain('ocr:download'));
    expect(sent.filter((type) => type === 'image:capture')).toHaveLength(1);
    controller.close();
  });

  it('maps the selection into the screenshot under pinch zoom', async () => {
    stubCanvas();
    fakeScreenshot();
    vi.stubGlobal('visualViewport', {
      width: window.innerWidth / 2,
      height: window.innerHeight / 2,
      offsetLeft: 4,
      offsetTop: 6,
    });
    const { controller, recognize } = regionController(async () => 'data:image/png;base64,cG5n');
    await controller.startRegion(rect);

    expect(extension.sendMessage).toHaveBeenCalledWith({
      type: 'image:capture',
      rect: { x: 6, y: 14, width: 200, height: 100 },
    });
    // The fake screenshot is twice the window, and the zoomed view shows half of it.
    expect(recognize.mock.calls[0]?.[0]).toMatchObject({ width: 800, height: 400 });
    controller.close();
  });

  it('clips to the actual panned visual viewport and scales to the bitmap', async () => {
    stubCanvas();
    fakeScreenshot();
    vi.stubGlobal('visualViewport', {
      width: window.innerWidth / 4,
      height: window.innerHeight / 4,
      scale: 2,
      offsetLeft: 50,
      offsetTop: 60,
    });
    const { controller, recognize } = regionController(async () => 'data:image/png;base64,cG5n');
    await controller.startRegion({ x: 10, y: 100, width: 500, height: 500 });

    const height = window.innerHeight / 4 - 40;
    expect(extension.sendMessage).toHaveBeenCalledWith({
      type: 'image:capture',
      rect: { x: 0, y: 40, width: window.innerWidth / 4, height },
    });
    expect(recognize.mock.calls[0]?.[0]).toMatchObject({
      width: window.innerWidth * 2,
      height: height * 8,
    });
    controller.close();
  });

  it('does not capture when the selection is fully outside the visual viewport', async () => {
    vi.stubGlobal('visualViewport', { width: 300, height: 200, offsetLeft: 300, offsetTop: 0 });
    const { controller, recognize, sendMessage, body } = regionController(async () => null);
    await controller.startRegion(rect);

    expect(sendMessage).not.toHaveBeenCalled();
    expect(recognize).not.toHaveBeenCalled();
    expect(body()).toBe('Capture failed');
    controller.close();
  });

  it('says so when the screen cannot be captured', async () => {
    const { controller, recognize, body } = regionController(async () => null);
    await controller.startRegion(rect);
    expect(body()).toBe('Capture failed');
    expect(recognize).not.toHaveBeenCalled();
    controller.close();
  });

  it('drops a region that was closed before its capture', async () => {
    const { controller, sendMessage } = regionController(async () => null);
    const started = controller.startRegion(rect);
    controller.close();
    await started;
    expect(sendMessage).not.toHaveBeenCalled();
    expect(document.querySelector('[data-sakutto-image-translation]')).toBeNull();
  });
});
