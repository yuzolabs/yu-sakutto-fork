import { OpfsModelFileStore as BrowserModelFileStore } from '@sakutto/models/browser';
import { isFirefoxBuild } from '@/shared/browser';

export * from '@sakutto/models/file-store';

export type OpfsModelFileStore = BrowserModelFileStore;
export const OpfsModelFileStore = {
  open(directoryName = 'sakutto'): Promise<OpfsModelFileStore> {
    return BrowserModelFileStore.open(directoryName, { persist: isFirefoxBuild() });
  },
  fromHandle: BrowserModelFileStore.fromHandle,
};
