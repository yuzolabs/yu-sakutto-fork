// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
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
    tier: 'c1',
    pace: 'quality',
    ...overrides,
  };
}

function pageShow(persisted: boolean): void {
  const event = new Event('pageshow');
  Object.defineProperty(event, 'persisted', { value: persisted });
  window.dispatchEvent(event);
}

function pageHide(): void {
  window.dispatchEvent(new Event('pagehide'));
}

const sessions: PageSession[] = [];

function start(engine: PageEngine, overrides: Partial<SessionPreferences> = {}): PageSession {
  const session = new PageSession(document, {
    engine,
    labels,
    preferences: preferences(overrides),
    scheduleFrame: (cb) => cb(performance.now()),
    debounceMs: 5,
  });
  sessions.push(session);
  return session;
}

afterEach(() => {
  while (sessions.length > 0) sessions.pop()?.dispose();
  document.body.innerHTML = '';
  document.documentElement.lang = 'en';
  document.documentElement.removeAttribute('data-sakutto-source-lang');
  delete document.documentElement.dataset.sakuttoState;
  delete document.documentElement.dataset.sakuttoProgress;
});

function makeControllableEngine() {
  const seen: { text: string; tgt: string }[] = [];
  const gates: Array<() => void> = [];
  let autoRelease = false;
  let streamPartial = false;

  const engine: PageEngine = {
    async *translate(segments, options) {
      for (const segment of segments) {
        if (options.signal.aborted) return;
        seen.push({ text: segment.text, tgt: options.tgt });
        if (streamPartial) {
          yield { id: segment.id, textDelta: `${options.tgt}:途中…`, engine: 'plamo' as const };
        }
        if (!autoRelease) {
          await new Promise<void>((resolve) => {
            if (options.signal.aborted) {
              resolve();
              return;
            }
            const onAbort = () => resolve();
            options.signal.addEventListener('abort', onAbort, { once: true });
            gates.push(() => {
              options.signal.removeEventListener('abort', onAbort);
              resolve();
            });
          });
        }
        if (options.signal.aborted) return;
        yield {
          id: segment.id,
          final: `${options.tgt}:${segment.text}`,
          engine: 'plamo' as const,
        };
      }
    },
  };

  return {
    engine,
    seen,
    releaseOne: () => gates.shift()?.(),
    releaseAll: () => {
      autoRelease = true;
      while (gates.length > 0) gates.shift()?.();
    },
    setStreamPartial: (value: boolean) => {
      streamPartial = value;
    },
    waitingCount: () => gates.length,
  };
}

async function flushTicks(count = 8): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

describe('BFCache resume after navigation (F-030)', () => {
  it('resumes aborted running and queued blocks after persisted pageshow without re-translating done ones', async () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = [
      '<p id="p0">First paragraph about coastal railways.</p>',
      '<p id="p1">Second paragraph about mountain tunnels.</p>',
      '<p id="p2">Third paragraph about river bridges.</p>',
      '<p id="p3">Fourth paragraph about harbour cranes.</p>',
      '<p id="p4">Fifth paragraph about station clocks.</p>',
    ].join('');

    const ctrl = makeControllableEngine();
    const session = start(ctrl.engine, { tier: 'c1' });
    void session.translate();
    await flushTicks();

    // Finish the first block, let the second block start running, leave the rest queued.
    ctrl.releaseOne();
    await flushTicks();
    expect(document.getElementById('p0')?.textContent).toBe(
      'ja:First paragraph about coastal railways.',
    );
    expect(ctrl.waitingCount()).toBeGreaterThan(0);

    // Leave the page mid-translation.
    pageHide();
    await flushTicks();
    expect(session.state().pending).toBe(0);

    // Return via bfcache: unfinished blocks must be re-queued and translated to completion.
    ctrl.releaseAll();
    pageShow(true);
    await flushTicks();
    await session.whenIdle();

    const ps = [...document.querySelectorAll('p')].map((el) => el.textContent);
    expect(ps).toEqual([
      'ja:First paragraph about coastal railways.',
      'ja:Second paragraph about mountain tunnels.',
      'ja:Third paragraph about river bridges.',
      'ja:Fourth paragraph about harbour cranes.',
      'ja:Fifth paragraph about station clocks.',
    ]);
    expect(document.documentElement.dataset.sakuttoState).toBe('translated');
    expect(document.documentElement.dataset.sakuttoProgress).toBe('5/5');
    expect(session.state().pending).toBe(0);
    // p0 was already finished before pagehide and must not be translated a second time.
    expect(ctrl.seen.filter((entry) => entry.text.startsWith('First'))).toHaveLength(1);
  });

  it('cleans up half-streamed fragments and finishes cleanly after persisted pageshow', async () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML =
      '<p id="p0">Alpha paragraph in English.</p><p id="p1">Beta paragraph in English.</p>';

    const ctrl = makeControllableEngine();
    ctrl.setStreamPartial(true);
    const session = start(ctrl.engine, { tier: 'c1', reveal: 'stream' });
    void session.translate();
    await flushTicks();
    expect(document.getElementById('p0')?.textContent).toContain('途中');

    pageHide();
    await flushTicks();

    ctrl.setStreamPartial(false);
    ctrl.releaseAll();
    pageShow(true);
    await flushTicks();
    await session.whenIdle();

    expect(document.getElementById('p0')?.textContent).toBe('ja:Alpha paragraph in English.');
    expect(document.getElementById('p1')?.textContent).toBe('ja:Beta paragraph in English.');
    expect(document.documentElement.dataset.sakuttoState).toBe('translated');
  });

  it('does not resume on a non-persisted pageshow', async () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = '<p id="p0">Alpha paragraph.</p><p id="p1">Beta paragraph.</p>';

    const ctrl = makeControllableEngine();
    const session = start(ctrl.engine, { tier: 'c1' });
    void session.translate();
    await flushTicks();

    pageHide();
    await flushTicks();

    ctrl.releaseAll();
    pageShow(false);
    await flushTicks();
    await session.whenIdle();

    expect(document.getElementById('p0')?.textContent).toBe('Alpha paragraph.');
    expect(document.getElementById('p1')?.textContent).toBe('Beta paragraph.');
  });

  it('handles rapid leave-return-leave-return without burning retries', async () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = [
      '<p id="p0">One long enough paragraph.</p>',
      '<p id="p1">Two long enough paragraph.</p>',
      '<p id="p2">Three long enough paragraph.</p>',
    ].join('');

    const ctrl = makeControllableEngine();
    const session = start(ctrl.engine, { tier: 'c1' });
    void session.translate();
    await flushTicks();

    for (let hop = 0; hop < 4; hop += 1) {
      pageHide();
      await flushTicks(2);
      pageShow(true);
      await flushTicks(2);
    }

    ctrl.releaseAll();
    await flushTicks();
    await session.whenIdle();

    expect(document.documentElement.dataset.sakuttoState).toBe('translated');
    expect(session.state().skipped).toBe(0);
    for (const p of document.querySelectorAll('p')) {
      expect(p.textContent?.startsWith('ja:')).toBe(true);
    }
  });

  it('preserves bilingual mode across mid-translation BFCache return and allows selection translation', async () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML =
      '<p id="p0">First bilingual sentence here.</p><p id="p1">Second bilingual sentence here.</p>';

    const ctrl = makeControllableEngine();
    const session = start(ctrl.engine, { tier: 'c1', display: 'bilingual' });
    void session.translate();
    await flushTicks();
    ctrl.releaseOne();
    await flushTicks();

    pageHide();
    await flushTicks();

    ctrl.releaseAll();
    pageShow(true);
    await flushTicks();
    await session.whenIdle();

    expect(document.querySelectorAll('sakutto-line')).toHaveLength(2);
    expect(document.documentElement.dataset.sakuttoState).toBe('translated');

    // Selection translation must work directly on the returned page without restoring first.
    session.translateSelection('Selected phrase after return', new DOMRect(10, 10, 80, 20), true);
    await flushTicks();
    await session.whenIdle();

    const pop = document.querySelector('sakutto-pop');
    expect(pop).not.toBeNull();
    expect(uiShadow(pop!)?.textContent).toContain('ja:Selected phrase after return');
  });

  it('honors targetLanguage and display changes applied while away in BFCache', async () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML =
      '<p id="p0">First sentence before leaving.</p><p id="p1">Second sentence before leaving.</p>';

    const ctrl = makeControllableEngine();
    const session = start(ctrl.engine, { tier: 'c1', targetLanguage: 'ja', display: 'replace' });
    void session.translate();
    await flushTicks();
    ctrl.releaseOne();
    await flushTicks();

    pageHide();
    await flushTicks();

    // Settings change while away (or re-applied on pageshow).
    session.setPreferences(preferences({ tier: 'c1', targetLanguage: 'fr', display: 'bilingual' }));
    ctrl.releaseAll();
    pageShow(true);
    await flushTicks();
    await session.whenIdle();

    expect(document.documentElement.dataset.sakuttoState).toBe('translated');
    expect(document.documentElement.lang).toBe('fr');
    const lines = [...document.querySelectorAll('sakutto-line')].map((el) => el.textContent);
    expect(lines).toEqual([
      'fr:First sentence before leaving.',
      'fr:Second sentence before leaving.',
    ]);
  });

  it('converges to complete translation and clean restore across randomized leave/return schedules', async () => {
    let state = 0x20261202;
    const next = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    for (let trial = 0; trial < 30; trial += 1) {
      document.documentElement.lang = 'en';
      document.documentElement.removeAttribute('data-sakutto-source-lang');
      const count = 2 + Math.floor(next() * 7);
      const sources = Array.from(
        { length: count },
        (_, i) => `Trial ${trial} paragraph number ${i} with enough words.`,
      );
      document.body.innerHTML = sources.map((s, i) => `<p id="p${i}">${s}</p>`).join('');

      const display = next() < 0.35 ? ('bilingual' as const) : ('replace' as const);
      const tier = next() < 0.5 ? ('c1' as const) : ('c8' as const);
      const ctrl = makeControllableEngine();
      ctrl.setStreamPartial(next() < 0.4);
      const session = start(ctrl.engine, { display, tier, targetLanguage: 'ja' });

      void session.translate();
      await flushTicks(2);

      const hops = 1 + Math.floor(next() * 3);
      let expectedTarget = 'ja';
      for (let hop = 0; hop < hops; hop += 1) {
        const releases = Math.floor(next() * 3);
        for (let r = 0; r < releases; r += 1) {
          ctrl.releaseOne();
          await flushTicks(1);
        }
        pageHide();
        await flushTicks(1);
        if (hop === hops - 1 && next() < 0.25) {
          expectedTarget = 'de';
          session.setPreferences(preferences({ display, tier, targetLanguage: 'de' }));
        }
        pageShow(true);
        await flushTicks(1);
      }

      ctrl.setStreamPartial(false);
      ctrl.releaseAll();
      await flushTicks(3);
      await session.whenIdle();

      const view = session.state();
      expect(view.pending, `trial ${trial} pending`).toBe(0);
      expect(view.skipped, `trial ${trial} skipped`).toBe(0);
      expect(view.done, `trial ${trial} done`).toBe(count);
      expect(view.total, `trial ${trial} total`).toBe(count);
      expect(document.documentElement.dataset.sakuttoState, `trial ${trial}`).toBe('translated');

      if (display === 'bilingual') {
        const lines = [...document.querySelectorAll('sakutto-line')].map((el) => el.textContent);
        expect(lines, `trial ${trial} bilingual`).toEqual(
          sources.map((s) => `${expectedTarget}:${s}`),
        );
      } else {
        const texts = [...document.querySelectorAll('p')].map((el) => el.textContent);
        expect(texts, `trial ${trial} replace`).toEqual(
          sources.map((s) => `${expectedTarget}:${s}`),
        );
      }

      session.restore();
      const restored = [...document.querySelectorAll('p')].map((el) => el.textContent);
      expect(restored, `trial ${trial} restore`).toEqual(sources);
      session.dispose();
    }
  });
});
