import { openAsBlob } from 'node:fs';
import { mkdir, open, rename, rm, stat, statfs } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { ModelFileStat, ModelFileStore, ModelFileWriter, StorageEstimate } from './file-store';

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export interface NodeModelStore extends ModelFileStore {
  path(relativePath: string): string;
}

export async function openNodeModelStore(directoryPath: string): Promise<NodeModelStore> {
  const root = resolve(directoryPath);
  await mkdir(root, { recursive: true });

  function path(relativePath: string): string {
    const result = resolve(root, relativePath);
    const withinRoot = relative(root, result);
    if (!withinRoot || isAbsolute(relativePath) || relativePath.split(/[\\/]/u).includes('..')) {
      throw new TypeError('Model storage paths must be relative to the storage directory.');
    }
    return result;
  }

  async function fileStat(relativePath: string): Promise<ModelFileStat | null> {
    try {
      const info = await stat(path(relativePath));
      return info.isFile() ? { size: info.size, lastModified: info.mtimeMs } : null;
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    }
  }

  async function createWriter(
    relativePath: string,
    offset: number,
    options?: { keepExistingData?: boolean },
  ): Promise<ModelFileWriter> {
    const target = path(relativePath);
    await mkdir(dirname(target), { recursive: true });
    const keep = options?.keepExistingData ?? offset > 0;
    const file = await (keep
      ? open(target, 'r+').catch(async (error: unknown) => {
          if (!hasCode(error, 'ENOENT')) throw error;
          return open(target, 'wx+').catch((creationError: unknown) => {
            if (!hasCode(creationError, 'EEXIST')) throw creationError;
            return open(target, 'r+');
          });
        })
      : open(target, 'w'));
    let position = offset;
    return {
      async write(chunk) {
        let written = 0;
        while (written < chunk.length) {
          const count = (await file.write(chunk, written, chunk.length - written, position))
            .bytesWritten;
          if (!count) throw new Error('Could not write model data.');
          written += count;
          position += count;
        }
      },
      close: () => file.close(),
    };
  }

  return {
    path,
    size: async (name) => (await fileStat(name))?.size ?? 0,
    stat: fileStat,
    createWriter,
    async append(name, chunk, offset) {
      const writer = await createWriter(name, offset, { keepExistingData: true });
      try {
        await writer.write(chunk);
      } finally {
        await writer.close();
      }
    },
    read: (name) => openAsBlob(path(name)),
    async move(from, to) {
      const target = path(to);
      await mkdir(dirname(target), { recursive: true });
      await rename(path(from), target);
    },
    remove: (name) => rm(path(name), { force: true }),
    removeDirectory: (name) => rm(path(name), { force: true, recursive: true }),
    async estimate(): Promise<StorageEstimate> {
      const info = await statfs(root);
      return { usage: 0, quota: info.bavail * info.bsize };
    },
  };
}
