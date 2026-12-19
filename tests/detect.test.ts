// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  contradictsScript,
  inferLanguage,
  isAlreadyTargetLanguage,
  languageOf,
} from '@/dom/detect';
import { buildSegment } from '@/dom/segment';

describe('block language', () => {
  beforeEach(() => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = '';
  });

  it('keeps a Japanese paragraph when the document language is English', () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = '<p>これは日本語です</p><p>Read the documentation</p>';
    const [japanese, english] = [...document.querySelectorAll('p')];
    if (!japanese || !english) throw new Error('missing paragraphs');

    expect(languageOf(japanese, 'en')).toBe('ja');
    expect(isAlreadyTargetLanguage(japanese, 'en', 'en')).toBe(false);
    expect(languageOf(english, 'en')).toBe('en');
    expect(isAlreadyTargetLanguage(english, 'en', 'en')).toBe(true);
    expect(isAlreadyTargetLanguage(english, 'ja', 'en')).toBe(false);
  });

  it('keeps an English sentence that only mentions a few kanji', () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = '<p>By the Edo period, 大坂 (Ōsaka) was the city.</p>';
    const block = document.querySelector('p');
    if (!block) throw new Error('missing paragraph');

    expect(languageOf(block, 'en')).toBe('en');
    expect(isAlreadyTargetLanguage(block, 'ja', 'en')).toBe(false);
  });

  it('ignores the interface language of an app shell outside the scanned body', () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = `
      <div id="app" lang="ja">
        <div id="body" role="document" aria-label="メッセージ本文">
          <p id="copy">The release notes are ready for your review before Friday.</p>
        </div>
      </div>`;
    const body = document.getElementById('body');
    const copy = document.getElementById('copy');
    if (!body || !copy) throw new Error('missing message body');

    // The outer shell tags the whole Outlook app with the UI locale. Only declarations on
    // the message body and inside it may decide whether the message is already Japanese.
    expect(languageOf(copy, 'en', undefined, body)).toBe('en');
    expect(isAlreadyTargetLanguage(copy, 'ja', 'en', undefined, body)).toBe(false);
    expect(isAlreadyTargetLanguage(copy, 'ja', 'en')).toBe(true);
  });

  it('skips a block whose own language tag matches the target', () => {
    document.body.innerHTML = '<p lang="ja">これは日本語です</p>';
    const block = document.querySelector('p');
    if (!block) throw new Error('missing paragraph');
    expect(isAlreadyTargetLanguage(block, 'ja', 'en')).toBe(true);
  });

  it('does not treat Japanese text as already Easy Japanese', () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML = '<p>これは日本語です</p><p>Read the documentation</p>';
    const [japanese, english] = [...document.querySelectorAll('p')];
    if (!japanese || !english) throw new Error('missing paragraphs');

    expect(isAlreadyTargetLanguage(japanese, 'ja-easy', 'ja')).toBe(false);
    expect(isAlreadyTargetLanguage(english, 'ja-easy', 'ja')).toBe(false);
  });
});

describe('nested target-language labels', () => {
  const japaneseLabel = `
    <div class="commentthread_comment_text" id="outer">
      <blockquote class="bb_blockquote" id="quote">
        <div class="bb_quoteauthor" id="label"><b>Name</b> の投稿を引用：</div>
        I've lost faith in the process.
      </blockquote>
      Is it that time of the month already?
    </div>`;

  function elements(): { outer: Element; quote: Element; label: Element } {
    const outer = document.getElementById('outer');
    const quote = document.getElementById('quote');
    const label = document.getElementById('label');
    if (!outer || !quote || !label) throw new Error('missing comment elements');
    return { outer, quote, label };
  }

  beforeEach(() => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML = japaneseLabel;
  });

  it('detects English on the comment and quote, not the nested Japanese label', () => {
    const { outer, quote, label } = elements();

    expect(languageOf(outer, 'ja')).toBeNull();
    expect(isAlreadyTargetLanguage(outer, 'ja', 'ja')).toBe(false);
    expect(languageOf(quote, 'ja')).toBeNull();
    expect(isAlreadyTargetLanguage(quote, 'ja', 'ja')).toBe(false);
    expect(languageOf(label, 'ja')).toBe('ja');
    expect(isAlreadyTargetLanguage(label, 'ja', 'ja')).toBe(true);
  });

  it('keeps an English quote label translatable on an English page', () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = `
      <div class="commentthread_comment_text" id="outer">
        <blockquote class="bb_blockquote" id="quote">
          <div class="bb_quoteauthor" id="label"><b>Name</b> Originally posted by:</div>
          I've lost faith in the process.
        </blockquote>
        Is it that time of the month already?
      </div>`;
    const { outer, quote, label } = elements();

    for (const block of [outer, quote, label]) {
      expect(isAlreadyTargetLanguage(block, 'ja', 'en')).toBe(false);
    }
    expect(languageOf(label, 'en')).toBe('en');
  });

  it('still detects a Japanese paragraph that carries many English words', () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML =
      '<p id="mixed">このコメントは Steam の投稿を引用しています。I have lost faith in the process.</p>';
    const block = document.getElementById('mixed');
    if (!block) throw new Error('missing paragraph');

    expect(languageOf(block, 'ja')).toBe('ja');
    expect(isAlreadyTargetLanguage(block, 'ja', 'ja')).toBe(true);
  });
});

describe('Han-only labels', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('treats short Han-only labels as Japanese on a Japanese page', () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML = `
      <p id="date">11月16日 1:31</p>
      <p id="edit">[編集]</p>
      <p id="weather">天気予報・防災情報</p>`;

    for (const id of ['date', 'edit', 'weather']) {
      const block = document.getElementById(id);
      if (!block) throw new Error(`missing #${id}`);
      expect(languageOf(block, 'ja')).toBe('ja');
      expect(languageOf(block, null)).toBe('ja');
      expect(isAlreadyTargetLanguage(block, 'ja', 'ja')).toBe(true);
    }
  });

  it('uses the segment text when it is passed in', () => {
    document.documentElement.lang = 'ja';
    document.body.innerHTML = '<p id="edit">[編集]</p>';
    const block = document.getElementById('edit');
    if (!block) throw new Error('missing #edit');
    const source = buildSegment(block)?.source ?? '';

    expect(languageOf(block, 'ja', source)).toBe('ja');
    expect(isAlreadyTargetLanguage(block, 'ja', 'ja', source)).toBe(true);
  });

  it('keeps Han-only text Chinese when the page declares Chinese', () => {
    document.documentElement.lang = 'zh';
    document.body.innerHTML = '<p id="han">天气预报</p>';
    const block = document.getElementById('han');
    if (!block) throw new Error('missing #han');

    expect(languageOf(block, 'zh')).toBe('zh-hans');
    expect(isAlreadyTargetLanguage(block, 'ja', 'zh')).toBe(false);
  });

  it('keeps Han-only text Chinese when Japanese is not declared', () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = '<p id="han">天气预报</p>';
    const block = document.getElementById('han');
    if (!block) throw new Error('missing #han');

    expect(languageOf(block, 'en')).toBe('zh-hans');
    expect(isAlreadyTargetLanguage(block, 'ja', 'en')).toBe(false);
  });
});

describe('contradictsScript with accented Latin, IPA, and mixed scripts', () => {
  beforeEach(() => {
    document.documentElement.lang = 'ja';
    document.documentElement.removeAttribute('data-sakutto-source-lang');
    document.body.innerHTML = '';
  });

  it('spots English prose with Latin accents, IPA, French quotes, or Greek symbols on lang="ja"', () => {
    const samples = [
      'We met at a small café near the station and talked about the plans for the new library.',
      'The committee will review every résumé that arrives before the end of the month.',
      'Our team leader, José, explained that the supplier in Zürich had closed for the holidays.',
      'A naïve reading of the data suggests a steady rise from a single unusual year.',
      'From the Latin Terra comes terran TERR-ən and terrestrial tərr-EHST-ree-əl.',
      'In the essay, the French motto "L\'état, c\'est moi" and "déjà vu" appear frequently.',
      'The researchers measured α-helix and β-sheet stability in the winter trials.',
    ];

    for (const sample of samples) {
      expect(contradictsScript('ja', sample), sample).toBe(true);
      expect(contradictsScript('ja-JP', sample), sample).toBe(true);
      expect(contradictsScript('zh-hans', sample), sample).toBe(true);
      expect(contradictsScript('ru', sample), sample).toBe(true);
      expect(contradictsScript('en', sample), sample).toBe(false);

      document.documentElement.lang = 'ja';
      document.documentElement.setAttribute('data-sakutto-source-lang', 'ja');
      document.body.innerHTML = `<p>${sample}</p>`;
      const block = document.querySelector('p');
      if (!block) throw new Error('missing paragraph');
      expect(languageOf(block, 'ja'), sample).toBeNull();
      expect(isAlreadyTargetLanguage(block, 'ja', 'ja'), sample).toBe(false);
    }
  });

  it('keeps genuine Japanese paragraphs with accented Latin terms as Japanese', () => {
    const samples = [
      '駅前の小さなcaféで、新しいTypeScriptのドキュメントとrésuméの確認を行いました。',
      'TypeScript で café の résumé を生成する Utility Types の実装例をまとめます。',
      'Next.js App Router の Server Components と Server Actions の比較ガイド',
    ];

    document.documentElement.lang = 'ja';
    for (const sample of samples) {
      expect(contradictsScript('ja', sample), sample).toBe(false);
      document.body.innerHTML = `<p>${sample}</p>`;
      const block = document.querySelector('p');
      if (!block) throw new Error('missing paragraph');
      expect(languageOf(block, 'ja'), sample).toBe('ja');
      expect(isAlreadyTargetLanguage(block, 'ja', 'ja'), sample).toBe(true);
    }
  });

  it('counts accented Latin letters in inferLanguage so a few kanji do not flip a Latin sentence', () => {
    expect(inferLanguage('À Paris, 東京 (Tōkyō) est célèbre.')).toBeNull();
  });

  it('keeps normal matching-lang pages and short Latin labels unchanged', () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML = '<p>We met at a small café near the station this morning.</p>';
    const enBlock = document.querySelector('p');
    if (!enBlock) throw new Error('missing en block');
    expect(languageOf(enBlock, 'en')).toBe('en');
    expect(isAlreadyTargetLanguage(enBlock, 'en', 'en')).toBe(true);
    expect(isAlreadyTargetLanguage(enBlock, 'ja', 'en')).toBe(false);

    document.documentElement.lang = 'ja';
    document.body.innerHTML = '<p>café résumé</p>';
    const shortBlock = document.querySelector('p');
    if (!shortBlock) throw new Error('missing short block');
    expect(contradictsScript('ja', 'café résumé')).toBe(false);
    expect(isAlreadyTargetLanguage(shortBlock, 'ja', 'ja')).toBe(true);
  });

  it('still treats an English or French paragraph with a lone kanji place name on lang="ja" as contradicting ja', () => {
    document.documentElement.lang = 'ja';
    document.documentElement.setAttribute('data-sakutto-source-lang', 'ja');
    document.body.innerHTML = `
      <p id="en-place">We met at a small café in 東京 and talked about the plans for the new library.</p>
      <p id="fr-place">À Paris, 東京 (Tōkyō) est une ville célèbre.</p>
      <p id="ja-tech">VSCode DevContainer Python TypeScriptの設定</p>
      <p id="ja-mix">東京の小さなcaféで打ち合わせをしました。</p>
    `;
    const enPlace = document.querySelector('#en-place');
    const frPlace = document.querySelector('#fr-place');
    const jaTech = document.querySelector('#ja-tech');
    const jaMix = document.querySelector('#ja-mix');
    if (!enPlace || !frPlace || !jaTech || !jaMix) throw new Error('missing paragraphs');

    expect(contradictsScript('ja', enPlace.textContent ?? '')).toBe(true);
    expect(isAlreadyTargetLanguage(enPlace, 'ja', 'ja')).toBe(false);
    expect(contradictsScript('ja', frPlace.textContent ?? '')).toBe(true);
    expect(languageOf(frPlace, 'ja')).toBeNull();
    expect(contradictsScript('ja', jaTech.textContent ?? '')).toBe(false);
    expect(isAlreadyTargetLanguage(jaTech, 'ja', 'ja')).toBe(true);
    expect(contradictsScript('ja', jaMix.textContent ?? '')).toBe(false);
    expect(isAlreadyTargetLanguage(jaMix, 'ja', 'ja')).toBe(true);
  });

  it('does not treat Latin-script Kazakh (kk-Latn) as contradicting kk', () => {
    document.documentElement.lang = 'kk-Latn';
    document.body.innerHTML =
      '<p>Qazaqstan Respublikasy — Ortalyq Aziyada ornalasqan täuelsiz memleket.</p>';
    const block = document.querySelector('p');
    if (!block) throw new Error('missing kk-Latn block');

    expect(contradictsScript('kk-Latn', block.textContent ?? '')).toBe(false);
    expect(contradictsScript('kk', block.textContent ?? '')).toBe(false);
    expect(isAlreadyTargetLanguage(block, 'kk', 'kk-Latn')).toBe(true);
  });

  it('satisfies script-contradiction invariants across randomized script mixes and lang tags', () => {
    let state = 0x51a7c3d1;
    const next = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;

    const asciiWords = ['river', 'station', 'library', 'committee', 'meeting', 'winter', 'report'];
    const accentedWords = [
      'café',
      'résumé',
      'José',
      'Zürich',
      'naïve',
      'TERR-ən',
      'tərr-EHST',
      "L'état",
      'Über',
      'α-helix',
    ];
    const declaredSamples: readonly {
      lang: string;
      canonical: string;
      nativeChars: readonly string[];
    }[] = [
      { lang: 'ja', canonical: 'ja', nativeChars: ['あ', 'の', 'カ', '駅', '図'] },
      { lang: 'ja-JP', canonical: 'ja', nativeChars: ['い', 'と', 'テ', '東'] },
      { lang: 'zh-hans', canonical: 'zh-hans', nativeChars: ['地', '球', '计'] },
      { lang: 'zh-hant', canonical: 'zh-hant', nativeChars: ['圖', '書', '館'] },
      { lang: 'ko', canonical: 'ko', nativeChars: ['한', '글', '서'] },
      { lang: 'ru', canonical: 'ru', nativeChars: ['п', 'р', 'Д'] },
      { lang: 'ar', canonical: 'ar', nativeChars: ['ع', 'ب', 'م'] },
      { lang: 'th', canonical: 'th', nativeChars: ['ก', 'ข', 'ค'] },
      { lang: 'he', canonical: 'he', nativeChars: ['א', 'ב', 'ש'] },
    ];
    const latinLangs = ['en', 'fr', 'de', 'es'] as const;

    for (let trial = 0; trial < 300; trial += 1) {
      const entry = pick(declaredSamples);
      const wordCount = 1 + Math.floor(next() * 12);
      const tokens: string[] = [];
      for (let i = 0; i < wordCount; i += 1) {
        tokens.push(next() < 0.45 ? pick(accentedWords) : pick(asciiWords));
      }
      const includeNative = next() < 0.4;
      let nativeCount = 0;
      if (includeNative) {
        nativeCount = 1 + Math.floor(next() * 8);
        for (let i = 0; i < nativeCount; i += 1) {
          tokens.splice(Math.floor(next() * (tokens.length + 1)), 0, pick(entry.nativeChars));
        }
      }
      const text = tokens.join(' ');
      const letterCount = [...text].filter((ch) => /\p{L}/u.test(ch)).length;

      // Property 1: Latin-script declared languages never contradict.
      expect(contradictsScript(pick(latinLangs), text)).toBe(false);

      // Property 2: Strong native script (kana for ja, Hangul for ko) or >= 10% declared-script
      // letters prevents contradiction.
      const hasStrongNative =
        (entry.canonical === 'ja' &&
          /[\p{Script=Hiragana}\p{Script=Katakana}\u30fc]/u.test(text)) ||
        (entry.canonical === 'ko' && /\p{Script=Hangul}/u.test(text));
      if (letterCount < 24 || hasStrongNative || nativeCount / letterCount >= 0.1) {
        expect(contradictsScript(entry.lang, text), `trial ${trial}: ${entry.lang} / ${text}`).toBe(
          false,
        );
      } else {
        // Property 3: Below 10% declared script with >= 24 letters always contradicts,
        // regardless of accented Latin / IPA / Greek symbols or a stray native character.
        expect(contradictsScript(entry.lang, text), `trial ${trial}: ${entry.lang} / ${text}`).toBe(
          true,
        );
        document.documentElement.lang = entry.lang;
        document.documentElement.setAttribute('data-sakutto-source-lang', entry.lang);
        document.body.innerHTML = `<p>${text}</p>`;
        const block = document.querySelector('p');
        if (!block) throw new Error('missing block');
        expect(
          isAlreadyTargetLanguage(block, entry.canonical, entry.lang),
          `trial ${trial}: ${entry.lang} / ${text}`,
        ).toBe(false);
      }
    }
  });
});
