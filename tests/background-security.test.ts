import { beforeAll, describe, expect, it, vi } from 'vitest';

type Listener = (...args: unknown[]) => unknown;

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, ((...args: unknown[]) => unknown)[]>(),
  sweepStoredPdfs: vi.fn(async () => undefined),
  readFolderGrantPending: vi.fn(async () => null),
}));

/** Any API the worker touches while it starts: callable, awaitable to nothing, and nested. */
vi.mock('wxt/browser', () => {
  const stub = (path: string): unknown => {
    const children = new Map<string, unknown>();
    return new Proxy(() => undefined, {
      get(_target, key) {
        if (typeof key !== 'string' || key === 'then') return undefined;
        if (path === 'browser.runtime' && key === 'id') return 'self';
        if (path === 'browser.runtime' && key === 'getURL') {
          return (file: string) => `chrome-extension://self${file}`;
        }
        if (path === 'browser.runtime' && key === 'lastError') return undefined;
        if (path === 'browser.i18n' && key === 'getUILanguage') return () => 'en';
        if (!children.has(key)) children.set(key, stub(`${path}.${key}`));
        return children.get(key);
      },
      apply(_target, _self, args: unknown[]) {
        if (path.endsWith('.addListener')) {
          const event = path.slice(0, -'.addListener'.length);
          mocks.listeners.set(event, [...(mocks.listeners.get(event) ?? []), args[0] as Listener]);
          return undefined;
        }
        if (path.endsWith('.query')) return Promise.resolve([]);
        return Promise.resolve(path.startsWith('browser.storage.') ? {} : undefined);
      },
    });
  };
  return { browser: stub('browser') };
});

vi.mock('@/background/pdf-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/background/pdf-store')>()),
  sweepStoredPdfs: mocks.sweepStoredPdfs,
}));

vi.mock('@/shared/folder-grant-pending', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/folder-grant-pending')>()),
  readFolderGrantPending: mocks.readFolderGrantPending,
}));

function listeners(event: string): Listener[] {
  return mocks.listeners.get(event) ?? [];
}

let sweepsAtStart = 0;

beforeAll(async () => {
  const background = await import('@/entrypoints/background');
  void background.default.main();
  sweepsAtStart = mocks.sweepStoredPdfs.mock.calls.length;
});

describe('background startup', () => {
  it('sweeps leftover PDF copies when the worker and the browser start', () => {
    expect(sweepsAtStart).toBe(1);
    mocks.sweepStoredPdfs.mockClear();
    for (const listener of listeners('browser.runtime.onStartup')) listener();
    expect(mocks.sweepStoredPdfs).toHaveBeenCalledTimes(1);
  });
});

describe('folder grant completion sender', () => {
  function answer(url: string): unknown {
    const sendResponse = vi.fn();
    for (const listener of listeners('browser.runtime.onMessage')) {
      listener({ type: 'folder:grant-complete' }, { id: 'self', url }, sendResponse);
    }
    return sendResponse.mock.calls[0]?.[0];
  }

  it.each([
    'https://example.com/popup.html',
    'https://example.com/folder-enable.html?x=1',
    'chrome-extension://other/popup.html',
    'chrome-extension://self/nested/popup.html',
  ])('refuses %s', (url) => {
    mocks.readFolderGrantPending.mockClear();
    expect(answer(url)).toBe(false);
    expect(mocks.readFolderGrantPending).not.toHaveBeenCalled();
  });

  it.each([
    'chrome-extension://self/popup.html',
    'chrome-extension://self/folder-enable.html?tab=1',
  ])('accepts %s', (url) => {
    mocks.readFolderGrantPending.mockClear();
    answer(url);
    expect(mocks.readFolderGrantPending).toHaveBeenCalled();
  });
});
