import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createModelManager, DEFAULT_MODEL_ID } from '@sakutto/models';
import { openNodeModelStore } from '@sakutto/models/node';
import { MemoryFileStore } from './support/fakes';

describe('@sakutto/models', () => {
  it('never fetches when opening a missing model or downloading without consent', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const models = createModelManager({ store: new MemoryFileStore(), fetchImpl });

    await expect(models.open()).rejects.toMatchObject({ code: 'model-missing' });
    await expect(
      Reflect.apply(models.download, models, [DEFAULT_MODEL_ID, { acceptLicense: false }]),
    ).rejects.toThrow('PLaMo Community License');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('resumes a file on disk, commits it and opens it as a Blob', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sakutto-models-'));
    try {
      const store = await openNodeModelStore(directory);
      await store.append('model/weights.part', Uint8Array.of(1, 2), 0);
      const writer = await store.createWriter('model/weights.part', 2);
      await writer.write(Uint8Array.of(3, 4));
      await writer.close();
      await store.move('model/weights.part', 'model/weights');

      const blob = await store.read('model/weights');
      expect(await blob.bytes()).toEqual(Uint8Array.of(1, 2, 3, 4));
      expect(await store.size('model/weights.part')).toBe(0);
      expect(() => store.path('../outside')).toThrow(TypeError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
