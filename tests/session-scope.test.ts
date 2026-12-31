// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { uiShadow } from '@/dom/overlay';
import {
  MAX_REBUILT_REPAINTS,
  PageSession,
  type PageEngine,
  type SessionPreferences,
  type SessionScope,
} from '@/dom/session';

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
  selectionCopyFailed: 'コピーできませんでした。',
  close: '閉じる',
  bilingualOn: '対訳',
  replaceOn: '置換',
  barLabel: '翻訳の進み具合',
  barProgress: (done: number, total: number) => `翻訳中 ${String(done)} / ${String(total)}`,
  barRate: (tokens: string, segments: string) => `${tokens} tok/s · ${segments} seg/s`,
  barDone: '翻訳しました。',
  barPartial: (blocks: number) => `残り ${String(blocks)} 件`,
  barOriginal: '原文に戻す',
  barAlways: 'このサイトを常に翻訳します',
  barHide: 'Hide',
  barHidden: 'Hidden',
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

const translated: string[] = [];

/** The text the engine saw, without the placeholder tags that keep inline elements in place. */
function sentText(): string[] {
  return translated.map((text) => text.replace(/<\/?i\d+>/gu, ''));
}

const engine: PageEngine = {
  async *translate(segments) {
    for (const segment of segments) {
      translated.push(segment.text);
      yield { id: segment.id, final: `訳:${segment.text}`, engine: 'plamo' as const };
    }
  },
};

/** Elements marked `data-scope` are the only text the scoped session may translate. */
const scope: SessionScope = {
  name: 'test-scope',
  roots: (container) => container.querySelectorAll('[data-scope]'),
  touches: (node) => {
    const element = node instanceof Element ? node : node.parentElement;
    if (!element) return false;
    return (
      element.closest('[data-scope]') !== null || element.querySelector('[data-scope]') !== null
    );
  },
};

const sessions: PageSession[] = [];

function start(
  withScope: SessionScope | null = scope,
  pageEngine: PageEngine = engine,
): PageSession {
  const session = new PageSession(document, {
    engine: pageEngine,
    labels,
    preferences: preferences(),
    scheduleFrame: (callback) => callback(),
    debounceMs: 10,
    scope: withScope,
  });
  sessions.push(session);
  return session;
}

async function settle(session: PageSession): Promise<void> {
  // MutationObserver callbacks and the debounced rescan both run after a macrotask.
  for (let round = 0; round < 3; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    await session.whenIdle();
  }
}

afterEach(() => {
  for (const session of sessions) session.dispose();
  sessions.length = 0;
  translated.length = 0;
  document.body.innerHTML = '';
  document.documentElement.lang = '';
  document.documentElement.removeAttribute('data-sakutto-source-lang');
});

describe('scoped page session', () => {
  it('translates only text inside the scope roots', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML = `
      <nav><a href="/home">Home</a><span>Trending now in your area</span></nav>
      <article>
        <div class="name">Display Name Here</div>
        <div data-scope lang="en">This post is written in English.</div>
        <button>Reply to this post</button>
      </article>`;
    const session = start();
    await session.translate();
    await settle(session);

    expect(translated).toEqual(['This post is written in English.']);
    expect(document.querySelector('[data-scope]')?.textContent).toBe(
      '訳:This post is written in English.',
    );
    expect(document.querySelector('nav')?.textContent).toBe('HomeTrending now in your area');
    expect(document.querySelector('.name')?.textContent).toBe('Display Name Here');
    expect(document.querySelector('button')?.textContent).toBe('Reply to this post');
  });

  it('reads the language from the scope, not from the interface <html lang>', async () => {
    // The interface is Japanese; an untagged English note inside the scope is still foreign.
    document.documentElement.lang = 'ja';
    document.body.innerHTML = `
      <div data-scope>Readers added this note.</div>
      <div data-scope>これは日本語の本文です。</div>
      <div data-scope lang="ja">Grok が日本語に訳した本文</div>`;
    const session = start();
    await session.translate();
    await settle(session);

    expect(translated).toEqual(['Readers added this note.']);
  });

  it('leaves <html lang> alone and reports its scope instead of a page language', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML = '<div data-scope>これは日本語です。</div>';
    const session = start();
    await session.translate();
    await settle(session);

    expect(document.documentElement.lang).toBe('ja');
    expect(document.documentElement.hasAttribute('data-sakutto-source-lang')).toBe(false);
    const view = session.state();
    expect(view.scope).toBe('test-scope');
    expect(view.pageLanguage).toBeNull();
    expect(view.sameLanguage).toBe(false);
    expect(view.total).toBe(0);

    session.restore();
    expect(document.documentElement.lang).toBe('ja');
  });

  it('picks up scope roots added later and ignores text added elsewhere', async () => {
    document.body.innerHTML = '<main id="feed"></main><aside id="side"></aside>';
    const session = start();
    await session.translate();
    await settle(session);

    const side = document.createElement('p');
    side.textContent = 'Who to follow this week';
    document.querySelector('#side')?.append(side);
    const post = document.createElement('div');
    post.setAttribute('data-scope', '');
    post.setAttribute('lang', 'en');
    post.textContent = 'A new post appeared in the feed.';
    document.querySelector('#feed')?.append(post);
    await settle(session);

    expect(translated).toEqual(['A new post appeared in the feed.']);
    expect(side.textContent).toBe('Who to follow this week');
  });

  it('translates a root once the page swaps its translation for the original', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML = '<div data-scope lang="ja"><span>Grok の訳文です。</span></div>';
    const session = start();
    await session.translate();
    await settle(session);
    expect(translated).toEqual([]);

    // The site's own "show original" rewrites the same element in place.
    const root = document.querySelector('[data-scope]') as HTMLElement;
    root.setAttribute('lang', 'zh');
    (root.querySelector('span') as HTMLElement).textContent = '这是原文。';
    await settle(session);

    expect(sentText()).toEqual(['这是原文。']);
    expect(root.textContent).toBe('訳:这是原文。');
  });

  it('finds a root changed while its own paint was landing once asked to rescan', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML = `
      <div data-scope lang="en"><span>Translated right away.</span></div>
      <div data-scope lang="ja" id="late"><span>サイトの訳文です。</span></div>`;
    const session = start();
    await session.translate();
    // Changed in the same turn as the first paint, so the observer batch is dropped.
    const late = document.querySelector('#late') as HTMLElement;
    late.setAttribute('lang', 'en');
    (late.querySelector('span') as HTMLElement).textContent = 'The page swapped this in.';
    session.rescan();
    await settle(session);

    expect(sentText().sort()).toEqual(['The page swapped this in.', 'Translated right away.']);
  });

  it('ignores a rescan request while it is not translating', async () => {
    document.body.innerHTML = '<div data-scope lang="en">Idle text.</div>';
    const session = start();
    session.rescan();
    await settle(session);
    expect(translated).toEqual([]);
  });

  it('drops a translated root when the page puts its own translation back', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML = '<div data-scope lang="en"><span>Original English text.</span></div>';
    const session = start();
    await session.translate();
    await settle(session);
    const root = document.querySelector('[data-scope]') as HTMLElement;
    expect(root.textContent).toBe('訳:Original English text.');

    root.setAttribute('lang', 'ja');
    root.innerHTML = '<span>サイトが表示した訳文です。</span>';
    await settle(session);

    expect(root.textContent).toBe('サイトが表示した訳文です。');
    expect(sentText()).toEqual(['Original English text.']);
    expect(session.state().total).toBe(0);
  });

  it('restores the original lang after repainting a rebuilt block inside mutation handling', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML = '<div data-scope lang="en"><span>Original English text.</span></div>';
    const session = start();
    await session.translate();
    await settle(session);
    const root = document.querySelector('[data-scope]') as HTMLElement;
    expect(root.lang).toBe('ja');

    // A framework replaces the child node with the same English source, triggering a repaint
    // inside onMutations without touching `lang`.
    root.innerHTML = '<span>Original English text.</span>';
    await settle(session);
    expect(root.textContent).toBe('訳:Original English text.');
    expect(root.lang).toBe('ja');

    session.restore();
    expect(root.lang).toBe('en');
  });

  it('puts a scoped translation back before switching to the whole page', async () => {
    document.body.innerHTML = `
      <p>Sidebar copy outside the scope.</p>
      <div data-scope lang="en">Scoped text inside.</div>`;
    const session = start();
    await session.translate();
    await settle(session);
    expect(document.querySelector('p')?.textContent).toBe('Sidebar copy outside the scope.');

    session.setScope(null);
    expect(session.state().active).toBe(false);
    expect(document.querySelector('[data-scope]')?.textContent).toBe('Scoped text inside.');
    expect(session.state().scope).toBe('page');

    await session.translate();
    await settle(session);
    expect(document.querySelector('p')?.textContent).toBe('訳:Sidebar copy outside the scope.');
  });
});

function statusPill(): HTMLElement | null {
  return document.querySelector('sakutto-status');
}

function topBar(): HTMLElement | null {
  return document.querySelector('sakutto-bar');
}

function barText(): string {
  return (
    uiShadow(document.querySelector('sakutto-bar'))?.querySelector('.bar > span')?.textContent ?? ''
  );
}

describe('compact progress pill surface', () => {
  it('hides the top bar, skips paddingTop, and stays hidden for runs under 500ms', async () => {
    vi.useFakeTimers();
    try {
      document.documentElement.lang = 'ja';
      document.body.innerHTML = '<p data-scope lang="en">This post is written in English.</p>';
      const session = new PageSession(document, {
        engine,
        labels,
        preferences: preferences(),
        scheduleFrame: (callback) => callback(),
        debounceMs: 10,
        scope,
        progressSurface: 'pill',
      });
      sessions.push(session);

      await session.translate();
      await vi.advanceTimersByTimeAsync(50);
      await session.whenIdle();

      expect(topBar()?.hidden).toBe(true);
      expect(document.documentElement.style.paddingTop).toBe('');
      expect(statusPill()?.hidden).toBe(true);
      expect(statusPill()?.textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows progress with rate after 500ms, settles with rate only for 1800ms, then hides', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'],
    });
    try {
      document.documentElement.lang = 'ja';
      document.body.innerHTML = `
        <p data-scope lang="en">First English post in the timeline.</p>
        <p data-scope lang="en">Second English post in the timeline.</p>`;
      const wait = (ms: number, signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      const startedAt = performance.now();
      let calls = 0;
      const slowEngine: PageEngine = {
        async *translate(segments, options) {
          for (const segment of segments) {
            const targetOffsetMs = calls === 0 ? 450 : 700;
            calls += 1;
            const remaining = targetOffsetMs - (performance.now() - startedAt);
            if (remaining > 0) await wait(remaining, options.signal);
            if (options.signal.aborted) return;
            yield {
              id: segment.id,
              final: `訳:${segment.text}`,
              engine: 'plamo' as const,
            };
          }
        },
      };
      const session = new PageSession(document, {
        engine: slowEngine,
        labels,
        preferences: preferences({ pace: 'fast' }),
        scheduleFrame: (callback) => callback(),
        debounceMs: 10,
        scope,
        progressSurface: 'pill',
      });
      sessions.push(session);

      const translating = session.translate();
      await vi.advanceTimersByTimeAsync(100);
      expect(topBar()?.hidden).toBe(true);
      expect(document.documentElement.style.paddingTop).toBe('');
      expect(statusPill()?.hidden).toBe(true);

      await vi.advanceTimersByTimeAsync(400);
      expect(statusPill()?.hidden).toBe(false);
      expect(statusPill()?.textContent).toContain('翻訳中');
      expect(statusPill()?.textContent).toContain('tok/s');

      await vi.advanceTimersByTimeAsync(300);
      await translating;
      await session.whenIdle();

      expect(statusPill()?.hidden).toBe(false);
      expect(statusPill()?.textContent).toContain('tok/s');
      expect(statusPill()?.textContent).not.toContain('翻訳中');
      expect(statusPill()?.textContent).not.toContain(labels.barDone);

      await vi.advanceTimersByTimeAsync(1_900);
      expect(statusPill()?.hidden).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('updates the pill aria-label when labels change and restores the bar when switched back', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML = '<p data-scope lang="en">This post is written in English.</p>';
    const session = new PageSession(document, {
      engine,
      labels,
      preferences: preferences(),
      scheduleFrame: (callback) => callback(),
      debounceMs: 10,
      scope,
      progressSurface: 'pill',
    });
    sessions.push(session);
    await session.translate();
    await settle(session);

    expect(statusPill()?.getAttribute('aria-label')).toBe(labels.barLabel);
    session.setLabels({ ...labels, barLabel: 'X本文翻訳の進み具合' });
    expect(statusPill()?.getAttribute('aria-label')).toBe('X本文翻訳の進み具合');

    session.setProgressSurface('bar');
    expect(topBar()?.hidden).toBe(false);
    expect(barText()).toBe(labels.barDone);
  });
});

describe('blocks a page rebuilds with its own text', () => {
  /** What a framework does when it re-renders a leaf whose text differs: a new node. */
  function rebuildLeaf(text: string): void {
    const leaf = document.querySelector('[data-scope] span');
    const fresh = document.createElement('span');
    fresh.textContent = text;
    leaf?.replaceWith(fresh);
  }

  it('paints the finished translation again into the rebuilt nodes', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML =
      '<div data-scope lang="en"><span>This paragraph is written in English.</span></div>';
    const session = start();
    await session.translate();
    await settle(session);
    expect(document.querySelector('[data-scope]')?.textContent).toBe(
      '訳:This paragraph is written in English.',
    );
    const sent = translated.length;

    rebuildLeaf('This paragraph is written in English.');
    await settle(session);
    expect(document.querySelector('[data-scope]')?.textContent).toBe(
      '訳:This paragraph is written in English.',
    );
    // The same translation was reused; nothing went to the engine again.
    expect(translated.length).toBe(sent);

    // Restore still puts the page's own text back.
    session.restore();
    expect(document.querySelector('[data-scope]')?.textContent).toBe(
      'This paragraph is written in English.',
    );
  });

  it('stops answering a page that rebuilds every paint', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML =
      '<div data-scope lang="en"><span>This paragraph is written in English.</span></div>';
    const session = start();
    await session.translate();
    await settle(session);

    for (let round = 0; round < MAX_REBUILT_REPAINTS; round += 1) {
      rebuildLeaf('This paragraph is written in English.');
      await settle(session);
      expect(document.querySelector('[data-scope]')?.textContent).toContain('訳:');
    }
    rebuildLeaf('This paragraph is written in English.');
    await settle(session);
    expect(document.querySelector('[data-scope]')?.textContent).toBe(
      'This paragraph is written in English.',
    );
  });

  it('translates new text the page writes into a translated block', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML =
      '<div data-scope lang="en"><span>This paragraph is written in English.</span></div>';
    const session = start();
    await session.translate();
    await settle(session);

    rebuildLeaf('The page replaced this paragraph with new words.');
    await settle(session);
    expect(document.querySelector('[data-scope]')?.textContent).toBe(
      '訳:The page replaced this paragraph with new words.',
    );
  });
});

describe('blocks the page adds to after they were translated', () => {
  it('translates the page text again, not the old translation, when a post is expanded', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML =
      '<div data-scope lang="en"><span>The first part of a long post.</span></div>';
    const session = start();
    await session.translate();
    await settle(session);
    expect(document.querySelector('[data-scope]')?.textContent).toBe(
      '訳:The first part of a long post.',
    );

    // "Show more": the page keeps the first node and appends the rest of the post.
    const rest = document.createElement('span');
    rest.textContent = ' The rest of the post appears after expanding.';
    document.querySelector('[data-scope]')?.append(rest);
    await settle(session);

    expect(sentText().at(-1)).toBe(
      'The first part of a long post. The rest of the post appears after expanding.',
    );
    expect(sentText().some((text) => text.includes('訳:'))).toBe(false);
    session.restore();
    expect(document.querySelector('[data-scope]')?.textContent).toBe(
      'The first part of a long post. The rest of the post appears after expanding.',
    );
  });

  it('keeps the translation without a new request when the page adds no text', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML =
      '<div data-scope lang="en"><span>This paragraph is written in English.</span></div>';
    const session = start();
    await session.translate();
    await settle(session);
    const sent = translated.length;

    document.querySelector('[data-scope]')?.append(document.createElement('img'));
    await settle(session);
    expect(document.querySelector('[data-scope]')?.textContent).toBe(
      '訳:This paragraph is written in English.',
    );
    expect(translated.length).toBe(sent);
  });

  it('keeps a value the page wrote itself into a translated node', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML =
      '<div data-scope lang="en"><span>Old text written in English.</span></div>';
    const session = start();
    await session.translate();
    await settle(session);

    const text = document.querySelector('[data-scope] span')?.firstChild;
    if (text) text.nodeValue = 'New text the page wrote in English.';
    await settle(session);
    expect(sentText().at(-1)).toBe('New text the page wrote in English.');
    expect(document.querySelector('[data-scope]')?.textContent).toContain(
      'New text the page wrote in English.',
    );
  });

  it('reuses a finished scoped translation when a virtual list mounts a fresh copy', async () => {
    const source = 'A reply translated before it scrolled out of the virtual list.';
    document.documentElement.lang = 'ja';
    document.body.innerHTML = `<div data-scope lang="en">${source}</div>`;
    const session = start();
    await session.translate();
    await settle(session);
    expect(sentText()).toEqual([source]);

    document.querySelector('[data-scope]')?.remove();
    await settle(session);

    document.body.insertAdjacentHTML('beforeend', `<div data-scope lang="en">${source}</div>`);
    await settle(session);

    expect(document.querySelector('[data-scope]')?.textContent).toBe(`訳:${source}`);
    expect(sentText()).toEqual([source]);
  });

  it('asks the engine again for a fresh block whose source changed while away', async () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML = '<div data-scope lang="en">Original English reply text.</div>';
    const session = start();
    await session.translate();
    await settle(session);

    document.querySelector('[data-scope]')?.remove();
    await settle(session);

    document.body.insertAdjacentHTML(
      'beforeend',
      '<div data-scope lang="en">Edited English reply text.</div>',
    );
    await settle(session);

    expect(sentText()).toEqual(['Original English reply text.', 'Edited English reply text.']);
    expect(document.querySelector('[data-scope]')?.textContent).toBe(
      '訳:Edited English reply text.',
    );
  });

  it('forgets finished results kept for remounts when translations are restored', async () => {
    const source = 'A scoped reply translated before the reader restored the page.';
    document.documentElement.lang = 'ja';
    document.body.innerHTML = `<div data-scope lang="en">${source}</div>`;
    const session = start();
    await session.translate();
    await settle(session);

    document.querySelector('[data-scope]')?.remove();
    await settle(session);
    session.restore();

    document.body.insertAdjacentHTML('beforeend', `<div data-scope lang="en">${source}</div>`);
    await session.translate();
    await settle(session);

    expect(sentText()).toEqual([source, source]);
    expect(document.querySelector('[data-scope]')?.textContent).toBe(`訳:${source}`);
  });

  it('reuses the stored wire result so inline placeholders expand once on remount', async () => {
    const markup =
      'Read <a href="https://example.com/report">the full report</a> before replying today.';
    document.documentElement.lang = 'ja';
    document.body.innerHTML = `<div data-scope lang="en">${markup}</div>`;
    const session = start();
    await session.translate();
    await settle(session);
    expect(translated.length).toBe(1);

    document.querySelector('[data-scope]')?.remove();
    await settle(session);

    document.body.insertAdjacentHTML('beforeend', `<div data-scope lang="en">${markup}</div>`);
    await settle(session);

    const block = document.querySelector('[data-scope]');
    expect(block?.textContent).toBe('訳:Read the full report before replying today.');
    expect(block?.querySelector('a')?.getAttribute('href')).toBe('https://example.com/report');
    expect(translated.length).toBe(1);
  });

  it('keys stored results by the wire text when peeled tags differ', async () => {
    const calls: string[] = [];
    const tagDroppingEngine: PageEngine = {
      async *translate(segments) {
        for (const segment of segments) {
          calls.push(segment.text);
          yield { id: segment.id, final: `訳:${segment.text}`, engine: 'plamo' as const };
        }
      },
    };
    document.documentElement.lang = 'ja';
    document.body.innerHTML = '<div data-scope lang="en"><sup>[1]</sup> Note text here.</div>';
    const session = start(scope, tagDroppingEngine);
    await session.translate();
    await settle(session);

    document.querySelector('[data-scope]')?.remove();
    await settle(session);

    document.body.insertAdjacentHTML(
      'beforeend',
      '<div data-scope lang="en"><code>[1]</code> Note text here.</div>',
    );
    await settle(session);

    const block = document.querySelector('[data-scope]');
    expect(calls).toHaveLength(2);
    expect(block?.textContent?.match(/\[1\]/gu)).toHaveLength(1);
  });
});
