import { abortError, EngineError, isAbortError, isEngineError } from '@sakutto/core/errors';
import { OCR_CHARSET, OCR_TIER_CATALOG, type AssetManager, type OcrTier } from '@sakutto/models';
import { createOcr, type WarpOcrEngine } from 'warpocr';
import { groupReadingLines } from './order';
import { throwIfOcrAborted } from './pipeline';
import type { ImageDataLike, OcrRegion, OcrResult } from './types';

export interface WebOcrOptions {
  assets: Pick<AssetManager<OcrTier>, 'readFile'>;
  dictionary: string;
  /**
   * @deprecated WarpOCR embeds its entire runtime and loads no external WASM/JS assets,
   * so this option is ignored. It is validated but unused, and will be removed in the
   * next major release.
   */
  assetBase?: string | URL;
  tier?: OcrTier;
  signal?: AbortSignal;
  backend?: 'auto' | 'wasm';
}

function validateDictionary(dictionaryText: string, signal: AbortSignal): void {
  throwIfOcrAborted(signal);
  const dictionary = dictionaryText.endsWith('\n')
    ? dictionaryText.slice(0, -1).split('\n')
    : dictionaryText.split('\n');
  if (dictionary.length !== OCR_CHARSET.entries) {
    throw new Error(`OCR dictionary has ${String(dictionary.length)} entries`);
  }
}

/**
 * WarpOCR embeds its entire runtime (no external WASM/JS assets), so `assetBase` is
 * unused — but while the deprecated option is still accepted, the same-origin invariant
 * enforced by the previous ONNX Runtime integration is kept as defense in depth.
 */
function validateSameOriginAssetBase(input: string | URL): void {
  const location = globalThis.location?.href;
  if (!location) throw new Error('Web OCR requires a browser origin.');
  const current = new URL(location);
  const base = new URL(input, current);
  if (
    !current.host ||
    base.protocol !== current.protocol ||
    base.host !== current.host ||
    base.username ||
    base.password
  ) {
    throw new Error('The OCR asset base must be on the current origin.');
  }
}

/** Warm the zero-dependency WarpOCR engine (WebGPU with a Rust WASM-SIMD fallback). */
export class OcrRuntime {
  private constructor(private readonly engine: WarpOcrEngine) {}

  static async create({
    assets,
    dictionary: dictionaryText,
    assetBase,
    tier = 'standard',
    signal = new AbortController().signal,
    backend = 'auto',
  }: WebOcrOptions): Promise<OcrRuntime> {
    throwIfOcrAborted(signal);
    if (assetBase !== undefined) validateSameOriginAssetBase(assetBase);
    const entry = OCR_TIER_CATALOG[tier];
    try {
      validateDictionary(dictionaryText, signal);
      const [detBlob, recBlob] = await Promise.all([
        assets.readFile(tier, `${entry.det.id}.onnx`, signal),
        assets.readFile(tier, `${entry.rec.id}.onnx`, signal),
      ]);
      throwIfOcrAborted(signal);
      const [detBytes, recBytes] = await Promise.all([
        detBlob.arrayBuffer(),
        recBlob.arrayBuffer(),
      ]);
      throwIfOcrAborted(signal);
      const engine = await createOcr({
        detModel: detBytes,
        recModel: recBytes,
        dictionary: dictionaryText,
        backend: backend === 'wasm' ? 'wasm' : 'auto',
        detMaxSide: 1600,
        detection: {
          thresh: 0.2,
          boxThresh: tier === 'standard' ? 0.4 : 0.45,
          unclipRatio: 1.4,
          maxCandidates: 3000,
          minSide: 3,
          verticalRatio: 1.5,
        },
      });
      // Until the wrapper is returned, the host cannot release this engine. A cancellation
      // during createOcr must dispose the late result here, before dropping ownership.
      if (signal.aborted) {
        engine.dispose();
        throw abortError();
      }
      return new OcrRuntime(engine);
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw abortError();
      if (isEngineError(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new EngineError('model-load-failed', `OCR runtime could not start: ${message}`, {
        cause: error,
        retryable: true,
      });
    }
  }

  async recognize(image: ImageDataLike, signal?: AbortSignal): Promise<OcrResult> {
    throwIfOcrAborted(signal);
    const res = await this.engine.recognizeImageData(
      { data: image.data, width: image.width, height: image.height },
      { ...(signal !== undefined ? { signal } : {}) },
    );
    throwIfOcrAborted(signal);
    const rawRegions: OcrRegion[] = res.regions.map((r) => ({
      quad: r.quad,
      confidence: r.confidence,
      vertical: r.vertical,
      text: r.text,
      recognitionConfidence: r.confidence,
      symbolScores: r.symbolScores ?? [],
    }));
    const lines = groupReadingLines(rawRegions);
    const regions = lines.flatMap((line) => line.items);
    const text = lines.map((line) => line.items.map((item) => item.text).join(' ')).join('\n');
    return { regions, lines, text };
  }

  async release(): Promise<void> {
    this.engine.dispose();
  }
}

export function createWebOcr(options: WebOcrOptions): Promise<OcrRuntime> {
  return OcrRuntime.create(options);
}
