import { describe, expect, it } from 'vitest';
import { sanitizeModelOutput, sanitizeTranslationInput } from '@sakutto/core/engine/text/sanitize';
import {
  budgetTokens,
  completionTokenBudget,
  expectedCompletionTokens,
} from '@sakutto/core/engine/text/tokens';

const MODES = ['careful', 'aggressive'] as const;

describe('sanitizeTranslationInput fast path', () => {
  it.each(MODES)('returns NFC unchanged for allowlisted text (%s mode)', (mode) => {
    const texts = [
      '',
      'Hello, world.',
      'Plain ASCII 123 !@#%^&*()_+-=[]{};:\\",./<>?`~',
      'line one\nline two\n',
      '“Smart quotes,” she said — it’s fine…',
      'こんにちは、世界。日本語のテストです。',
      'カタカナとひらがなと漢字と々',
      '안녕하세요, 세계. Hangul syllables.',
      'English と日本語 and 한국어 mixed in one paragraph.',
    ];
    for (const text of texts) {
      expect(sanitizeTranslationInput(text, mode)).toBe(text.normalize('NFC'));
      expect(sanitizeTranslationInput(text, mode)).toBe(text);
    }
  });

  it('still NFC-composes kana dakuten on the fast path', () => {
    expect(sanitizeTranslationInput('か\u3099')).toBe('\u304c');
    expect(sanitizeTranslationInput('か\u3099', 'aggressive')).toBe('\u304c');
  });

  it.each(MODES)('keeps the full policy for text outside the allowlist (%s mode)', (mode) => {
    // TAB and CR are remapped, never passed through.
    expect(sanitizeTranslationInput('a\tb', mode)).toBe('a b');
    expect(sanitizeTranslationInput('a\rb', mode)).toBe('a\nb');
    expect(sanitizeTranslationInput('a\r\nb', mode)).toBe('a\nb');
    // Zs spaces (including U+3000) become plain spaces.
    expect(sanitizeTranslationInput('a\u3000b', mode)).toBe('a b');
    expect(sanitizeTranslationInput('a\u00a0b', mode)).toBe('a b');
    // Combining marks and controls take the full path.
    expect(sanitizeTranslationInput('e\u0301', mode)).toBe('\u00e9');
    expect(sanitizeTranslationInput('a\x00b\x7fc', mode)).toBe('abc');
    // Lone surrogates are dropped rather than throwing in normalize.
    expect(sanitizeTranslationInput('ab\uD800', mode)).toBe('ab');
    expect(sanitizeTranslationInput('\uDC00ab', mode)).toBe('ab');
    // Invisibles are dropped in Latin text; a lone variation selector goes too.
    expect(sanitizeTranslationInput('a\u200bb', mode)).toBe('ab');
    expect(sanitizeTranslationInput('a\u2060b', mode)).toBe('ab');
    expect(sanitizeTranslationInput('\uFE0Fab', mode)).toBe('ab');
    // Bidi overrides are dropped without RTL letters, in both modes.
    expect(sanitizeTranslationInput('a\u202Eb', mode)).toBe('ab');
  });

  it.each(MODES)('keeps meaningful emoji sequences via the full path (%s mode)', (mode) => {
    expect(sanitizeTranslationInput('a😀b', mode)).toBe('a😀b');
    expect(sanitizeTranslationInput('👨\u200D👩\u200D👧\u200D👦', mode)).toBe(
      '👨\u200D👩\u200D👧\u200D👦',
    );
    expect(sanitizeTranslationInput('\u2665\uFE0F', mode)).toBe('\u2665\uFE0F');
    const england = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    expect(sanitizeTranslationInput(england, mode)).toBe(england);
  });

  it('leaves sanitizeModelOutput behavior unchanged', () => {
    expect(sanitizeModelOutput('Hello world.')).toBe('Hello world.');
    expect(sanitizeModelOutput('a\u200bb\u2060')).toBe('ab');
    expect(sanitizeModelOutput('👨\u200D👩\u200D👧\u200D👦')).toBe('👨\u200D👩\u200D👧\u200D👦');
  });
});

describe('countSource streaming counts', () => {
  it('weights ASCII letters, digits and punctuation by range', () => {
    expect(budgetTokens('a'.repeat(200))).toBe(50);
    expect(budgetTokens('1'.repeat(200))).toBe(200);
    expect(budgetTokens('.'.repeat(200))).toBe(100);
    // a,b = 0.5 letters; 1,2 = 2 verbatim; . and ! = 1 verbatim.
    expect(budgetTokens('ab 12.!')).toBe(4);
    // Every printable ASCII punctuation mark costs half a token.
    const punctuation = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
    expect(budgetTokens(punctuation.repeat(4))).toBe(punctuation.length * 2);
  });

  it('counts CJK with and without kana, and Hangul syllables', () => {
    expect(budgetTokens('こんにちは世界')).toBe(4);
    // Han without kana costs 0.85 each; one kana anywhere drops it to 0.5.
    expect(budgetTokens('你'.repeat(100))).toBe(85);
    expect(budgetTokens('あ' + '你'.repeat(100))).toBe(51);
    expect(budgetTokens('한'.repeat(100))).toBe(50);
  });

  it('counts emoji byte-fallback sequences from neighboring code points', () => {
    expect(budgetTokens('😀'.repeat(10))).toBe(80);
    // Four astral emoji (8 each) joined by three emoji ZWJ (8 each).
    expect(budgetTokens('👨\u200D👩\u200D👧\u200D👦')).toBe(56);
    // VS16 after an emoji base, and the base itself via the next-point lookahead.
    expect(budgetTokens('\u2665\uFE0F')).toBe(16);
    expect(budgetTokens('\u2665')).toBe(1);
    // A lone VS16 pair still counts both, via previous/next lookahead.
    expect(budgetTokens('\uFE0F\uFE0F')).toBe(16);
    // VS16 after a plain letter is not byte fallback.
    expect(budgetTokens('a\uFE0F')).toBe(1);
    // ZWJ counts only next to emoji, on either side.
    expect(budgetTokens('a\u200Db')).toBe(1);
    expect(budgetTokens('a\u200D😀')).toBe(17);
    expect(budgetTokens('😀\u200Da')).toBe(17);
    // A subdivision flag: every astral code point costs eight.
    const england = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    expect(budgetTokens(england)).toBe(56);
  });

  it('skips whitespace including U+3000 and NBSP without losing neighbor context', () => {
    expect(budgetTokens('\u3000'.repeat(50))).toBe(1);
    expect(budgetTokens('a\u3000b')).toBe(1);
    expect(budgetTokens('a\u00A0b')).toBe(1);
    // The emoji before the space does not make the VS16 after it byte fallback.
    expect(budgetTokens('😀 \uFE0F')).toBe(9);
  });

  it('keeps completion budgets and rounding unchanged', () => {
    expect(completionTokenBudget('a'.repeat(200))).toBe(116);
    expect(completionTokenBudget('a'.repeat(200), undefined, 'ja')).toBe(116);
    expect(completionTokenBudget('1'.repeat(200))).toBe(416);
    expect(completionTokenBudget('.'.repeat(200))).toBe(216);
    expect(expectedCompletionTokens('a'.repeat(200), 'ja')).toBe(80);
    // Placeholder tags are stripped before counting, as before.
    expect(expectedCompletionTokens('<i1>' + 'a'.repeat(200) + '</i1>', 'ja')).toBe(80);
  });
});
