// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { PageSession, type PageEngine, type SessionPreferences } from '@/dom/session';

const labels = {
  original: 'Original',
  chromeNote: 'Chrome built-in',
  machine: 'PLaMo translation.',
  selectionPending: 'Translating...',
  selectionFailed: 'Failed.',
  selectionTitle: 'Selected',
  selectionIcon: 'Translate selection',
  selectionResize: 'Resize',
  selectionCopy: 'Copy',
  selectionCopied: 'Copied',
  selectionCopyFailed: 'Copy failed',
  close: 'Close',
  barHide: 'Hide the page translation bar',
  barHidden: 'Page translation bar hidden. You can turn it back on in Settings.',
  bilingualOn: 'Bilingual',
  replaceOn: 'Replace',
  barLabel: 'Progress',
  barProgress: (done: number, total: number) => `${String(done)} / ${String(total)}`,
  barRate: (tokens: string, segments: string) => `${tokens} tok/s · ${segments} seg/s`,
  barDone: 'Done.',
  barPartial: (blocks: number) => `${String(blocks)} left.`,
  modelMissing: 'Missing model.',
  barOriginal: 'Restore',
  barAlways: 'Always',
  barAlwaysOn: 'Always on.',
};

function makePrefs(overrides: Partial<SessionPreferences> = {}): SessionPreferences {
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

function setRect(el: Element, top: number, height = 40): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => new DOMRect(0, top, 600, height),
  });
}

describe('viewport-first packing and scroll preemption', () => {
  const originalIO = window.IntersectionObserver;

  afterEach(() => {
    window.IntersectionObserver = originalIO;
    document.body.innerHTML = '';
  });

  it('does not pack near or far blocks into a visible batch', async () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = `
      <main>
        <p id="v1">First visible paragraph.</p>
        <p id="v2">Second visible paragraph.</p>
        <p id="n1">Near offscreen paragraph.</p>
        <p id="f1">Far offscreen paragraph.</p>
      </main>
    `;
    setRect(document.getElementById('v1')!, 20);
    setRect(document.getElementById('v2')!, 80);
    setRect(document.getElementById('n1')!, 1200);
    setRect(document.getElementById('f1')!, 4000);

    const batches: string[][] = [];
    const engine: PageEngine = {
      async *translate(segments) {
        batches.push(segments.map((s) => s.text));
        for (const seg of segments) {
          yield { id: seg.id, final: `訳:${seg.text}`, engine: 'plamo' };
        }
      },
    };

    const session = new PageSession(document, {
      engine,
      labels,
      preferences: makePrefs({ tier: null }),
      scheduleFrame: (cb) => cb(),
      debounceMs: 20,
    });
    await session.translate();
    await session.whenIdle();

    const visibleBatches = batches.filter((b) => b.some((t) => t.includes('visible paragraph')));
    expect(visibleBatches.length).toBeGreaterThan(0);
    for (const batch of visibleBatches) {
      expect(batch.some((t) => t.includes('offscreen'))).toBe(false);
    }
    session.dispose();
  });

  it('does not pack a visible chrome block behind a far prose block in the same batch', async () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = `
      <nav>
        <a id="vnav" href="/docs">Documentation guide</a>
      </nav>
      <main>
        <p id="f1">Far offscreen prose paragraph that sits well below the fold.</p>
      </main>
    `;
    setRect(document.getElementById('vnav')!, 20);
    setRect(document.getElementById('f1')!, 4000);

    const batches: string[][] = [];
    const engine: PageEngine = {
      async *translate(segments) {
        batches.push(segments.map((s) => s.text));
        for (const seg of segments) {
          yield { id: seg.id, final: `訳:${seg.text}`, engine: 'plamo' };
        }
      },
    };

    const session = new PageSession(document, {
      engine,
      labels,
      preferences: makePrefs({ tier: null }),
      scheduleFrame: (cb) => cb(),
      debounceMs: 20,
    });
    await session.translate();
    await session.whenIdle();

    const navBatches = batches.filter((b) => b.some((t) => t.includes('Documentation guide')));
    expect(navBatches.length).toBe(1);
    for (const batch of navBatches) {
      expect(batch.some((t) => t.includes('Far offscreen prose'))).toBe(false);
    }
    session.dispose();
  });

  it('preempts a streaming far-only batch on CPU when scrolling brings a new block into view', async () => {
    let ioCallback: ((entries: IntersectionObserverEntry[]) => void) | undefined;
    class FakeIO {
      constructor(cb: (entries: IntersectionObserverEntry[]) => void) {
        ioCallback = cb;
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    window.IntersectionObserver = FakeIO as unknown as typeof IntersectionObserver;

    document.documentElement.lang = 'en';
    const pad =
      ' The harbour office logs every crossing and publishes the monthly schedule in detail.'.repeat(
        3,
      );
    document.body.innerHTML = `
      <main>
        <p id="f1">First far paragraph that takes a long time on CPU to translate.${pad}</p>
        <p id="f2">Second far paragraph waiting in the CPU queue.${pad}</p>
        <p id="f3">Third far paragraph that the reader jumps straight to.${pad}</p>
      </main>
    `;
    const f1 = document.getElementById('f1')!;
    const f2 = document.getElementById('f2')!;
    const f3 = document.getElementById('f3')!;
    setRect(f1, 4000);
    setRect(f2, 5000);
    setRect(f3, 9000);

    let f1Aborted = false;
    let f1Started!: () => void;
    const waitF1Start = new Promise<void>((resolve) => {
      f1Started = resolve;
    });
    const order: string[] = [];

    const engine: PageEngine = {
      async *translate(segments, options) {
        const text = segments[0]?.text ?? '';
        order.push(text.slice(0, 10));
        if (text.startsWith('First far') && !f1Aborted) {
          yield { id: segments[0]!.id, textDelta: '途中', engine: 'plamo' };
          f1Started();
          await new Promise<void>((resolve) => {
            options.signal.addEventListener(
              'abort',
              () => {
                f1Aborted = true;
                resolve();
              },
              { once: true },
            );
          });
          return;
        }
        if (text.startsWith('Second far') && !f1Aborted) {
          await new Promise<void>((resolve) => {
            options.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return;
        }
        for (const seg of segments) {
          yield { id: seg.id, final: `訳:${seg.text}`, engine: 'plamo' };
        }
      },
    };

    const session = new PageSession(document, {
      engine,
      labels,
      preferences: makePrefs({ tier: null }),
      scheduleFrame: (cb) => cb(),
      debounceMs: 20,
    });
    await session.translate();
    await waitF1Start;

    setRect(f3, 100);
    const fire = ioCallback;
    fire?.([
      {
        target: f3,
        isIntersecting: true,
        boundingClientRect: new DOMRect(0, 100, 600, 40),
        rootBounds: new DOMRect(0, 0, 1280, 800),
      } as unknown as IntersectionObserverEntry,
    ]);

    await session.whenIdle();
    expect(f1Aborted).toBe(true);
    const idxF3 = order.findIndex((s) => s.startsWith('Third far'));
    const idxF1Retry = order.lastIndexOf('First far ');
    expect(idxF3).toBeGreaterThan(-1);
    expect(idxF3).toBeLessThan(idxF1Retry);
    expect(f3.textContent).toContain('訳:Third far');
    expect(f1.textContent).toContain('訳:First far');
    session.dispose();
  });

  it('defers far blocks on c1 until scrolled near or switched to a faster tier', async () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = `
      <main>
        <p id="v1">Visible paragraph for single-core CPU.</p>
        <p id="f1">Far paragraph well below the viewport.</p>
      </main>
    `;
    const v1 = document.getElementById('v1')!;
    const f1 = document.getElementById('f1')!;
    setRect(v1, 40);
    setRect(f1, 6000);

    const translated: string[] = [];
    const engine: PageEngine = {
      async *translate(segments) {
        for (const seg of segments) {
          translated.push(seg.text);
          yield { id: seg.id, final: `訳:${seg.text}`, engine: 'plamo' };
        }
      },
    };

    const session = new PageSession(document, {
      engine,
      labels,
      preferences: makePrefs({ tier: 'c1' }),
      scheduleFrame: (cb) => cb(),
      debounceMs: 20,
    });
    await session.translate();
    await session.whenIdle();

    expect(translated).toEqual(['Visible paragraph for single-core CPU.']);
    expect(v1.textContent).toContain('訳:Visible paragraph');
    expect(f1.textContent).toBe('Far paragraph well below the viewport.');

    session.setPreferences(makePrefs({ tier: 'c4' }));
    await session.whenIdle();

    expect(translated).toContain('Far paragraph well below the viewport.');
    expect(f1.textContent).toContain('訳:Far paragraph');
    session.dispose();
  });
});
