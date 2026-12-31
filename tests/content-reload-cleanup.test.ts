// @vitest-environment happy-dom
import { DEFAULT_MODEL_ID } from '@sakutto/models/catalog';
import { DetachedWindowAPI } from 'happy-dom';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentMain } from '@/content/main';
import { PageOverlay } from '@/dom/overlay';
import { PAGE_SHORTCUT_DEDUP_MS } from '@/dom/session';
import {
  CONTENT_INSTANCE_DOC_ATTR,
  CONTENT_LIVENESS_PORT,
  PAGE_UI_HOST_SELECTORS,
  installContentInvalidationCleanup,
  purgeForeignPageArtifacts,
  releaseContentExtensionInstance,
  resetContentInstanceGlobalsForTests,
} from '@/shared/content-instance';
import type { EngineStatus } from '@/shared/engine-status';
import { currentUiLanguage, t } from '@/shared/i18n';
import { PLAMO_LICENSE_VERSION, PLAMO_NOTICE_VERSION } from '@/shared/settings';
import { TRANSLATION_PORT } from '@/engine/offscreen/protocol';
import { FakePort } from './support/ports';

type RuntimeMessageListener = (
  message: unknown,
  sender: { id?: string | undefined },
  sendResponse: (response?: unknown) => void,
) => boolean | void;

type StorageChangeListener = (
  changes: Record<string, { newValue?: unknown }>,
  areaName: string,
) => void;

let runtimeId: string | undefined = 'ext-v1';
let lastError: { message?: string } | undefined;
let i18nInvalidated = false;
let storageStore: Record<string, unknown> = {};
const runtimeMessageListeners = new Set<RuntimeMessageListener>();
const storageChangeListeners = new Set<StorageChangeListener>();
let livenessPorts: FakePort[] = [];
let translatePorts: FakePort[] = [];
let pendingEngineStatus: Promise<EngineStatus> | undefined;
let onTranslateStart:
  | ((
      port: FakePort,
      request: { requestId: string; segments: { id: string; text: string }[] },
    ) => void)
  | null = null;

function makeRng(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    bool: (probability = 0.5) => next() < probability,
  };
}

vi.mock('wxt/browser', () => ({
  browser: {
    runtime: {
      get id() {
        return runtimeId;
      },
      get lastError() {
        return lastError;
      },
      connect: vi.fn((info?: { name?: string }) => {
        if (!runtimeId) {
          lastError = { message: 'Extension context invalidated.' };
          throw new Error('Extension context invalidated.');
        }
        const name = info?.name ?? '';
        const port = new FakePort({ name, sender: { id: runtimeId } });
        if (name === CONTENT_LIVENESS_PORT) {
          livenessPorts.push(port);
        } else if (name === TRANSLATION_PORT) {
          translatePorts.push(port);
          const origPost = port.postMessage.bind(port);
          port.postMessage = (message: unknown) => {
            origPost(message);
            if (
              typeof message === 'object' &&
              message !== null &&
              (message as { type?: unknown }).type === 'start'
            ) {
              onTranslateStart?.(
                port,
                message as { requestId: string; segments: { id: string; text: string }[] },
              );
            }
          };
        }
        return port.port;
      }),
      sendMessage: vi.fn(async (message: unknown) => {
        if (!runtimeId) {
          lastError = { message: 'Extension context invalidated.' };
          throw new Error('Extension context invalidated.');
        }
        const type = (message as { type?: string } | null)?.type;
        if (type === 'engine:status') {
          if (pendingEngineStatus) return pendingEngineStatus;
          return {
            engineSource: 'in-browser',
            plamoReady: true,
            tier: 'g',
            model: { id: 'plamo-0.8b', state: 'loaded', received: 1, total: 1, progress: 1 },
          };
        }
        if (type === 'commands:shortcuts') {
          return { snapshot: {}, assigned: {}, allSitesAccess: false };
        }
        if (type === 'folder:arm-command') {
          return { status: 'ready' };
        }
        return true;
      }),
      onMessage: {
        addListener: vi.fn((listener: RuntimeMessageListener) => {
          runtimeMessageListeners.add(listener);
        }),
        removeListener: vi.fn((listener: RuntimeMessageListener) => {
          runtimeMessageListeners.delete(listener);
        }),
      },
    },
    storage: {
      local: {
        get: vi.fn(async (keys?: string | string[]) => {
          if (!runtimeId) throw new Error('Extension context invalidated.');
          if (typeof keys === 'string') return { [keys]: storageStore[keys] };
          if (Array.isArray(keys)) {
            const out: Record<string, unknown> = {};
            for (const key of keys) out[key] = storageStore[key];
            return out;
          }
          return { ...storageStore };
        }),
        set: vi.fn(async (values: Record<string, unknown>) => {
          if (!runtimeId) throw new Error('Extension context invalidated.');
          Object.assign(storageStore, values);
        }),
      },
      onChanged: {
        addListener: vi.fn((listener: StorageChangeListener) => {
          storageChangeListeners.add(listener);
        }),
        removeListener: vi.fn((listener: StorageChangeListener) => {
          storageChangeListeners.delete(listener);
        }),
      },
    },
    i18n: {
      getMessage: vi.fn((key: string, substitutions?: string | string[]) => {
        if (i18nInvalidated) throw new Error('Extension context invalidated.');
        const sub = Array.isArray(substitutions) ? substitutions.join('/') : (substitutions ?? '');
        return sub ? `${key}:${sub}` : key;
      }),
      getUILanguage: vi.fn(() => {
        if (i18nInvalidated) throw new Error('Extension context invalidated.');
        return 'ja';
      }),
    },
  },
}));

async function flush(turns = 2): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    for (let m = 0; m < 8; m += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function sendPageCommand(command: 'toggle' | 'restore' | 'bilingual'): Promise<unknown> {
  return new Promise((resolve) => {
    const listeners = [...runtimeMessageListeners];
    if (listeners.length === 0) {
      resolve(null);
      return;
    }
    for (const listener of listeners) {
      listener({ type: 'page:command', command }, { id: runtimeId }, resolve);
    }
  });
}

function sakuttoUiHostCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const selector of PAGE_UI_HOST_SELECTORS) {
    const count = document.querySelectorAll(selector).length;
    if (count > 0) counts[selector] = count;
  }
  return counts;
}

function sakuttoAttributeNames(): string[] {
  const attrs = new Set<string>();
  for (const el of document.querySelectorAll('*')) {
    for (const name of el.getAttributeNames()) {
      if (name.startsWith('data-sakutto')) attrs.add(name);
    }
  }
  return [...attrs].sort();
}

function invalidateExtension(): void {
  runtimeId = undefined;
  i18nInvalidated = true;
  lastError = { message: 'Extension context invalidated.' };
  for (const port of [...livenessPorts, ...translatePorts]) {
    port.disconnect();
  }
}

function restoreExtensionContext(nextId = 'ext-v2'): void {
  runtimeId = nextId;
  i18nInvalidated = false;
  lastError = undefined;
  livenessPorts = [];
  translatePorts = [];
}

function resetDom(paragraphs: string[], lang = 'en'): void {
  document.documentElement.lang = lang;
  document.documentElement.style.paddingTop = '';
  for (const attr of [...document.documentElement.getAttributeNames()]) {
    if (attr.startsWith('data-sakutto')) document.documentElement.removeAttribute(attr);
  }
  document.head.innerHTML = '';
  document.body.innerHTML = `<main>${paragraphs.map((p) => `<p>${p}</p>`).join('')}</main>`;
}

beforeEach(() => {
  restoreExtensionContext('ext-v1');
  storageStore = {
    settings: {
      targetLanguage: 'ja',
      display: 'replace',
      translationReveal: 'stream',
      gmailTranslateBanner: false,
      translateVideoCaptions: false,
    },
    siteRules: {},
    siteTargetMigration: 1,
  };
  runtimeMessageListeners.clear();
  storageChangeListeners.clear();
  onTranslateStart = null;
  delete (globalThis as { __sakuttoContentBridgeReady?: boolean }).__sakuttoContentBridgeReady;
  resetContentInstanceGlobalsForTests();
  window.history.replaceState({}, '', '/article');
});

afterEach(() => {
  invalidateExtension();
  delete (globalThis as { __sakuttoContentBridgeReady?: boolean }).__sakuttoContentBridgeReady;
  resetContentInstanceGlobalsForTests();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  vi.useRealTimers();
});

it('translates X posts on initial engine status alone', async ({ onTestFinished }) => {
  vi.useFakeTimers();
  assert('happyDOM' in window && window.happyDOM instanceof DetachedWindowAPI);
  const { happyDOM } = window;
  const originalUrl = location.href;
  onTestFinished(() => {
    happyDOM.setURL(originalUrl);
    pendingEngineStatus = undefined;
  });
  happyDOM.setURL('https://x.com/home');
  storageStore.settings = {
    schemaVersion: 1,
    targetLanguage: 'ja',
    translateXBody: true,
    translationReveal: 'stream',
    consent: {
      license: 'plamo-community',
      version: PLAMO_LICENSE_VERSION,
      notice: PLAMO_NOTICE_VERSION,
      acceptedAt: '2026-11-06T00:00:00.000Z',
      ageNoticeShown: true,
    },
  };
  resetDom([]);
  const source = 'This English post should be translated automatically.';
  document.body.innerHTML = `<article data-testid="tweet"><div data-testid="tweetText" lang="en">${source}</div></article>`;
  const post = document.querySelector('[data-testid="tweetText"]');
  const status = Promise.withResolvers<EngineStatus>();
  pendingEngineStatus = status.promise;
  onTranslateStart = (port, req) => {
    for (const seg of req.segments) {
      port.emit({
        type: 'chunk',
        requestId: req.requestId,
        chunk: { id: seg.id, final: 'この英語の投稿は自動で翻訳されます。', engine: 'plamo' },
      });
    }
    port.emit({ type: 'done', requestId: req.requestId });
  };

  contentMain();
  await vi.advanceTimersByTimeAsync(0);
  expect(post?.textContent).toBe(source);
  expect(translatePorts).toHaveLength(0);

  status.resolve({
    model: { id: DEFAULT_MODEL_ID, state: 'loaded', received: 1, total: 1, progress: 1 },
    backend: null,
    active: null,
    threads: null,
    parallel: null,
    tier: null,
    chromeSupported: false,
    plamoReady: true,
  });
  await vi.advanceTimersByTimeAsync(0);
  vi.advanceTimersToNextFrame();
  expect(post?.textContent).toBe('この英語の投稿は自動で翻訳されます。');
});

describe('content script teardown and cleanup across extension reloads (F-029)', () => {
  it('tears down all page UI, listeners, and restores original text when extension context invalidates', async () => {
    const paragraphs = [
      'First paragraph written in English for testing reload cleanup.',
      'Second paragraph with enough words to translate into Japanese.',
    ];
    resetDom(paragraphs, 'en');
    const sourceText = [...document.querySelectorAll('p')].map((p) => p.textContent).join('\n');

    onTranslateStart = (port, req) => {
      for (const seg of req.segments) {
        port.emit({
          type: 'chunk',
          requestId: req.requestId,
          chunk: { id: seg.id, final: `訳:${seg.text}`, engine: 'plamo' },
        });
      }
      port.emit({ type: 'done', requestId: req.requestId });
    };

    contentMain();
    await flush();
    await sendPageCommand('toggle');
    await flush(10);

    expect(document.documentElement.dataset.sakuttoState).toBe('translated');
    expect(document.querySelectorAll('sakutto-bar')).toHaveLength(1);
    expect([...document.querySelectorAll('p')].map((p) => p.textContent).join('\n')).toContain(
      '訳:',
    );

    // Simulate extension reload invalidating the old isolated world.
    invalidateExtension();
    await flush();

    // All UI hosts, styles, listeners, and data-sakutto-* attributes must be gone.
    expect(sakuttoUiHostCounts()).toEqual({});
    expect(sakuttoAttributeNames()).toEqual([]);
    expect(document.documentElement.lang).toBe('en');
    expect([...document.querySelectorAll('p')].map((p) => p.textContent).join('\n')).toBe(
      sourceText,
    );
    expect(runtimeMessageListeners.size).toBe(0);
    expect(storageChangeListeners.size).toBe(0);

    // Re-inject a fresh content script (simulating a new isolated world after reload).
    restoreExtensionContext('ext-v2');
    contentMain();
    await flush();
    await sendPageCommand('toggle');
    await flush(10);

    // Exactly one of each UI host (no doubled bars/overlays).
    expect(document.querySelectorAll('sakutto-bar')).toHaveLength(1);
    expect(document.querySelectorAll('sakutto-tip')).toHaveLength(1);
    expect(document.querySelectorAll('sakutto-pop')).toHaveLength(1);
    expect(document.querySelectorAll('sakutto-select')).toHaveLength(1);
    expect(document.querySelectorAll('sakutto-folder-enable')).toHaveLength(1);
    expect(document.querySelectorAll('sakutto-write')).toHaveLength(1);
    expect(document.querySelectorAll('sakutto-compose')).toHaveLength(1);
    expect(document.querySelectorAll('#sakutto-style')).toHaveLength(1);
    expect(document.documentElement.dataset.sakuttoState).toBe('translated');

    // Restoring through the new script returns exact original source text (past PAGE_SHORTCUT_DEDUP_MS).
    await new Promise((resolve) => setTimeout(resolve, PAGE_SHORTCUT_DEDUP_MS + 25));
    await sendPageCommand('toggle');
    await flush();
    expect([...document.querySelectorAll('p')].map((p) => p.textContent).join('\n')).toBe(
      sourceText,
    );
    expect(document.documentElement.dataset.sakuttoState).toBeUndefined();
  });

  it('removes folderEnableHost when PageOverlay is destroyed', () => {
    resetDom(['Hello world.']);
    const overlay = new PageOverlay(document, {
      original: 'Original',
      chromeNote: 'Chrome',
      machine: 'Machine',
      selectionPending: '...',
      selectionFailed: 'Failed',
      selectionTitle: 'Selection',
      selectionIcon: 'Translate',
      selectionResize: 'Resize',
      selectionCopy: 'Copy',
      selectionCopied: 'Copied',
      selectionCopyFailed: 'Copy failed',
      close: 'Close',
      barHide: 'Hide the page translation bar',
      barHidden: 'Page translation bar hidden. You can turn it back on in Settings.',
      bilingualOn: 'Bilingual',
      replaceOn: 'Replace',
      barLabel: 'Bar',
      barProgress: (d, n) => `${d}/${n}`,
      barRate: () => '',
      barDone: 'Done',
      barPartial: (b) => `${b}`,
      barOriginal: 'Original',
      barAlways: 'Always',
      barAlwaysOn: 'Always on',
    });

    expect(document.querySelectorAll('sakutto-folder-enable')).toHaveLength(1);
    overlay.destroy();
    expect(document.querySelectorAll('sakutto-folder-enable')).toHaveLength(0);
    expect(sakuttoUiHostCounts()).toEqual({});
  });

  it('purges stale UI hosts and data-sakutto-* leftovers when a newer content script enters', () => {
    resetDom(['Some leftover paragraph text.'], 'ja');
    document.documentElement.setAttribute('data-sakutto-state', 'translating');
    document.documentElement.setAttribute('data-sakutto-progress', '2/10');
    document.documentElement.setAttribute('data-sakutto-source-lang', 'en');
    document.documentElement.setAttribute(CONTENT_INSTANCE_DOC_ATTR, 'dead-old-token');
    document.documentElement.style.paddingTop = '40px';

    const bar = document.createElement('sakutto-bar');
    bar.hidden = false;
    bar.style.display = 'block';
    const style = document.createElement('style');
    style.id = 'sakutto-style';
    const compose = document.createElement('sakutto-compose');
    const folder = document.createElement('sakutto-folder-enable');
    const imgPopup = document.createElement('div');
    imgPopup.dataset.sakuttoImageTranslation = '';
    document.head.append(style);
    document.documentElement.append(bar, compose, folder, imgPopup);

    const p = document.querySelector('p')!;
    p.setAttribute('data-sakutto-pending', '1');
    p.setAttribute('data-sakutto-id', 's1');
    p.setAttribute('data-sakutto-engine', 'plamo');
    p.setAttribute('lang', 'ja');
    p.setAttribute('data-sakutto-source-lang', 'ko');
    p.setAttribute('data-sakutto-target-lang', 'ja');
    const line = document.createElement('sakutto-line');
    line.textContent = '古い対訳';
    p.append(line);

    purgeForeignPageArtifacts(document, 'fresh-new-token');

    expect(p.lang).toBe('ja');
    expect(p.hasAttribute('data-sakutto-source-lang')).toBe(false);
    expect(p.hasAttribute('data-sakutto-target-lang')).toBe(false);
    expect(sakuttoUiHostCounts()).toEqual({});
    expect(document.querySelectorAll('sakutto-line')).toHaveLength(0);
    expect(document.documentElement.lang).toBe('en');
    expect(document.documentElement.style.paddingTop).toBe('');
    expect(document.documentElement.hasAttribute('data-sakutto-state')).toBe(false);
    expect(document.documentElement.hasAttribute('data-sakutto-progress')).toBe(false);
    expect(document.documentElement.hasAttribute('data-sakutto-source-lang')).toBe(false);
    expect(p.hasAttribute('data-sakutto-pending')).toBe(false);
    expect(p.hasAttribute('data-sakutto-id')).toBe(false);
    expect(p.hasAttribute('data-sakutto-engine')).toBe(false);
  });

  it('tears down when a newer instance claims the page during reconnect backoff, but ignores spoofing while valid', async () => {
    vi.useFakeTimers();
    resetDom(['Hello world.']);
    const cleaned: string[] = [];
    const stop = installContentInvalidationCleanup(() => cleaned.push('torn-down'), {
      initialReconnectMs: 10_000,
      doc: document,
    });

    // Simulate idle SW disconnect (still valid runtimeId) -> enters 10s reconnect backoff.
    livenessPorts[0]?.disconnect();
    expect(cleaned).toEqual([]);

    // Page script spoofing the attribute while extension context is still valid must NOT tear down.
    document.documentElement.setAttribute(CONTENT_INSTANCE_DOC_ATTR, 'spoofed-by-page');
    await Promise.resolve();
    expect(cleaned).toEqual([]);

    // Real reload invalidates runtimeId and new instance claims the attribute -> immediate teardown.
    runtimeId = undefined;
    document.documentElement.setAttribute(CONTENT_INSTANCE_DOC_ATTR, 'new-generation-token');
    await Promise.resolve();
    expect(cleaned).toEqual(['torn-down']);
    stop();
  });

  it('does not erase a newer instance claim when an older instance releases ownership', () => {
    resetDom(['Hello.']);
    document.documentElement.setAttribute(CONTENT_INSTANCE_DOC_ATTR, 'new-token');
    releaseContentExtensionInstance(document, 'old-token');
    expect(document.documentElement.getAttribute(CONTENT_INSTANCE_DOC_ATTR)).toBe('new-token');
    releaseContentExtensionInstance(document, 'new-token');
    expect(document.documentElement.hasAttribute(CONTENT_INSTANCE_DOC_ATTR)).toBe(false);
  });

  it('falls back to bundled messages instead of throwing when i18n context is invalidated', () => {
    i18nInvalidated = true;
    expect(() => t('pageProgress', ['3', '10'])).not.toThrow();
    expect(t('pageProgress', ['3', '10']).length).toBeGreaterThan(0);
    expect(currentUiLanguage()).toBe('en');
  });

  it('property: across randomized reload timings, display modes, and stale leftovers, teardown and re-translation leave zero duplicates and restore source cleanly', async () => {
    for (let seed = 1; seed <= 30; seed += 1) {
      const rng = makeRng(seed);
      restoreExtensionContext(`ext-v1-${String(seed)}`);
      runtimeMessageListeners.clear();
      storageChangeListeners.clear();
      delete (globalThis as { __sakuttoContentBridgeReady?: boolean }).__sakuttoContentBridgeReady;
      resetContentInstanceGlobalsForTests();

      const count = rng.int(1, 8);
      const display = rng.bool() ? 'replace' : 'bilingual';
      const initialLang = rng.bool() ? 'en' : '';
      const reloadPhase = rng.int(0, 2); // 0: before completion (mid), 1: after partial chunks, 2: after done
      const leaveOrphanBeforeNew = rng.bool(0.35);

      storageStore = {
        settings: {
          targetLanguage: 'ja',
          display,
          translationReveal: 'stream',
          gmailTranslateBanner: false,
          translateVideoCaptions: false,
        },
        siteRules: {},
        siteTargetMigration: 1,
      };

      const paragraphs = Array.from(
        { length: count },
        (_, i) =>
          `Seed ${String(seed)} paragraph ${String(i)} contains enough English prose to translate.`,
      );
      resetDom(paragraphs, initialLang);
      const sourceText = [...document.querySelectorAll('p')].map((p) => p.textContent).join('\n');

      let delivered = 0;
      const stopAfter = reloadPhase === 0 ? 0 : rng.int(1, count);
      const pendingReplies: Array<() => void> = [];

      onTranslateStart = (port, req) => {
        for (const seg of req.segments) {
          if (reloadPhase === 2 || delivered < stopAfter) {
            delivered += 1;
            port.emit({
              type: 'chunk',
              requestId: req.requestId,
              chunk: { id: seg.id, final: `日本語訳(${String(seed)}:${seg.id})`, engine: 'plamo' },
            });
          } else {
            pendingReplies.push(() => {
              port.emit({
                type: 'chunk',
                requestId: req.requestId,
                chunk: { id: seg.id, final: `遅延(${seg.id})`, engine: 'plamo' },
              });
            });
          }
        }
        if (reloadPhase === 2 || pendingReplies.length === 0) {
          port.emit({ type: 'done', requestId: req.requestId });
        }
      };

      contentMain();
      await flush(2);
      await sendPageCommand('toggle');
      await flush(2);

      // Invalidate old extension context at the chosen phase.
      invalidateExtension();
      await flush(2);

      try {
        expect(sakuttoUiHostCounts()).toEqual({});
        expect(sakuttoAttributeNames()).toEqual([]);
        expect(document.querySelectorAll('sakutto-line')).toHaveLength(0);
        expect(document.documentElement.lang).toBe(initialLang);
        expect([...document.querySelectorAll('p')].map((p) => p.textContent).join('\n')).toBe(
          sourceText,
        );
        expect(runtimeMessageListeners.size).toBe(0);
        expect(storageChangeListeners.size).toBe(0);

        // Optionally simulate an older build leaving stale hosts before the new script mounts.
        if (leaveOrphanBeforeNew) {
          const orphanBar = document.createElement('sakutto-bar');
          orphanBar.hidden = false;
          orphanBar.style.display = 'block';
          document.documentElement.append(orphanBar);
          document.documentElement.setAttribute('data-sakutto-state', 'translating');
          document.querySelector('p')?.setAttribute('data-sakutto-pending', '1');
        }

        // Mount new content script after reload and translate cleanly to completion.
        restoreExtensionContext(`ext-v2-${String(seed)}`);
        onTranslateStart = (port, req) => {
          for (const seg of req.segments) {
            port.emit({
              type: 'chunk',
              requestId: req.requestId,
              chunk: { id: seg.id, final: `新版訳(${String(seed)}:${seg.id})`, engine: 'plamo' },
            });
          }
          port.emit({ type: 'done', requestId: req.requestId });
        };

        contentMain();
        await flush(2);
        await sendPageCommand('toggle');
        await flush(3);

        for (const [selector, qty] of Object.entries(sakuttoUiHostCounts())) {
          expect(qty, `seed ${String(seed)} duplicated ${selector}`).toBeLessThanOrEqual(1);
        }
        expect(document.documentElement.dataset.sakuttoState).toBe('translated');
        expect(document.querySelectorAll('[data-sakutto-pending]')).toHaveLength(0);

        // Restore must return exact original text with zero stale markers.
        await sendPageCommand('restore');
        await flush(2);
        expect([...document.querySelectorAll('p')].map((p) => p.textContent).join('\n')).toBe(
          sourceText,
        );
        expect(document.querySelectorAll('sakutto-line')).toHaveLength(0);
        expect(document.documentElement.dataset.sakuttoState).toBeUndefined();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `seed ${String(seed)} (display=${display}, phase=${String(reloadPhase)}): ${message}`,
          { cause: error },
        );
      }
    }
  }, 30_000);
});
