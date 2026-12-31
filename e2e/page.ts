import { mkdir, writeFile } from 'node:fs/promises';
import type { Page, Worker } from '@playwright/test';

export const FIXTURE_ORIGIN = 'http://127.0.0.1:4173';
export const MARKER = '§en§';

interface ExtensionChrome {
  tabs: {
    query(query: Record<string, unknown>): Promise<Array<{ id?: number }>>;
    get(tabId: number): Promise<{ id?: number; url?: string }>;
    sendMessage(tabId: number, message: unknown): Promise<unknown>;
  };
  scripting: {
    executeScript(options: { target: { tabId: number }; files: string[] }): Promise<unknown>;
    executeScript(options: {
      target: { tabId: number };
      func: (mode: 'open') => void;
      args: ['open'];
    }): Promise<unknown>;
  };
  commands: {
    getAll(): Promise<Array<{ name?: string; shortcut?: string }>>;
    onCommand: {
      dispatch(command: string, tab: unknown): Promise<void>;
    };
  };
  contextMenus: {
    onClicked: unknown;
  };
  storage: {
    local: {
      set(items: Record<string, unknown>): Promise<void>;
      get(key: string): Promise<Record<string, unknown>>;
      remove(key: string): Promise<void>;
    };
  };
}

export async function resetExtensionStorage(
  worker: Worker,
  options: {
    targetLanguage?: string;
    translateVideoCaptions?: boolean;
    translateXBody?: boolean;
    videoCaptionDisplay?: 'replace' | 'bilingual';
    captionCustomHosts?: string[];
    translationPopupSize?: number;
    translationPopupWidth?: number;
    selectionReplace?: boolean;
    translationReveal?: 'stream' | 'smooth' | 'sentence';
    gmailTranslateBanner?: boolean;
    gmailAutoTranslateLangs?: string[];
    gmailNeverTranslateLangs?: string[];
  } = {},
): Promise<void> {
  const targetLanguage = options.targetLanguage ?? 'en';
  const translateVideoCaptions = options.translateVideoCaptions === true;
  const translateXBody = options.translateXBody === true;
  const videoCaptionDisplay = options.videoCaptionDisplay ?? 'bilingual';
  const captionCustomHosts = options.captionCustomHosts ?? [];
  const translationPopupSize = options.translationPopupSize ?? 100;
  const translationPopupWidth = options.translationPopupWidth ?? 0;
  const selectionReplace = options.selectionReplace === true;
  const translationReveal = options.translationReveal ?? 'smooth';
  const gmailTranslateBanner = options.gmailTranslateBanner !== false;
  const gmailAutoTranslateLangs = options.gmailAutoTranslateLangs ?? [];
  const gmailNeverTranslateLangs = options.gmailNeverTranslateLangs ?? [];
  const settings = {
    schemaVersion: 1,
    targetLanguage,
    form: 'polite',
    display: 'replace',
    selectionReplace,
    consent: null,
    highQualityDismissed: false,
    glossary: [],
    idleMinutes: 5,
    tier: 'auto',
    pace: 'quality',
    composeIcon: true,
    shortcutsEnabled: {
      'translate-page': true,
      'toggle-bilingual': true,
      'translate-selection': true,
      'translate-compose': true,
    },
    composeTargetLanguage: null,
    composeInstantReplace: false,
    composePlacement: 'above',
    selectedModelId: 'plamo-3-translate-0.8b-q4_k_m',
    engineSource: 'in-browser',
    localServerUrl: 'http://127.0.0.1:8080/v1',
    localServerModel: '',
    localServerApiKey: '',
    localServerTimeoutMs: 120_000,
    localServerAllowRemote: false,
    localServerParallel: 8,
    localServerExperimentalAck: false,
    translateVideoCaptions,
    translateXBody,
    videoCaptionDisplay,
    captionCustomHosts,
    translationPopupSize,
    translationPopupWidth,
    translationReveal,
    gmailTranslateBanner,
    gmailAutoTranslateLangs,
    gmailNeverTranslateLangs,
  };

  // The background worker seeds default settings on startup when storage is empty. Under
  // load that write can land after this one and clobber it, so compare the whole object
  // and rewrite until the value stays stable across a window. Once this write is the
  // value in storage the startup seeding becomes a no-op, so the loop converges.
  const canonicalize = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonicalize)
      : value !== null && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, entry]) => [key, canonicalize(entry)]),
          )
        : value;
  // chrome.storage sorts object keys on write, so compare key-order-independent JSON.
  const expected = JSON.stringify(canonicalize(settings));
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const readSettingsJson = async () => {
    const stored = await worker.evaluate(async () => {
      const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
      const value = await chrome.storage.local.get('settings');
      return (value.settings ?? null) as Record<string, unknown> | null;
    });
    return stored === null ? null : JSON.stringify(canonicalize(stored));
  };

  for (let attempt = 0; attempt < 20; attempt += 1) {
    await worker.evaluate(
      async ({ settings }) => {
        const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
        await chrome.storage.local.set({ siteRules: {}, settings });
        await chrome.storage.local.remove('captionEnableIntent');
        await chrome.storage.local.remove('shortcutAssigned');
      },
      { settings },
    );
    if ((await readSettingsJson()) !== expected) {
      await pause(50);
      continue;
    }
    await pause(150);
    if ((await readSettingsJson()) === expected) return;
    await pause(50);
  }
  throw new Error('extension settings did not stick');
}

/** Hash fragments break `tabs.query({ url })`; match on origin and prefer the active tab. */
export async function tabIdForPage(worker: Worker, page: Page): Promise<number> {
  await page.bringToFront();
  const url = page.url();
  return worker.evaluate(async (url) => {
    const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      throw new Error(`fixture url is not valid: ${url}`);
    }
    const withoutHash = url.split('#')[0];
    const pattern = `${origin}/*`;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const matched = await chrome.tabs.query({ url: pattern });
      const active = await chrome.tabs.query({ active: true, currentWindow: true });
      const exact = matched.find(
        (tab) => tab.id !== undefined && (tab as { url?: string }).url === url,
      );
      const prefix = matched.find(
        (tab) =>
          tab.id !== undefined &&
          ((tab as { url?: string }).url?.split('#')[0] === withoutHash ||
            (tab as { url?: string }).url?.startsWith(`${withoutHash}`)),
      );
      const focusedActive = active.find(
        (tab) => tab.id !== undefined && (tab as { url?: string }).url?.startsWith(origin),
      );
      const tabId = exact?.id ?? prefix?.id ?? focusedActive?.id ?? matched[0]?.id;
      if (tabId !== undefined) return tabId;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('fixture tab was not found');
  }, url);
}

export async function injectContentScript(worker: Worker, page: Page): Promise<void> {
  const tabId = await tabIdForPage(worker, page);
  await worker.evaluate(async (tabId) => {
    const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['/content-scripts/content.js'],
    });
  }, tabId);
}

/** Waits until the content script's page session can answer, the way onCommand does. */
/**
 * Patches ShadowRoot creation in the extension's isolated world before the content script
 * runs. A test that needs to read or click inside the extension's popups calls this first:
 * the product build keeps every root closed, and a page-side query cannot enter one, so the
 * test opens the roots it plans to touch. The patch lives only in this page's test run.
 */
export async function openExtensionShadowRoots(worker: Worker, page: Page): Promise<void> {
  const tabId = await tabIdForPage(worker, page);
  await worker.evaluate(async (tabId) => {
    const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (mode) => {
        const original = Element.prototype.attachShadow;
        Element.prototype.attachShadow = function (init: ShadowRootInit) {
          return original.call(this, { ...init, mode });
        };
      },
      args: ['open'],
    });
  }, tabId);
}

export async function waitForContentSession(worker: Worker, page: Page): Promise<void> {
  const tabId = await tabIdForPage(worker, page);
  await worker.evaluate(async (tabId) => {
    const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['/content-scripts/content.js'],
    });
    const state = await chrome.tabs.sendMessage(tabId, { type: 'page:state' });
    if (!state || typeof state !== 'object') throw new Error('content session did not answer');
  }, tabId);
}

/** The same inject + `page:command` path `commands.onCommand` uses after it has a tab. */
export async function invokeOnCommandPath(
  worker: Worker,
  page: Page,
  command: 'toggle' | 'restore' | 'bilingual' | 'selection' | 'compose' = 'toggle',
): Promise<void> {
  const tabId = await tabIdForPage(worker, page);
  await worker.evaluate(
    async ({ tabId, command }) => {
      const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['/content-scripts/content.js'],
      });
      await chrome.tabs.sendMessage(tabId, { type: 'page:command', command });
    },
    { tabId, command },
  );
}

export async function readCommandBindings(
  worker: Worker,
): Promise<Array<{ name?: string; shortcut?: string }>> {
  return worker.evaluate(async () => {
    const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
    return chrome.commands.getAll();
  });
}

/** Overrides `commands.getAll()` in the service worker so tests can force empty or rebound keys. */
export async function stubCommandBindings(
  worker: Worker,
  bindings: Array<{ name: string; shortcut: string }>,
): Promise<void> {
  await worker.evaluate((bindings) => {
    const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
    const stub = async (): Promise<Array<{ name: string; shortcut: string }>> => bindings;
    try {
      chrome.commands.getAll = stub;
    } catch {
      Object.defineProperty(chrome.commands, 'getAll', {
        configurable: true,
        value: stub,
      });
    }
  }, bindings);
}

const NEVER_ASSIGNED = {
  'translate-page': false,
  'toggle-bilingual': false,
  'translate-selection': false,
  'translate-compose': false,
} as const;

/**
 * Simulates an old install that never received Chrome's suggested keys: empty `getAll()`
 * and `shortcutAssigned` all false. A later `onInstalled` write of `true` is overwritten
 * until the false map sticks.
 */
export async function simulateNeverAssignedShortcuts(worker: Worker): Promise<void> {
  const empty = [
    { name: 'translate-page', shortcut: '' },
    { name: 'toggle-bilingual', shortcut: '' },
    { name: 'translate-selection', shortcut: '' },
    { name: 'translate-compose', shortcut: '' },
  ];
  await stubCommandBindings(worker, empty);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await worker.evaluate(async (assigned) => {
      const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
      await chrome.storage.local.set({ shortcutAssigned: assigned });
    }, NEVER_ASSIGNED);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const stored = await worker.evaluate(async () => {
      const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
      const value = await chrome.storage.local.get('shortcutAssigned');
      return value.shortcutAssigned as Record<string, boolean> | undefined;
    });
    if (stored?.['translate-page'] === false) return;
  }
  throw new Error('never-assigned shortcut map did not stick');
}

export async function commandPage(
  worker: Worker,
  page: Page,
  command: 'toggle' | 'restore' | 'bilingual' | 'compose' | 'pause' | 'resume',
): Promise<void> {
  const tabId = await tabIdForPage(worker, page);
  await worker.evaluate(
    async ({ tabId, command }) => {
      const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['/content-scripts/content.js'],
      });
      await chrome.tabs.sendMessage(tabId, { type: 'page:command', command });
    },
    { tabId, command },
  );
}

/**
 * Dispatch the same event Chrome sends for a keyboard command. Playwright's synthetic key
 * events do not reach browser accelerators, so this exercises the real listener path.
 */
export async function dispatchCommand(
  worker: Worker,
  page: Page,
  command = 'translate-page',
): Promise<void> {
  const tabId = await tabIdForPage(worker, page);
  await worker.evaluate(
    async ({ tabId, command }) => {
      const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
      const tab = await chrome.tabs.get(tabId);
      await chrome.commands.onCommand.dispatch(command, tab);
    },
    { tabId, command },
  );
}

/** Dispatch the browser's context-menu click event for a page command. */
export async function dispatchContextMenu(
  worker: Worker,
  page: Page,
  menuItemId = 'translate-page',
): Promise<void> {
  const tabId = await tabIdForPage(worker, page);
  await worker.evaluate(
    async ({ tabId, menuItemId }) => {
      const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
      const tab = await chrome.tabs.get(tabId);
      await (
        chrome.contextMenus.onClicked as unknown as {
          dispatch(info: { menuItemId: string }, tab: unknown): Promise<void>;
        }
      ).dispatch({ menuItemId }, tab);
    },
    { tabId, menuItemId },
  );
}

export async function waitTranslated(page: Page): Promise<void> {
  await page.waitForFunction(() => document.documentElement.dataset.sakuttoState === 'translated');
}

export async function readSiteDisplay(worker: Worker): Promise<string | undefined> {
  return worker.evaluate(async () => {
    const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
    const stored = await chrome.storage.local.get('siteRules');
    const rules = stored.siteRules as Record<string, { display?: string }> | undefined;
    return rules?.['127.0.0.1']?.display;
  });
}

export async function savePerf(name: string, page: Page): Promise<void> {
  const raw = await page.evaluate(
    () => document.querySelector('sakutto-perf')?.textContent ?? null,
  );
  if (!raw) return;

  const parsed = JSON.parse(raw) as {
    startedAt: number;
    firstTextAt: number | null;
    segments: Array<{ id: string; ms: number }>;
  };
  await mkdir('e2e-results', { recursive: true });
  await writeFile(
    `e2e-results/${name}.json`,
    `${JSON.stringify(
      {
        page: name,
        timeToFirstTextMs:
          parsed.firstTextAt === null ? null : Math.round(parsed.firstTextAt - parsed.startedAt),
        segments: parsed.segments,
      },
      null,
      2,
    )}\n`,
  );
}
