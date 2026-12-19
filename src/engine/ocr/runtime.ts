import { createWebOcr } from '@sakutto/ocr/web';
import dictionaryText from '../../../public/ocr/pp-ocrv6-chars.txt?raw';
import type { AssetManager } from '@sakutto/models/asset-manager';
import type { OcrTier } from '@sakutto/models/ocr-catalog';
import type { OcrRuntimeLike } from './host';
import { throwIfOcrAborted } from '@sakutto/ocr/pipeline';

export const OcrRuntime = {
  async create(
    assets: AssetManager<OcrTier>,
    tier: OcrTier,
    signal: AbortSignal,
  ): Promise<OcrRuntimeLike> {
    if (__SAKUTTO_FAKE_ENGINE__) return fakeRuntime(signal);
    return createWebOcr({ assets, dictionary: dictionaryText, tier, signal });
  },
};

/** Deterministic OCR text for the fake-engine e2e build. Never compiled into the release. */
function fakeRuntime(signal: AbortSignal): OcrRuntimeLike {
  const lines = [
    'LOCAL TRANSLATION NOTES',
    'A private tool for every reader.',
    'Open a page and choose a language.',
    'The text stays on this device.',
  ];
  return {
    recognize: async (image, runSignal) => {
      throwIfOcrAborted(signal);
      throwIfOcrAborted(runSignal);
      const regions = lines.map((text, index) => {
        const top = 12 + index * 18;
        return {
          text,
          confidence: 1,
          recognitionConfidence: 1,
          symbolScores: [],
          vertical: false,
          quad: [
            { x: 10, y: top },
            { x: Math.max(20, image.width - 10), y: top },
            { x: Math.max(20, image.width - 10), y: top + 14 },
            { x: 10, y: top + 14 },
          ] as const,
        };
      });
      return { regions, lines: [], text: lines.join('\n') };
    },
    release: () => undefined,
  };
}
