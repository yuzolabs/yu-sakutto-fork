// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { uiShadow } from '@/dom/overlay';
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

const sessions: PageSession[] = [];
const observers: MutationObserver[] = [];

function start(engine: PageEngine, overrides: Partial<SessionPreferences> = {}): PageSession {
  const session = new PageSession(document, {
    engine,
    labels,
    preferences: preferences(overrides),
    scheduleFrame: (cb) => cb(performance.now()),
    debounceMs: 20,
  });
  sessions.push(session);
  return session;
}

function immediateEngine() {
  const seen: string[] = [];
  const engine: PageEngine = {
    async *translate(segments) {
      for (const segment of segments) {
        seen.push(segment.text);
        yield { id: segment.id, final: `訳:${segment.text}`, engine: 'plamo' as const };
      }
    },
  };
  return { engine, seen };
}

function barText(): string {
  const bar = document.querySelector('sakutto-bar');
  return (bar ? uiShadow(bar)?.textContent : '') ?? '';
}

async function flushMicrotasks(count = 6): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

afterEach(() => {
  vi.useRealTimers();
  while (observers.length > 0) observers.pop()?.disconnect();
  while (sessions.length > 0) sessions.pop()?.dispose();
  document.body.innerHTML = '';
  document.documentElement.lang = 'en';
  document.documentElement.removeAttribute('data-sakutto-source-lang');
  delete document.documentElement.dataset.sakuttoState;
  delete document.documentElement.dataset.sakuttoProgress;
});

describe('churning widgets and immediate-revert pages (F-033)', () => {
  it('mutes a clock that rewrites itself every second without starving new chat messages', async () => {
    vi.useFakeTimers();
    document.documentElement.lang = 'en';
    document.body.innerHTML =
      '<main><p id="static">Static article paragraph here.</p><p id="clock">Server time 00:00:00</p><div id="log"></div></main>';
    const clock = document.getElementById('clock')!;
    const log = document.getElementById('log')!;

    const { engine, seen } = immediateEngine();
    const session = start(engine);
    await session.translate();
    await vi.advanceTimersByTimeAsync(100);
    await session.whenIdle();

    expect(seen).toHaveLength(2);
    expect(document.documentElement.dataset.sakuttoState).toBe('translated');

    const clockRequestsBefore = seen.filter((s) => s.startsWith('Server time')).length;
    expect(clockRequestsBefore).toBe(1);

    // Tick the clock every 1 s for 20 s; also append a new chat message every 5 s.
    let chatCount = 0;
    for (let sec = 1; sec <= 20; sec += 1) {
      await vi.advanceTimersByTimeAsync(1000);
      clock.textContent = `Server time 00:00:${String(sec).padStart(2, '0')}`;
      if (sec % 5 === 0) {
        chatCount += 1;
        const p = document.createElement('p');
        p.id = `chat-${chatCount}`;
        p.textContent = `New chat message number ${chatCount} from a participant.`;
        log.append(p);
      }
      await vi.advanceTimersByTimeAsync(50);
    }
    await session.whenIdle();

    // Clock must have been muted after 2 re-translations (at the 3rd change) and stay quiet.
    const clockRequestsAfter = seen.filter((s) => s.startsWith('Server time')).length;
    expect(clockRequestsAfter).toBeLessThanOrEqual(3);

    // Every appended chat message must still be translated.
    for (let i = 1; i <= chatCount; i += 1) {
      expect(document.getElementById(`chat-${i}`)?.textContent).toBe(
        `訳:New chat message number ${i} from a participant.`,
      );
    }
    expect(document.documentElement.dataset.sakuttoState).toBe('translated');
    expect(barText()).toContain('翻訳しました。');
  });

  it('re-admits a previously churning block once it stops changing and settles', async () => {
    vi.useFakeTimers();
    document.documentElement.lang = 'en';
    document.body.innerHTML = '<main><p id="status">Loading 0 percent now.</p></main>';
    const status = document.getElementById('status')!;

    const { engine, seen } = immediateEngine();
    const session = start(engine);
    await session.translate();
    await vi.advanceTimersByTimeAsync(100);
    await session.whenIdle();

    // Rapid loading updates mute the block on the 3rd change.
    for (const pct of [25, 50, 75, 100]) {
      await vi.advanceTimersByTimeAsync(500);
      status.textContent =
        pct < 100 ? `Loading ${pct} percent now.` : 'Final report summary after loading completed.';
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(status.textContent).toBe('Final report summary after loading completed.');

    // After 10 seconds of quiet, the settled text is translated.
    await vi.advanceTimersByTimeAsync(10_500);
    await session.whenIdle();
    expect(status.textContent).toBe('訳:Final report summary after loading completed.');
    expect(seen.at(-1)).toBe('Final report summary after loading completed.');
  });

  it('keeps periodic same-source re-renders translated from cache with zero extra requests', async () => {
    vi.useFakeTimers();
    document.documentElement.lang = 'en';
    const original = 'The city council approved a new plan for bicycle lanes.';
    document.body.innerHTML = `<main><p id="p0">${original}</p></main>`;
    const p0 = document.getElementById('p0')!;

    const { engine, seen } = immediateEngine();
    const session = start(engine);
    await session.translate();
    await vi.advanceTimersByTimeAsync(100);
    await session.whenIdle();
    expect(seen).toHaveLength(1);
    expect(p0.textContent).toBe(`訳:${original}`);

    // Re-render every 2 s with the exact same source text (rerender.html).
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(2000);
      p0.textContent = original;
      await vi.advanceTimersByTimeAsync(50);
    }
    await session.whenIdle();

    expect(seen).toHaveLength(1);
    expect(p0.textContent).toBe(`訳:${original}`);
    expect(document.documentElement.dataset.sakuttoState).toBe('translated');
  });

  it('reports partial instead of translated when a page MutationObserver immediately reverts text', async () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = [
      '<main>',
      '<h1>Title</h1>',
      '<p id="p0">First English paragraph controlled by page observer.</p>',
      '<p id="p1">Second English paragraph controlled by page observer.</p>',
      '<p id="p2">Third English paragraph controlled by page observer.</p>',
      '</main>',
    ].join('');

    const own = new Map(
      [...document.querySelectorAll('main p')].map((p) => [p, p.textContent ?? '']),
    );
    const pageObserver = new MutationObserver(() => {
      for (const [p, text] of own) {
        if (p.textContent !== text) p.textContent = text;
      }
    });
    pageObserver.observe(document.querySelector('main')!, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    observers.push(pageObserver);

    const { engine, seen } = immediateEngine();
    const session = start(engine);
    await session.translate();
    await session.whenIdle();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await session.whenIdle();

    // No infinite retry loop: each block was only requested once.
    expect(seen).toHaveLength(4);
    // The three reverted paragraphs stay English and are reported as skipped/partial.
    expect(document.getElementById('p0')?.textContent).toBe(
      'First English paragraph controlled by page observer.',
    );
    expect(document.documentElement.dataset.sakuttoState).toBe('partial');
    expect(session.state().skipped).toBe(3);
    expect(barText()).toContain('翻訳できない箇所が 3 件残っています。');
    expect(barText()).not.toContain('翻訳しました。');
  });

  it('also reports partial when a page reverts bilingual lines or reverts right after paint', async () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML =
      '<main><p id="p0">First English paragraph in bilingual mode.</p></main>';
    const p0 = document.getElementById('p0')!;
    const orig = p0.textContent!;

    const { engine, seen } = immediateEngine();
    const session = start(engine, { display: 'bilingual' });
    // Register page observer AFTER session's observer to test the delayed/post-apply path too.
    const lateObserver = new MutationObserver(() => {
      if (p0.textContent !== orig || p0.querySelector('sakutto-line')) {
        p0.textContent = orig;
      }
    });
    lateObserver.observe(p0, { subtree: true, childList: true, characterData: true });
    observers.push(lateObserver);

    await session.translate();
    await session.whenIdle();
    await flushMicrotasks();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await session.whenIdle();

    expect(seen).toHaveLength(1);
    expect(p0.textContent).toBe(orig);
    expect(document.documentElement.dataset.sakuttoState).toBe('partial');
    expect(session.state().skipped).toBe(1);
  });

  it('bounds requests for churning blocks while translating appended streams across randomized schedules', async () => {
    vi.useFakeTimers();
    let state = 0x33e1f00d;
    const next = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    for (let trial = 0; trial < 25; trial += 1) {
      document.documentElement.lang = 'en';
      document.documentElement.removeAttribute('data-sakutto-source-lang');
      document.body.innerHTML =
        '<main><p id="widget">Counter value 0 right now.</p><div id="feed"></div></main>';
      const widget = document.getElementById('widget')!;
      const feed = document.getElementById('feed')!;

      const { engine, seen } = immediateEngine();
      const session = start(engine);
      await session.translate();
      await vi.advanceTimersByTimeAsync(100);
      await session.whenIdle();

      const kind = trial % 3; // 0: rapid changing churn, 1: append-only chat, 2: same-source rerender
      const steps = 6 + Math.floor(next() * 10);
      const intervalMs =
        kind === 0
          ? 300 + Math.floor(next() * 2000) // 0.3s..2.3s: always within churn window
          : kind === 1
            ? 500 + Math.floor(next() * 2000)
            : 800 + Math.floor(next() * 2500); // > 500ms: legitimate periodic re-render

      for (let step = 1; step <= steps; step += 1) {
        await vi.advanceTimersByTimeAsync(intervalMs);
        if (kind === 0) {
          widget.textContent = `Counter value ${step} right now.`;
        } else if (kind === 1) {
          const item = document.createElement('p');
          item.textContent = `Feed entry ${trial}-${step} arrived from server.`;
          feed.append(item);
        } else {
          widget.textContent = 'Counter value 0 right now.';
        }
        await vi.advanceTimersByTimeAsync(40);
      }
      await session.whenIdle();

      if (kind === 0) {
        // Initial + at most 2 re-translations before muting.
        expect(seen.length, `trial ${trial} churn requests`).toBeLessThanOrEqual(3);
        expect(document.documentElement.dataset.sakuttoState, `trial ${trial}`).toBe('translated');
      } else if (kind === 1) {
        // Initial widget + every appended feed entry translated.
        expect(seen.length, `trial ${trial} feed requests`).toBe(1 + steps);
        const feedTexts = [...feed.querySelectorAll('p')].map((p) => p.textContent);
        expect(
          feedTexts.every((t) => t?.startsWith('訳:Feed entry')),
          `trial ${trial}`,
        ).toBe(true);
      } else {
        // Same-source re-render repaints from cache: 0 extra requests.
        expect(seen.length, `trial ${trial} rerender requests`).toBe(1);
        expect(widget.textContent, `trial ${trial}`).toBe('訳:Counter value 0 right now.');
      }

      session.dispose();
    }
  });
});
