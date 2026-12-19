// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { restoreDroppedPieces } from '@/dom/placeholder-wire';
import { buildSegment, type InlineFrame, type SegmentModel } from '@/dom/segment';
import { PageSession, type PageEngine, type SessionPreferences } from '@/dom/session';

/**
 * Inline pieces that are never sent to the model — `translate="no"` code, `aria-hidden` links
 * and glyphs, short `lang=` names, images — stay in the DOM. Inside a run of text they used to
 * be left out of the request without a trace, so the translation of the whole run was written
 * before them: developer.android.com read 「システムはandメソッドを連続して呼び出します。
 * onStartonResume」, every Hacker News comment header 「| | parentnext」, and Wikipedia
 * 「Tokyo（, , 発音は…）…東京Tōkyō」.
 */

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

/** The pieces of each shape, at the start, in the middle, at the end, side by side and nested. */
const PAGES: Record<string, string> = {
  devsite:
    '<p id="x">Your activity does not remain in the Created state. After the <code translate="no" dir="ltr">onCreate</code> method finishes execution, the activity enters the <em>Started</em> state, and the system calls the <code translate="no" dir="ltr">onStart</code> and <code translate="no" dir="ltr">onResume</code> methods in quick succession.</p>',
  hackerNews:
    '<div id="x" class="comhead"><a href="#u">dhouston</a> <span class="age"><a href="#i">on April 5, 2007</a></span> <span id="unv"></span><span class="navs"> | <a href="#p" class="clicky" aria-hidden="true">parent</a> | <a href="#n" class="clicky" aria-hidden="true">next</a> <a class="togg" href="#t">[–]</a><span class="onstory"></span></span></div>',
  wikipedia:
    '<p id="x"><b>Tokyo</b> (<span lang="ja">東京</span>, <span lang="ja-Latn" title="Hepburn">Tōkyō</span>, pronounced <span class="IPA">toːkʲoː</span>) is the capital of Japan and its most populous city.</p>',
  edges:
    '<p id="x"><span lang="ja">東京</span> is the capital, and its old name was <span lang="ja">江戸</span></p>',
  sideBySide:
    '<p id="x">Both names <span lang="ja">東京</span> <span lang="ja">とうきょう</span> mean eastern capital.</p>',
  nested:
    '<p id="x">Read <a href="/g">the <span translate="no">Sakutto</span> setup guide</a> before you start the browser again.</p>',
  githubAndImage:
    '<p id="x">Run <code class="notranslate">npm test</code> and look for <img alt="ok" src="/ok.png"> in the output.</p>',
};

/** Every element the request leaves out or sends as an atomic tag, in document order. */
function pieces(block: Element): Element[] {
  return [
    ...block.querySelectorAll(
      'code, [translate="no"], .notranslate, [aria-hidden="true"], [lang], .IPA, img',
    ),
  ];
}

const WIRE_TAG = 'i\\d+|b|i|u|s|span|strong|small|sub|sup';
const WIRE_TAG_SPLIT = new RegExp(`(<\\/?(?:${WIRE_TAG})>)`, 'u');
const WIRE_TAG_PAIR = new RegExp(`(<(${WIRE_TAG})>[^<]*<\\/\\2>)`, 'u');
const WIRE_TAG_ALL = new RegExp(`<(\\/?)(${WIRE_TAG})>`, 'gu');

/** Latin words come back marked, so a word left in the DOM is told from a translated one. */
function faithful(text: string): string {
  return text
    .split(WIRE_TAG_SPLIT)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/[A-Za-z]+/gu, (w) => `Z${w}`)))
    .join('');
}

type Style = 'faithful' | 'streamed' | 'dropEmpty' | 'swapped' | 'dropAll';

function answer(style: Style, text: string): string {
  const base = faithful(text);
  // The empty tags only: the model kept every tag that holds text.
  if (style === 'dropEmpty') return base.replace(/<(i\d+)><\/\1>/gu, '');
  if (style === 'dropAll') return base.replace(WIRE_TAG_ALL, '');
  // The tagged runs, empty ones included, in reverse order: a language that puts the names
  // before the sentence.
  if (style === 'swapped') {
    const swapped = base
      .split(WIRE_TAG_PAIR)
      .filter((_, index) => index % 3 !== 2)
      .reverse()
      .join('');
    // Reversing can break the nesting of a tag that holds others; the model keeps it.
    return nests(swapped) ? swapped : base;
  }
  return base;
}

function nests(text: string): boolean {
  const stack: string[] = [];
  for (const [, slash, id] of text.matchAll(WIRE_TAG_ALL)) {
    if (!slash) stack.push(id ?? '');
    else if (stack.pop() !== id) return false;
  }
  return stack.length === 0;
}

function engine(style: Style, seen: string[]): PageEngine {
  return {
    async *translate(segments) {
      for (const segment of segments) {
        seen.push(segment.text);
        const text = answer(style, segment.text);
        if (style === 'streamed') {
          for (let at = 0; at < text.length; at += 5) {
            yield { id: segment.id, textDelta: text.slice(at, at + 5), engine: 'plamo' as const };
            await Promise.resolve();
          }
        }
        yield { id: segment.id, final: text, engine: 'plamo' as const };
      }
    },
  };
}

const sessions: PageSession[] = [];

afterEach(() => {
  for (const session of sessions) session.dispose();
  sessions.length = 0;
  document.body.innerHTML = '';
});

function clean(html: string): string {
  return html.replace(/ data-sakutto-[a-z-]+="[^"]*"/gu, '');
}

async function translate(
  html: string,
  style: Style,
  display: 'replace' | 'bilingual' = 'replace',
): Promise<{
  block: Element;
  session: PageSession;
  seen: string[];
  original: string;
  model: SegmentModel;
}> {
  document.documentElement.lang = 'en';
  document.body.innerHTML = html;
  const block = document.querySelector('#x');
  if (!block) throw new Error('missing block');
  const original = block.outerHTML;
  // Built on the same nodes the session translates, to name the tagged elements.
  const model = buildSegment(block);
  if (!model) throw new Error('missing segment');
  const seen: string[] = [];
  const session = new PageSession(document, {
    engine: engine(style, seen),
    labels,
    preferences: preferences({ display }),
    scheduleFrame: (callback) => callback(),
    debounceMs: 20,
  });
  sessions.push(session);
  await session.translate();
  await session.whenIdle();
  return { block, session, seen, original, model };
}

function atomicText(model: SegmentModel): Map<string, string> {
  const texts = new Map<string, string>();
  const visit = (children: readonly InlineFrame[]): void => {
    for (const child of children) {
      if (child.gaps.length === 0) texts.set(child.id, child.element.textContent ?? '');
      visit(child.children);
    }
  };
  visit(model.children);
  return texts;
}

/**
 * How the block must read after an answer is written: each atomic tag shows its element where
 * the answer put the tag, and every other tag is only markup. A glyph at the end of a run has no
 * tag and is read without its text (`withoutUntagged`).
 */
function readAs(answerText: string, texts: ReadonlyMap<string, string>): string {
  const shown = answerText.replace(
    /<(i\d+)>[^<]*<\/\1>/gu,
    (tag, id: string) => texts.get(id) ?? tag,
  );
  return squash(shown.replace(WIRE_TAG_ALL, ''));
}

function withoutUntagged(block: Element, model: SegmentModel): string {
  const tagged = new Set<Element>();
  const visit = (children: readonly InlineFrame[]): void => {
    for (const child of children) {
      if (child.gaps.length === 0) tagged.add(child.element);
      visit(child.children);
    }
  };
  visit(model.children);
  const untagged = pieces(block).filter(
    (piece) => !tagged.has(piece) && ![...tagged].some((element) => element.contains(piece)),
  );
  const copy = block.cloneNode(true) as Element;
  const all = [...block.querySelectorAll('*')];
  const copies = [...copy.querySelectorAll('*')];
  for (const piece of untagged) copies[all.indexOf(piece)]?.remove();
  return squash(copy.textContent ?? '');
}

function squash(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

describe('pieces left out of the request inside a run of text', () => {
  it('sends an empty tag where each piece sits, and translate="no" code as code', () => {
    const sources: Record<string, string> = {};
    for (const [name, html] of Object.entries(PAGES)) {
      document.body.innerHTML = html;
      const block = document.querySelector('#x');
      if (!block) throw new Error('missing block');
      sources[name] = buildSegment(block)?.source ?? '';
    }

    expect(sources.devsite).toBe(
      'Your activity does not remain in the Created state. After the <i1>onCreate</i1> method finishes execution, the activity enters the <i2>Started</i2> state, and the system calls the <i3>onStart</i3> and <i4>onResume</i4> methods in quick succession.',
    );
    expect(sources.hackerNews).toBe(
      '<i1>dhouston</i1> <i3><i2>on April 5, 2007</i2></i3> <i6> | <i5></i5> | <i4>[–]</i4></i6>',
    );
    // Neither the names nor the pronunciation are sent; their places are.
    expect(sources.wikipedia).toBe(
      '<i1>Tokyo</i1> (<i2></i2>, <i3></i3>, pronounced <i4></i4>) is the capital of Japan and its most populous city.',
    );
    // A word at either end of a run gets a tag too: the translation may move it.
    expect(sources.edges).toBe('<i1></i1> is the capital, and its old name was <i2></i2>');
    expect(sources.sideBySide).toBe('Both names <i1></i1> <i2></i2> mean eastern capital.');
    expect(sources.nested).toBe(
      'Read <i2>the <i1></i1> setup guide</i2> before you start the browser again.',
    );
    expect(sources.githubAndImage).toBe(
      'Run <i1>npm test</i1> and look for <i2></i2> in the output.',
    );
  });

  it('sends no tag for a piece that has only space on one side of it', () => {
    // An icon before a label is the common case, and its place is not in question: a tag
    // there would only cost tokens on pages made of such links.
    document.body.innerHTML = `
      <p id="x"><a href="/d">
        <svg width="10" height="10"></svg>
        Read the docs
      </a> or star it <span aria-hidden="true">★</span></p>
    `;
    const block = document.querySelector('#x');
    if (!block) throw new Error('missing block');
    expect(buildSegment(block)?.source).toBe('<i1> Read the docs </i1> or star it');
  });

  it('ends the run at a piece that is a box or that holds blocks of its own', () => {
    // Wikipedia's category bar is `Categories: <ul style="display:inline"><li>…`: each item is
    // a segment of its own, and the list is not a word of the bar's sentence.
    document.body.innerHTML = `
      <div id="x"><a href="/h">Categories</a>: <ul style="display: inline"><li><a href="/c">Soil</a></li></ul></div>
    `;
    const bar = document.querySelector('#x');
    if (!bar) throw new Error('missing block');
    expect(buildSegment(bar)?.source).toBe('<i1>Categories</i1>:');
    const note = document.createElement('p');
    note.innerHTML =
      'See the note <span translate="no" style="display: block">x = 1</span> before you go on.';
    document.body.append(note);
    expect(buildSegment(note)?.source).toBe('See the note before you go on.');
  });

  it('shows only the text a reader sees of a piece in the bilingual line', () => {
    document.body.innerHTML =
      '<p id="x">Install <span translate="no">Sakutto<span aria-hidden="true">★</span><span class="sr-only">extension</span></span> today.</p>';
    const block = document.querySelector('#x');
    const model = block ? buildSegment(block) : null;
    if (!model) throw new Error('missing segment');
    expect(model.source).toBe('Install <i1></i1> today.');
    expect(model.children[0]?.shown).toBe('Sakutto');
  });

  it('sends no block whose only text is punctuation around a piece', () => {
    document.body.innerHTML = '<p id="x">(<span lang="ja">東京</span>)</p>';
    const block = document.querySelector('#x');
    if (!block) throw new Error('missing block');
    expect(buildSegment(block)).toBeNull();
  });

  for (const [name, html] of Object.entries(PAGES)) {
    for (const style of ['faithful', 'streamed', 'swapped'] as const) {
      it(`${name}: puts each piece where the answer put its tag (${style})`, async () => {
        const { block, seen, model } = await translate(html, style);
        // The model's tags were accepted: no second, flattened request.
        expect(seen).toHaveLength(1);
        const sent = seen[0] ?? '';
        expect(withoutUntagged(block, model)).toBe(readAs(answer(style, sent), atomicText(model)));
      });
    }
  }

  for (const [name, html] of Object.entries(PAGES)) {
    for (const style of ['faithful', 'streamed'] as const) {
      it(`${name}: reads in the source order when the answer keeps it (${style})`, async () => {
        // The source with every word outside the pieces translated, and each piece where the
        // page had it: what a translation that moves nothing must look like.
        const expected = document.createElement('div');
        expected.innerHTML = html;
        const walker = document.createTreeWalker(expected, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const inPiece = pieces(expected).some((piece) => piece.contains(node));
          if (!inPiece) node.nodeValue = faithful(node.nodeValue ?? '');
        }
        const { block } = await translate(html, style);
        expect(squash(block.textContent ?? '')).toBe(squash(expected.textContent ?? ''));
      });
    }
  }

  for (const [name, html] of Object.entries(PAGES)) {
    for (const style of ['faithful', 'streamed', 'dropEmpty', 'swapped', 'dropAll'] as const) {
      it(`${name}: keeps every piece and restores the page byte for byte (${style})`, async () => {
        document.body.innerHTML = html;
        const before = pieces(document.querySelector('#x') as Element).map((p) => p.outerHTML);
        const { block, session, original } = await translate(html, style);
        const after = pieces(block);
        // The answer may move them; none is lost, rewritten or doubled.
        expect(after.map((piece) => piece.outerHTML).sort()).toEqual([...before].sort());
        for (const piece of after) expect(block.contains(piece)).toBe(true);
        session.restore();
        expect(clean(block.outerHTML)).toBe(original);
      });
    }
  }

  it('places a piece whose empty tag the answer dropped beside the mark it stood beside', async () => {
    const hn = await translate(PAGES.hackerNews ?? '', 'dropEmpty');
    expect(squash(hn.block.textContent ?? '')).toBe(
      'Zdhouston Zon ZApril 5, 2007 | parent | next [–]',
    );
    // A dropped tag is not worth a second, flattened request.
    expect(hn.seen).toHaveLength(1);

    const wiki = await translate(PAGES.wikipedia ?? '', 'dropEmpty');
    expect(squash(wiki.block.textContent ?? '')).toBe(
      'ZTokyo (東京, Tōkyō, Zpronounced toːkʲoː) Zis Zthe Zcapital Zof ZJapan Zand Zits Zmost Zpopulous Zcity.',
    );
    expect(wiki.seen).toHaveLength(1);
  });

  it('finds the full-width mark a Japanese answer writes for the source punctuation', () => {
    document.body.innerHTML = PAGES.wikipedia ?? '';
    const block = document.querySelector('#x');
    const model = block ? buildSegment(block) : null;
    if (!model) throw new Error('missing segment');
    expect(
      restoreDroppedPieces(
        '<i1>東京</i1>（、、発音は）は日本の首都であり、最も人口の多い都市です。',
        model,
      ),
    ).toBe(
      '<i1>東京</i1>（<i2></i2>、<i3></i3>、発音は<i4></i4>）は日本の首都であり、最も人口の多い都市です。',
    );
    // An answer that already has the tags is left as it is, wherever they are.
    const moved = '<i2></i2><i3></i3><i4></i4><i1>東京</i1>は日本の首都です。';
    expect(restoreDroppedPieces(moved, model)).toBe(moved);
  });

  for (const [name, html] of Object.entries(PAGES)) {
    for (const style of ['faithful', 'dropEmpty', 'swapped'] as const) {
      it(`${name}: shows the text of every piece in the bilingual line (${style})`, async () => {
        const { block } = await translate(html, style, 'bilingual');
        // A comment header is not body copy: it is replaced, as before, and has no line.
        if (name === 'hackerNews') {
          expect(block.querySelector('sakutto-line')).toBeNull();
          return;
        }
        const line = block.querySelector('sakutto-line')?.textContent ?? '';
        expect(line.length).toBeGreaterThan(0);
        for (const piece of pieces(block)) {
          if (piece.closest('sakutto-line')) continue;
          // A glyph or link the page hides from assistive technology, and a picture, are not
          // text of the sentence.
          if (piece.closest('[aria-hidden="true"]') || piece.localName === 'img') continue;
          const text = piece.textContent ?? '';
          // Code is sent: the line shows what the answer wrote inside its tag.
          expect(line.includes(text) || line.includes(faithful(text))).toBe(true);
        }
      });
    }
  }
});
