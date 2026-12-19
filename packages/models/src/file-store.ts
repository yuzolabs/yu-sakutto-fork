import type { ModelId } from './catalog';

export interface StorageEstimate {
  usage: number;
  quota: number;
}

export interface ModelFileStat {
  size: number;
  lastModified: number;
}

export interface ModelFileWriter {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export interface ModelFileStore {
  size(path: string): Promise<number>;
  stat(path: string): Promise<ModelFileStat | null>;
  append(path: string, chunk: Uint8Array, offset: number): Promise<void>;
  createWriter(
    path: string,
    offset: number,
    options?: { keepExistingData?: boolean },
  ): Promise<ModelFileWriter>;
  read(path: string): Promise<Blob>;
  move(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  removeDirectory(path: string): Promise<void>;
  estimate(): Promise<StorageEstimate>;
  pruneStalePartFiles?(modelId: ModelId, keepPath: string): Promise<void>;
}

export function isPermissionDenied(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === 'NotAllowedError' || error.name === 'SecurityError')
  );
}
