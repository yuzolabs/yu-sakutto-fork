import { DEFAULT_MODEL_ID, type ModelId } from './catalog';
import type { DownloadProgress } from './download';
import { ModelManager, type ModelManagerOptions } from './manager';

export { AssetManager, type AssetManagerOptions, type AssetDownloadOptions } from './asset-manager';
export type { AssetBundle, AssetFile, AssetPin, AssetStatus } from './asset';
export { DEFAULT_MODEL_ID, MODEL_CATALOG, type ModelEntry, type ModelId } from './catalog';
export type { DownloadProgress } from './download';
export type { ModelFileStore, ModelFileWriter, ModelFileStat, StorageEstimate } from './file-store';
export type { ModelStatus, ModelState } from './status';
export {
  DEFAULT_OCR_TIER,
  getOcrTier,
  isOcrTier,
  OCR_CHARSET,
  OCR_MODEL_CATALOG,
  OCR_TIER_CATALOG,
  SELECTABLE_OCR_TIERS,
  type OcrModelEntry,
  type OcrModelId,
  type OcrModelRole,
  type OcrModelWithRole,
  type OcrTier,
  type OcrTierEntry,
} from './ocr-catalog';

export interface ModelDownloadOptions {
  acceptLicense: 'plamo-community';
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
}

export type CreateModelManagerOptions = Pick<
  ModelManagerOptions,
  'store' | 'fetchImpl' | 'onStatus'
>;

export function createModelManager(options: CreateModelManagerOptions) {
  const manager = new ModelManager(options);
  return {
    status: (id: ModelId = DEFAULT_MODEL_ID) => manager.status(id),
    open: (id: ModelId = DEFAULT_MODEL_ID, signal?: AbortSignal) =>
      manager.open(id, signal ? { signal } : {}),
    async download(id: ModelId, { acceptLicense, signal, onProgress }: ModelDownloadOptions) {
      if (acceptLicense !== 'plamo-community') {
        throw new TypeError(
          'PLaMo downloads require explicit acceptance of the PLaMo Community License.',
        );
      }
      await manager.download(id, {
        signal: signal ?? new AbortController().signal,
        ...(onProgress ? { onProgress } : {}),
      });
    },
    remove: (id: ModelId) => manager.deleteModel(id),
  };
}
