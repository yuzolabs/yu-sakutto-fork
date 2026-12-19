// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FrameWindowListener } from '@/dom/frame-windows';
import { PageSession, type PageEngine, type SessionPreferences } from '@/dom/session';

const labels = {
  original: '原文',
  chromeNote: 'Chrome の内蔵翻訳',
  machine: 'PLaMo による機械翻訳です。',
  selectionPending: '翻訳しています…',
  selectionFailed: 'この選択範囲を翻訳できませんでした。',
  selectionTitle: '選択したテキスト',
  selectionIcon: '選択したテキストを翻訳します',
  selectionResize: '翻訳ポップアップの幅を変更します',
  selectionCopy: '訳文をコピー',
  selectionCopied: 'コピーしました',
  selectionCopyFailed: 'コピーできませんでした。訳文を選んでコピーしてください。',
  close: '閉じる',
  barHide: 'ページ翻訳バーを隠す',
  barHidden: 'ページ翻訳バーを隠しました。設定で再表示できます。',
  bilingualOn: 'このサイトの表示を対訳にしました。',
  replaceOn: 'このサイトの表示を置換にしました。',
  barLabel: '翻訳の進み具合',
  barProgress: (done: number, total: number) => `翻訳中 ${String(done)} / ${String(total)}`,
  barRate: (tokens: string, segments: string) => `${tokens} tok/s · ${segments} seg/s`,
  barDone: '翻訳しました。',
  barPartial: (blocks: number) => `翻訳できない箇所が ${String(blocks)} 件残っています。`,
  modelMissing: '翻訳モデルがありません。ダウンロードしてください。',
  barOriginal: '原文に戻す',
  barAlways: 'このサイトを常に翻訳します',
  barAlwaysOn: 'このサイトは常に翻訳します。',
};

const SENTENCES = [
  'A small garden needs at least six hours of direct sunlight on most days.',
  'Start by testing the soil, because the right amount of lime depends on it.',
  'Raised beds warm up earlier in spring and drain better after heavy rain.',
  'Water deeply twice a week rather than a little every single evening.',
  'Rotate the families of plants each year to keep soil diseases away.',
  'A thin layer of straw between the rows keeps the weeds down in summer.',
  'Tomatoes and peppers like warm nights, so wait until the frost has passed.',
  'Lettuce and spinach grow best in the cooler months of the year.',
];

type Flavor = 'chrome' | 'firefox';

/** What script may still read on a window of another origin (HTML's CrossOriginProperties). */
const CROSS_ORIGIN_READABLE = new Set<PropertyKey>([
  'closed',
  'frames',
  'length',
  'location',
  'opener',
  'parent',
  'self',
  'top',
  'window',
  'postMessage',
  'blur',
  'focus',
  'close',
]);

/**
 * A frame as a browser runs it. Script holds one window object per frame (the WindowProxy):
 * it stays the same object across the frame's navigations and forwards to the window of the
 * page now showing. Listeners live on that inner window, so they go away with the document
 * they were added under; only the initial about:blank document hands its window on to a
 * same-origin page. While the frame shows another origin, the proxy throws SecurityError for
 * nearly everything and `contentDocument` is null. A document its frame let go of answers
 * `defaultView` with null in Chrome and with the frame's proxy in Firefox (both checked in
 * Chromium 1255 and Firefox 159).
 *
 * happy-dom gives every srcdoc load a new window object and cannot load about:blank, so the
 * frame's documents are plain documents wired to this model.
 */
class FrameModel {
  readonly element: HTMLIFrameElement;
  readonly proxy: Window;
  /** Frames inside the document this frame shows now. */
  readonly nested: FrameModel[] = [];
  private inner = new EventTarget();
  private doc: Document | null;
  private initial = true;
  private crossOrigin = false;
  private gone = false;
  private loadPending = false;

  constructor(
    readonly flavor: Flavor,
    owner: Document,
  ) {
    this.element = owner.createElement('iframe');
    // happy-dom loads srcdoc into a window of its own that nothing here reads. Without it,
    // happy-dom logs that it cannot load about:blank.
    this.element.setAttribute('srcdoc', '');
    Object.defineProperty(this.element, 'contentDocument', {
      configurable: true,
      get: () => (this.crossOrigin || this.gone ? null : this.doc),
    });
    Object.defineProperty(this.element, 'contentWindow', {
      configurable: true,
      get: () => (this.gone ? null : this.proxy),
    });
    const guard = (key: PropertyKey): void => {
      if (!this.crossOrigin || CROSS_ORIGIN_READABLE.has(key)) return;
      throw new DOMException(
        `Blocked a frame from accessing a cross-origin frame (${String(key)}).`,
        'SecurityError',
      );
    };
    const own: Record<PropertyKey, () => unknown> = {
      addEventListener: () => this.inner.addEventListener.bind(this.inner),
      removeEventListener: () => this.inner.removeEventListener.bind(this.inner),
      dispatchEvent: () => this.inner.dispatchEvent.bind(this.inner),
      document: () => this.doc,
      frameElement: () => (this.gone ? null : this.element),
      closed: () => this.gone,
      innerHeight: () => 150,
      innerWidth: () => 300,
    };
    this.proxy = new Proxy(Object.create(null) as object, {
      get: (_target, key) => {
        guard(key);
        if (Object.hasOwn(own, key)) return own[key]?.();
        const value: unknown = Reflect.get(window, key);
        return typeof value === 'function' ? (value as () => unknown).bind(window) : value;
      },
      has: (_target, key) => Object.hasOwn(own, key) || key in window,
    }) as Window;
    this.doc = this.makeDocument();
  }

  get state(): 'blank' | 'same' | 'cross' | 'gone' {
    if (this.gone) return 'gone';
    if (this.crossOrigin) return 'cross';
    return this.initial ? 'blank' : 'same';
  }

  /** The document script can read in this frame now, if any. */
  get readable(): Document | null {
    return this.state === 'cross' || this.state === 'gone' ? null : this.doc;
  }

  navigate(to: 'same' | 'cross'): void {
    if (this.gone) return;
    this.discardNested();
    const reuse = to === 'same' && this.initial && !this.crossOrigin;
    if (!reuse) this.inner = new EventTarget();
    this.initial = false;
    this.crossOrigin = to === 'cross';
    this.doc = to === 'same' ? this.makeDocument() : null;
    this.loadPending = true;
  }

  /** The parent sees `load` on the frame element once the new page has loaded. */
  fireLoad(): void {
    if (!this.loadPending || this.gone) return;
    this.loadPending = false;
    this.element.dispatchEvent(new Event('load'));
  }

  remove(): void {
    this.discard();
    this.element.remove();
  }

  /** The frame's browsing context ends: removed, or its parent document went away. */
  private discard(): void {
    this.discardNested();
    this.gone = true;
    this.loadPending = false;
  }

  private discardNested(): void {
    for (const child of this.nested) child.discard();
    this.nested.length = 0;
  }

  private makeDocument(): Document {
    const doc = document.implementation.createHTMLDocument('');
    Object.defineProperty(doc, 'defaultView', {
      configurable: true,
      get: () => {
        if (this.doc === doc && !this.gone && !this.crossOrigin) return this.proxy;
        return this.flavor === 'firefox' && !this.gone ? this.proxy : null;
      },
    });
    return doc;
  }
}

function preferences(overrides: Partial<SessionPreferences> = {}): SessionPreferences {
  return {
    targetLanguage: 'ja',
    targetExplicit: true,
    form: 'polite',
    display: 'replace',
    auto: 'ask',
    host: 'example.com',
    context: false,
    tier: 'c8',
    pace: 'quality',
    ...overrides,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Translates every segment to `訳:<source>`, after `delay(index)` ms when that is above 0. */
function engine(delay: (index: number) => number = () => 0): PageEngine {
  let count = 0;
  return {
    async *translate(segments, options) {
      for (const segment of segments) {
        const wait = delay(count);
        count += 1;
        if (wait > 0) await sleep(wait);
        if (options.signal.aborted) return;
        yield { id: segment.id, final: `訳:${segment.text}`, engine: 'plamo' as const };
      }
    },
  };
}

const sessions: PageSession[] = [];

function start(
  translate: PageEngine,
  overrides: Partial<SessionPreferences> = {},
  extra: Partial<ConstructorParameters<typeof PageSession>[1]> = {},
): PageSession {
  const session = new PageSession(document, {
    engine: translate,
    labels,
    preferences: preferences(overrides),
    scheduleFrame: (callback) => callback(),
    debounceMs: 20,
    ...extra,
  });
  sessions.push(session);
  return session;
}

/** Every error that escapes to the page: thrown in a callback or a rejected promise nobody awaited. */
function catchEscapes(): { errors: unknown[]; stop: () => void } {
  const errors: unknown[] = [];
  const onError = (event: ErrorEvent): void => {
    errors.push(event.error ?? event.message);
  };
  const onProcess = (reason: unknown): void => {
    errors.push(reason);
  };
  window.addEventListener('error', onError);
  process.on('unhandledRejection', onProcess);
  process.on('uncaughtException', onProcess);
  return {
    errors,
    stop: () => {
      window.removeEventListener('error', onError);
      process.off('unhandledRejection', onProcess);
      process.off('uncaughtException', onProcess);
    },
  };
}

/** Waits out the scan debounce, then for the page to go idle; 'stuck' when it does not. */
async function settle(session: PageSession, budgetMs = 1500): Promise<'idle' | 'stuck'> {
  await sleep(40);
  return Promise.race([
    session.whenIdle().then(() => 'idle' as const),
    sleep(budgetMs).then(() => 'stuck' as const),
  ]);
}

function addParagraph(doc: Document, text: string): HTMLParagraphElement {
  const paragraph = doc.createElement('p');
  paragraph.textContent = text;
  doc.body.append(paragraph);
  return paragraph;
}

function shadowHost(text: string): { host: HTMLDivElement; shadow: ShadowRoot } {
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'open' });
  const paragraph = shadow.ownerDocument.createElement('p');
  paragraph.textContent = text;
  shadow.append(paragraph);
  document.body.append(host);
  return { host, shadow };
}

const escapes: { stop: () => void }[] = [];

afterEach(() => {
  const open = sessions.splice(0);
  for (const escape of escapes.splice(0)) escape.stop();
  document.body.innerHTML = '';
  document.documentElement.lang = '';
  for (const session of open) session.dispose();
});

describe('frames that navigate while the page is translated', () => {
  it.each<Flavor>(['chrome', 'firefox'])(
    'keeps translating after an about:blank frame moves to another origin (%s)',
    async (flavor) => {
      // react.dev, arstechnica, theverge, elpais, reddit and vuejs.org have an ad or embed
      // slot that is about:blank while the page is translated and is pointed at another
      // origin later. Holding on to its window stopped every scan after that one.
      const escape = catchEscapes();
      escapes.push(escape);
      const main = addParagraph(document, SENTENCES[0] ?? '');
      const frame = new FrameModel(flavor, document);
      document.body.append(frame.element);
      const inside = addParagraph(frame.element.contentDocument ?? document, SENTENCES[1] ?? '');
      const session = start(engine());

      await session.translate();
      expect(await settle(session)).toBe('idle');
      expect(main.textContent).toBe(`訳:${SENTENCES[0] ?? ''}`);
      expect(inside.textContent).toBe(`訳:${SENTENCES[1] ?? ''}`);

      frame.navigate('cross');
      frame.fireLoad();
      const late = addParagraph(document, SENTENCES[2] ?? '');

      expect(await settle(session)).toBe('idle');
      expect(late.textContent).toBe(`訳:${SENTENCES[2] ?? ''}`);
      expect(session.state().pending).toBe(0);

      session.restore();
      expect(main.textContent).toBe(SENTENCES[0]);
      expect(late.textContent).toBe(SENTENCES[2]);
      session.dispose();
      expect(escape.errors).toEqual([]);
    },
  );

  it('drops the blocks of a frame document that went away from the progress', async () => {
    const escape = catchEscapes();
    escapes.push(escape);
    addParagraph(document, SENTENCES[0] ?? '');
    const frame = new FrameModel('firefox', document);
    document.body.append(frame.element);
    addParagraph(frame.element.contentDocument ?? document, SENTENCES[1] ?? '');
    addParagraph(frame.element.contentDocument ?? document, SENTENCES[2] ?? '');
    // The frame's blocks are still waiting for the engine when the frame navigates.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = start({
      async *translate(segments, options) {
        await gate;
        for (const segment of segments) {
          if (options.signal.aborted) return;
          yield { id: segment.id, final: `訳:${segment.text}`, engine: 'plamo' as const };
        }
      },
    });

    await session.translate();
    expect(session.state().total).toBe(3);
    frame.navigate('cross');
    frame.fireLoad();
    release();

    expect(await settle(session)).toBe('idle');
    expect(session.state()).toMatchObject({ total: 1, done: 1, pending: 0 });
    expect(escape.errors).toEqual([]);
  });

  it('hears the page shortcut in a frame that navigated within its origin', async () => {
    document.body.innerHTML = '<p>Outside the frame</p>';
    const frame = new FrameModel('chrome', document);
    document.body.append(frame.element);
    // Away from the initial about:blank first: that window would carry its listeners over.
    frame.navigate('same');
    frame.fireLoad();
    const commands: string[] = [];
    start(
      engine(),
      {},
      {
        pageKey: (event) => event.altKey && event.code === 'KeyA',
        onPageCommand: (command) => commands.push(command),
      },
    );
    const press = (): void => {
      frame.proxy.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', altKey: true, cancelable: true }),
      );
    };

    press();
    expect(commands).toEqual(['toggle']);

    frame.navigate('same');
    frame.fireLoad();
    await sleep(0);
    press();
    expect(commands).toEqual(['toggle', 'toggle']);
  });
});

describe('FrameWindowListener', () => {
  it('lets go of a frame document without touching a window that moved to another origin', () => {
    const frame = new FrameModel('firefox', document);
    document.body.append(frame.element);
    const blank = frame.element.contentDocument;
    if (!blank) throw new Error('missing frame document');
    const heard: string[] = [];
    const keys = new FrameWindowListener('keydown', (event) => {
      heard.push((event as KeyboardEvent).key);
    });

    keys.sync([document, blank]);
    frame.proxy.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' }));
    expect(heard).toEqual(['x']);

    frame.navigate('cross');
    expect(() => {
      keys.sync([document]);
    }).not.toThrow();
    expect(() => {
      keys.clear();
    }).not.toThrow();
  });

  it('keeps the listener an about:blank window hands on to its same-origin page', () => {
    const frame = new FrameModel('chrome', document);
    document.body.append(frame.element);
    const blank = frame.element.contentDocument;
    if (!blank) throw new Error('missing frame document');
    let heard = 0;
    const keys = new FrameWindowListener('keydown', () => {
      heard += 1;
    });
    keys.sync([document, blank]);

    frame.navigate('same');
    const next = frame.element.contentDocument;
    if (!next) throw new Error('missing frame document');
    keys.sync([document, next]);
    frame.proxy.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' }));
    expect(heard).toBe(1);

    keys.clear();
    frame.proxy.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' }));
    expect(heard).toBe(1);
  });
});

describe('observer root refresh', () => {
  it("queries the main document with '*' twice per refresh, not once per helper", () => {
    // Before the shared snapshot a refresh walked the main document with '*' in
    // collectDocuments (bindObservers), collectShadowRoots (mutation roots),
    // collectShadowRoots again (pointer roots), collectDocuments plus the recursive
    // gather walk (watchFrames) and collectDocuments again (bindVisibility): six walks.
    // Now one collectDocuments and one collectShadowRoots walk reach the document.
    const frame = new FrameModel('chrome', document);
    document.body.append(frame.element);
    shadowHost(SENTENCES[1] ?? '');
    addParagraph(document, SENTENCES[0] ?? '');

    const original = document.querySelectorAll.bind(document);
    let starCalls = 0;
    Object.defineProperty(document, 'querySelectorAll', {
      configurable: true,
      writable: true,
      value: (selector: string) => {
        if (selector === '*') starCalls += 1;
        return original(selector);
      },
    });
    try {
      const session = start(engine());
      starCalls = 0;
      // A frame load is the synchronous observer refresh: bindObservers + bindVisibility.
      frame.element.dispatchEvent(new Event('load'));
      expect(starCalls).toBe(2);
      session.dispose();
    } finally {
      delete (document as { querySelectorAll?: unknown }).querySelectorAll;
    }
  });

  it('releases detached pointer roots and frames, and rebinds them on reattachment', async () => {
    const main = addParagraph(document, SENTENCES[0] ?? '');
    const { host, shadow } = shadowHost(SENTENCES[1] ?? '');
    const frame = new FrameModel('chrome', document);
    document.body.append(frame.element);
    const blankDoc = frame.element.contentDocument;
    if (!blankDoc) throw new Error('missing frame document');
    const inside = addParagraph(blankDoc, SENTENCES[2] ?? '');

    const session = start(engine());
    await session.translate();
    expect(await settle(session)).toBe('idle');
    expect(main.textContent).toBe(`訳:${SENTENCES[0] ?? ''}`);
    expect(inside.textContent).toBe(`訳:${SENTENCES[2] ?? ''}`);

    // Navigation to another origin: the old document's pointer root is released and
    // the cross-origin document is skipped without breaking the main page.
    const frameDocUnbind = vi.spyOn(blankDoc, 'removeEventListener');
    expect(() => {
      frame.navigate('cross');
      frame.fireLoad();
    }).not.toThrow();
    expect(frameDocUnbind).toHaveBeenCalledWith('pointerover', expect.anything());
    const afterCross = addParagraph(document, SENTENCES[3] ?? '');
    expect(await settle(session)).toBe('idle');
    expect(afterCross.textContent).toBe(`訳:${SENTENCES[3] ?? ''}`);

    // Detach the shadow host and the frame, then change the page so a refresh runs:
    // the shadow root drops its pointer listeners, and the frame swaps its ordinary
    // load listener for the weak detached watcher instead of being held for the page life.
    const shadowUnbind = vi.spyOn(shadow, 'removeEventListener');
    const frameUnbind = vi.spyOn(frame.element, 'removeEventListener');
    host.remove();
    frame.element.remove();
    const afterDetach = addParagraph(document, SENTENCES[4] ?? '');
    expect(await settle(session)).toBe('idle');
    expect(afterDetach.textContent).toBe(`訳:${SENTENCES[4] ?? ''}`);
    expect(shadowUnbind).toHaveBeenCalledWith('pointerover', expect.anything());
    expect(frameUnbind).toHaveBeenCalledWith('load', expect.anything());

    // Reattach both: the next refresh rebinds pointer and load listeners, and the
    // frame's new same-origin document is translated like the first one was.
    const shadowBind = vi.spyOn(shadow, 'addEventListener');
    const frameBind = vi.spyOn(frame.element, 'addEventListener');
    document.body.append(host, frame.element);
    expect(await settle(session)).toBe('idle');
    expect(shadowBind).toHaveBeenCalledWith('pointerover', expect.anything());
    expect(frameBind).toHaveBeenCalledWith('load', expect.anything());

    frame.navigate('same');
    const returned = addParagraph(frame.readable ?? document, SENTENCES[5] ?? '');
    frame.fireLoad();
    expect(await settle(session)).toBe('idle');
    expect(returned.textContent).toBe(`訳:${SENTENCES[5] ?? ''}`);
    expect(session.state().pending).toBe(0);

    // The rebound load listener is live: navigating again refreshes without error.
    frame.navigate('same');
    frame.fireLoad();
    expect(await settle(session)).toBe('idle');
    expect(session.state().pending).toBe(0);
  });

  it('translates a document a reinserted frame loads during the next scan, without a load event', async () => {
    const main = addParagraph(document, SENTENCES[0] ?? '');
    const frame = new FrameModel('chrome', document);
    document.body.append(frame.element);
    const blankDoc = frame.element.contentDocument;
    if (!blankDoc) throw new Error('missing frame document');
    const inside = addParagraph(blankDoc, SENTENCES[1] ?? '');

    const session = start(engine());
    await session.translate();
    expect(await settle(session)).toBe('idle');
    expect(main.textContent).toBe(`訳:${SENTENCES[0] ?? ''}`);
    expect(inside.textContent).toBe(`訳:${SENTENCES[1] ?? ''}`);

    // Detach the frame and let a refresh swap its ordinary load listener for the
    // weak detached watcher.
    const frameUnbind = vi.spyOn(frame.element, 'removeEventListener');
    frame.element.remove();
    const detached = addParagraph(document, SENTENCES[2] ?? '');
    expect(await settle(session)).toBe('idle');
    expect(detached.textContent).toBe(`訳:${SENTENCES[2] ?? ''}`);
    expect(frameUnbind).toHaveBeenCalledWith('load', expect.anything());

    // Reinsert the frame. The weak watcher stays on the element throughout, but
    // the ordinary load listener is only rebound at the end of the scan the
    // reinsertion schedules. The getter below puts a navigation exactly there,
    // with no load event fired, so no listener hears about it: the scan's opening
    // snapshot still captures the old document, the frame then navigates (its
    // paragraph is written), and the refreshed snapshot at the end of the scan
    // sees the new one, which must schedule the scan that translates it.
    const descriptor = Object.getOwnPropertyDescriptor(frame.element, 'contentDocument');
    if (!descriptor?.get) throw new Error('missing frame document getter');
    const captured = descriptor.get;
    let armed = true;
    Object.defineProperty(frame.element, 'contentDocument', {
      configurable: true,
      get: () => {
        const current = captured.call(frame.element) as Document | null;
        if (!armed) return current;
        armed = false;
        frame.navigate('same');
        const next = frame.readable;
        if (next) addParagraph(next, SENTENCES[3] ?? '');
        return current;
      },
    });
    document.body.append(frame.element);

    await vi.waitFor(() => {
      expect(frame.readable?.querySelector('p')?.textContent).toBe(`訳:${SENTENCES[3] ?? ''}`);
    });
    expect(await settle(session)).toBe('idle');
    expect(session.state().pending).toBe(0);
  });

  it('does not refresh on a detached load, rebinds once when a connected load arrives, and does not rebind after dispose', async () => {
    const frame = new FrameModel('chrome', document);
    document.body.append(frame.element);
    addParagraph(document, SENTENCES[0] ?? '');
    const session = start(engine());
    await session.translate();
    expect(await settle(session)).toBe('idle');

    // Two '*' queries on the main document per refresh, as counted above.
    const original = document.querySelectorAll.bind(document);
    let starCalls = 0;
    Object.defineProperty(document, 'querySelectorAll', {
      configurable: true,
      writable: true,
      value: (selector: string) => {
        if (selector === '*') starCalls += 1;
        return original(selector);
      },
    });
    const frameBind = vi.spyOn(frame.element, 'addEventListener');
    try {
      // A refresh after detaching swaps the ordinary load listener for the weak watcher.
      frame.element.remove();
      addParagraph(document, SENTENCES[1] ?? '');
      expect(await settle(session)).toBe('idle');
      expect(frameBind).toHaveBeenCalledWith('load', expect.anything());

      // A load while still detached refreshes nothing and leaves the watcher armed.
      starCalls = 0;
      frameBind.mockClear();
      frame.navigate('same');
      frame.fireLoad();
      expect(starCalls).toBe(0);
      expect(frameBind).not.toHaveBeenCalledWith('load', expect.anything());

      // Reconnect and load in the same turn, before the reinsertion mutation can
      // refresh for us: the watcher refreshes once and swaps in the ordinary listener.
      frame.navigate('same');
      document.body.append(frame.element);
      starCalls = 0;
      frameBind.mockClear();
      frame.fireLoad();
      expect(starCalls).toBe(2);
      expect(frameBind).toHaveBeenCalledWith('load', expect.anything());

      // The next load refreshes exactly once: the watcher is gone, one ordinary listener.
      frame.navigate('same');
      starCalls = 0;
      frame.fireLoad();
      expect(starCalls).toBe(2);

      // With the weak watcher back in place, dispose: a later connected load must
      // not rebind (the watcher only removes itself).
      frameBind.mockClear();
      frame.element.remove();
      addParagraph(document, SENTENCES[2] ?? '');
      expect(await settle(session)).toBe('idle');
      expect(frameBind).toHaveBeenCalledWith('load', expect.anything());
      session.dispose();
      starCalls = 0;
      frameBind.mockClear();
      document.body.append(frame.element);
      frame.navigate('same');
      frame.fireLoad();
      expect(starCalls).toBe(0);
      expect(frameBind).not.toHaveBeenCalledWith('load', expect.anything());
    } finally {
      delete (document as { querySelectorAll?: unknown }).querySelectorAll;
    }
  });
});

/** mulberry32, as in the bukkonda property-test helper: the same sequence on every platform. */
function random(seed: number): {
  int: (min: number, max: number) => number;
  bool: (probability?: number) => boolean;
  pick: <T>(items: readonly T[]) => T;
} {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  return {
    int,
    bool: (probability = 0.5) => next() < probability,
    pick: <T>(items: readonly T[]): T => {
      const item = items[int(0, items.length - 1)];
      if (item === undefined) throw new Error('pick() needs at least one item.');
      return item;
    },
  };
}

const OPERATIONS = [
  'translate',
  'restore',
  'navigate-same',
  'navigate-cross',
  'remove-frame',
  'add-frame',
  'add-paragraph',
  'fire-loads',
  'wait',
] as const;

/**
 * One random history: frames that start about:blank and move between their origin, another
 * origin and nowhere, nested frames that go with their parent, paragraphs that arrive at any
 * time, and translate / restore at any point between them. Whatever the order, no error may
 * escape, the translation must reach every readable document, and restoring must bring each
 * of their paragraphs back.
 */
async function runHistory(seed: number): Promise<void> {
  const rng = random(seed);
  const flavor = rng.pick<Flavor>(['chrome', 'firefox']);
  const escape = catchEscapes();
  escapes.push(escape);
  const sources = new Map<HTMLParagraphElement, string>();
  const frames: FrameModel[] = [];
  let written = 0;
  const write = (doc: Document): void => {
    written += 1;
    const text = `${rng.pick(SENTENCES)} Note ${String(written)}.`;
    sources.set(addParagraph(doc, text), text);
  };
  const readableDocuments = (): Document[] => {
    const shown: Document[] = [document];
    for (let grew = true; grew;) {
      grew = false;
      for (const frame of frames) {
        const doc = frame.readable;
        if (!doc || shown.includes(doc)) continue;
        if (!frame.element.isConnected || !shown.includes(frame.element.ownerDocument)) continue;
        shown.push(doc);
        grew = true;
      }
    }
    return shown;
  };
  const addFrame = (owner: Document, parent: FrameModel | null): void => {
    const frame = new FrameModel(flavor, owner);
    owner.body.append(frame.element);
    frames.push(frame);
    parent?.nested.push(frame);
    const blank = frame.readable;
    // An ad slot or editor often writes into its about:blank document before anything else.
    if (blank) for (let count = rng.int(0, 2); count > 0; count -= 1) write(blank);
  };
  const liveFrames = (): FrameModel[] => frames.filter((frame) => frame.state !== 'gone');

  for (let count = rng.int(1, 3); count > 0; count -= 1) write(document);
  for (let count = rng.int(1, 2); count > 0; count -= 1) addFrame(document, null);

  const delays = random(seed * 7919);
  const session = start(
    engine(() => (delays.bool(0.6) ? delays.int(0, 6) : 0)),
    {
      tier: rng.pick(['c8', 'g', 'c4'] as const),
    },
  );
  const translate = (): void => {
    session.translate().catch((error: unknown) => escape.errors.push(error));
  };
  if (rng.bool(0.7)) translate();

  for (let step = rng.int(6, 18); step > 0; step -= 1) {
    const operation = rng.pick(OPERATIONS);
    const frame = liveFrames().length > 0 ? rng.pick(liveFrames()) : null;
    switch (operation) {
      case 'translate':
        if (!session.state().active) translate();
        break;
      case 'restore':
        session.restore();
        break;
      case 'navigate-same':
      case 'navigate-cross':
        if (!frame) break;
        frame.navigate(operation === 'navigate-same' ? 'same' : 'cross');
        if (frame.readable && rng.bool()) write(frame.readable);
        if (rng.bool()) frame.fireLoad();
        break;
      case 'remove-frame':
        frame?.remove();
        break;
      case 'add-frame': {
        const host = frame?.readable && rng.bool() ? frame : null;
        addFrame(host?.readable ?? document, host);
        break;
      }
      case 'add-paragraph':
        write(rng.pick(readableDocuments()));
        break;
      case 'fire-loads':
        for (const each of frames) each.fireLoad();
        break;
      case 'wait':
        await sleep(rng.int(0, 25));
        break;
    }
    await sleep(rng.int(0, 4));
  }

  for (const frame of frames) frame.fireLoad();
  if (!session.state().active) translate();
  expect(await settle(session, 3000)).toBe('idle');

  const shown = readableDocuments();
  const visible = [...sources].filter(
    ([paragraph]) => paragraph.isConnected && shown.includes(paragraph.ownerDocument),
  );
  for (const [paragraph, source] of visible) expect(paragraph.textContent).toBe(`訳:${source}`);
  const state = session.state();
  expect(state.pending).toBe(0);
  expect(state.done).toBe(state.total);

  session.restore();
  for (const [paragraph, source] of visible) expect(paragraph.textContent).toBe(source);
  for (const doc of shown) expect(doc.querySelector('[data-sakutto-id]')).toBeNull();
  session.dispose();
  expect(escape.errors).toEqual([]);
}

describe('frames that move between origins in any order', () => {
  it('lets no error out, translates every readable document and restores it', async () => {
    for (let seed = 1; seed <= 30; seed += 1) {
      try {
        await runHistory(seed);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`seed ${String(seed)}: ${message}`, { cause: error });
      } finally {
        const open = sessions.splice(0);
        for (const escape of escapes.splice(0)) escape.stop();
        document.body.innerHTML = '';
        document.documentElement.lang = '';
        for (const session of open) {
          try {
            session.dispose();
          } catch {
            // A failing seed is reported above; the next one starts from a clean page.
          }
        }
      }
    }
  }, 120_000);
});
