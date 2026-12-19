import { OCR_CHARSET } from '@sakutto/models';
import { createWebOcr } from '@sakutto/ocr/web';
import { OcrHost } from '@/engine/ocr/host';
import { MemoryFileStore } from './support/fakes';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface CreateOcrOptions {
  backend?: string;
  detMaxSide?: number;
  detection?: Record<string, number>;
  dictionary?: string;
  detModel?: unknown;
  recModel?: unknown;
}

const { createOcrMock, dispose, recognizeImageData } = vi.hoisted(() => ({
  createOcrMock: vi.fn(),
  dispose: vi.fn(),
  recognizeImageData: vi.fn(),
}));

vi.mock('warpocr', () => ({ createOcr: createOcrMock }));

const DICTIONARY = Array.from({ length: OCR_CHARSET.entries }, () => 'a').join('\n');

function box(left: number, top: number, right: number, bottom: number) {
  return [
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ];
}

function assets() {
  const readFile = vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])]));
  return { readFile };
}

const engine = {
  backend: 'wasm',
  probe: null,
  recognize: vi.fn(),
  recognizeImageData,
  dispose,
};

beforeEach(() => {
  createOcrMock.mockReset();
  recognizeImageData.mockReset();
  dispose.mockReset();
  createOcrMock.mockResolvedValue(engine);
});

describe('WarpOCR web runtime', () => {
  it('passes the auto backend and standard-tier detection thresholds to createOcr', async () => {
    const assetManager = assets();
    const ocr = await createWebOcr({ assets: assetManager, dictionary: DICTIONARY });

    expect(assetManager.readFile).toHaveBeenNthCalledWith(
      1,
      'standard',
      'tiny_det.onnx',
      expect.any(AbortSignal),
    );
    expect(assetManager.readFile).toHaveBeenNthCalledWith(
      2,
      'standard',
      'small_rec.onnx',
      expect.any(AbortSignal),
    );
    expect(createOcrMock).toHaveBeenCalledTimes(1);
    const options = createOcrMock.mock.calls[0]?.[0] as CreateOcrOptions;
    expect(options.backend).toBe('auto');
    expect(options.detMaxSide).toBe(1600);
    expect(options.detection).toMatchObject({
      thresh: 0.2,
      boxThresh: 0.4,
      unclipRatio: 1.4,
      maxCandidates: 3000,
      minSide: 3,
      verticalRatio: 1.5,
    });
    expect(options.dictionary).toBe(DICTIONARY);
    expect(options.detModel).toBeInstanceOf(ArrayBuffer);
    expect(options.recModel).toBeInstanceOf(ArrayBuffer);
    await ocr.release();
  });

  it('passes the wasm backend and high-tier box threshold to createOcr', async () => {
    const assetManager = assets();
    const ocr = await createWebOcr({
      assets: assetManager,
      dictionary: DICTIONARY,
      tier: 'high',
      backend: 'wasm',
    });

    expect(assetManager.readFile).toHaveBeenNthCalledWith(
      1,
      'high',
      'medium_det.onnx',
      expect.any(AbortSignal),
    );
    expect(assetManager.readFile).toHaveBeenNthCalledWith(
      2,
      'high',
      'medium_rec.onnx',
      expect.any(AbortSignal),
    );
    const options = createOcrMock.mock.calls[0]?.[0] as CreateOcrOptions;
    expect(options.backend).toBe('wasm');
    expect(options.detection).toMatchObject({ boxThresh: 0.45 });
    await ocr.release();
  });

  it('maps recognized regions through reading order and keeps symbol scores', async () => {
    const result = {
      text: 'engine text is not returned directly',
      timings: {
        detMs: 1,
        dbMs: 2,
        recMs: 3,
        totalMs: 6,
        totalReadbackBytes: 32,
        boxCount: 3,
        bucketCount: 1,
      },
      regions: [
        {
          quad: box(60, 10, 100, 30),
          text: 'world',
          confidence: 0.8,
          vertical: false,
        },
        {
          quad: box(10, 40, 50, 60),
          text: 'next',
          confidence: 0.7,
          vertical: false,
          symbolScores: [0.6],
        },
        {
          quad: box(10, 10, 50, 30),
          text: 'Hello',
          confidence: 0.9,
          vertical: false,
          symbolScores: [0.8, 1],
        },
      ],
    };
    recognizeImageData.mockResolvedValue(result);
    const image = { data: new Uint8ClampedArray(16), width: 2, height: 2 };
    const controller = new AbortController();
    const ocr = await createWebOcr({ assets: assets(), dictionary: DICTIONARY });

    const output = await ocr.recognize(image, controller.signal);

    expect(recognizeImageData).toHaveBeenCalledWith(
      { data: image.data, width: 2, height: 2 },
      { signal: controller.signal },
    );
    expect(output.text).toBe('Hello world\nnext');
    expect(output.lines.map((line) => line.items.map((item) => item.text))).toEqual([
      ['Hello', 'world'],
      ['next'],
    ]);
    expect(output.regions.map((region) => region.text)).toEqual(['Hello', 'world', 'next']);
    expect(output.regions[0]).toMatchObject({
      quad: box(10, 10, 50, 30),
      confidence: 0.9,
      recognitionConfidence: 0.9,
      vertical: false,
      symbolScores: [0.8, 1],
    });
    expect(output.regions[1]).toMatchObject({ text: 'world', symbolScores: [] });
    await ocr.release();
  });

  it('disposes a cancelled cold start exactly once without releasing its replacement', async () => {
    const started = Promise.withResolvers<void>();
    const loading = Promise.withResolvers<typeof engine>();
    createOcrMock.mockImplementationOnce(() => {
      started.resolve();
      return loading.promise;
    });
    const late = { ...engine, dispose: vi.fn() };
    recognizeImageData.mockResolvedValue({ regions: [] });
    const host = new OcrHost({
      createAssetStore: async () => new MemoryFileStore(),
      createRuntime: async (_, tier, signal) =>
        createWebOcr({ assets: assets(), tier, dictionary: DICTIONARY, signal }),
    });
    const image = { data: new Uint8ClampedArray(16), width: 2, height: 2 };
    const cancelled = host.recognize('first', 'standard', image);
    await started.promise;
    host.cancel('first');
    await expect(cancelled).rejects.toMatchObject({ code: 'aborted' });
    await expect(host.recognize('retry', 'standard', image)).resolves.toMatchObject({ text: '' });
    loading.resolve(late);
    await vi.waitFor(() => expect(late.dispose).toHaveBeenCalledOnce());
    expect(dispose).not.toHaveBeenCalled();
    await host.recognize('again', 'standard', image);
    expect(createOcrMock).toHaveBeenCalledTimes(2);
    await host.delete('standard');
    expect(late.dispose).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('keeps the cancellation error if late disposal throws', async () => {
    const controller = new AbortController();
    createOcrMock.mockImplementationOnce(() => {
      controller.abort();
      return engine;
    });
    dispose.mockImplementationOnce(() => {
      throw new Error('GPU no longer available');
    });
    await expect(
      createWebOcr({
        assets: assets(),
        dictionary: DICTIONARY,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('disposes the WarpOCR engine on release', async () => {
    const ocr = await createWebOcr({ assets: assets(), dictionary: DICTIONARY });
    expect(dispose).not.toHaveBeenCalled();

    await ocr.release();

    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
