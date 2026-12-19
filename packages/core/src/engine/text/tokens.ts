const CJK_CHARACTER =
  /[\u2e80-\u2eff\u3000-\u303f\u3040-\u30ff\u3100-\u312f\u31a0-\u31bf\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/u;

const WHITESPACE = /\s/u;

const EXTENDED_PICTOGRAPHIC = /\p{Extended_Pictographic}/u;

/**
 * PLaMo byte-falls back on emoji tag sequences (England/Scotland flags ~33
 * tokens), other non-BMP emoji, ZWJ sequences, and VS16 emoji presentation.
 * Eight tokens per such code point is ~2× UTF-8 bytes. Plain BMP symbols
 * (© ® ★) only need a modest extra weight so legal text does not blow the
 * prompt estimate.
 */
const BYTE_FALLBACK_TOKENS = 8;
const BMP_SYMBOL_TOKENS = 1;

/**
 * A number comes back as it went in, and the tokenizer spends a token on every digit and on
 * most punctuation marks (1.00 and 0.83 per character, measured). At the quarter token of a
 * letter, a list of dates and sizes needed more than twice its count.
 */
const DIGIT_TOKENS = 1;
const PUNCTUATION_TOKENS = 0.5;

/**
 * Tokens the tokenizer spends on one character of a script, for the scripts it does not have
 * whole words for. Japanese and English are what the vocabulary was built on: a word of
 * either is a token or two. A Russian or Korean word is spelled out in several pieces, and a
 * Telugu, Malayalam, Sinhala, Khmer or Burmese letter falls back to its three UTF-8 bytes.
 *
 * Measured on the article "Earth" of each language's Wikipedia with the model's own tokenizer
 * (twelve paragraphs a language). The numbers sit a little above the measurement, as the two
 * weights below them do: an estimate that is too low lets a prompt outgrow its share of the
 * context, and with sixteen sequences sharing one cache that failed the requests of a
 * Telugu, Khmer or Burmese page.
 */
const SCRIPT_TOKENS: readonly (readonly [first: number, last: number, tokens: number])[] = [
  [0x0100, 0x024f, 1.7], // Latin Extended-A and -B: the letters of Polish, Turkish, Vietnamese
  [0x0370, 0x03ff, 1], // Greek
  [0x0400, 0x052f, 0.9], // Cyrillic
  [0x0530, 0x058f, 1.15], // Armenian
  [0x0590, 0x05ff, 1], // Hebrew
  [0x0600, 0x06ff, 1.1], // Arabic
  [0x0750, 0x077f, 1.1], // Arabic Supplement
  [0x0900, 0x097f, 1.3], // Devanagari
  [0x0980, 0x09ff, 1.6], // Bengali
  [0x0a00, 0x0a7f, 3.3], // Gurmukhi
  [0x0a80, 0x0aff, 3.3], // Gujarati
  [0x0b00, 0x0b7f, 3.3], // Oriya
  [0x0b80, 0x0bff, 1.6], // Tamil
  [0x0c00, 0x0c7f, 3.3], // Telugu
  [0x0c80, 0x0cff, 3.3], // Kannada
  [0x0d00, 0x0d7f, 2.8], // Malayalam
  [0x0d80, 0x0dff, 3.3], // Sinhala
  [0x0e00, 0x0e7f, 0.8], // Thai
  [0x0e80, 0x0fff, 3.3], // Lao, Tibetan
  [0x1000, 0x109f, 3.3], // Myanmar
  [0x10a0, 0x10ff, 1.05], // Georgian
  [0x1100, 0x11ff, 1.2], // Hangul Jamo
  [0x1200, 0x139f, 3.3], // Ethiopic
  [0x1780, 0x17ff, 3.3], // Khmer
  [0x1e00, 0x1eff, 1.7], // Latin Extended Additional: Vietnamese
  [0xac00, 0xd7af, 1.2], // Hangul syllables
];

/** `SCRIPT_TOKENS` is sorted, so a character outside it costs a few comparisons. */
function scriptTokens(point: number): number | undefined {
  if (point < 0x0100) return undefined;
  let low = 0;
  let high = SCRIPT_TOKENS.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [first, last, tokens] = SCRIPT_TOKENS[middle]!;
    if (point < first) high = middle - 1;
    else if (point > last) low = middle + 1;
    else return tokens;
  }
  return undefined;
}

function isEmojiLike(point: number | undefined): boolean {
  if (point === undefined) return false;
  if (point > 0xffff) return true;
  if (point === 0xfe0e || point === 0xfe0f) return true;
  return EXTENDED_PICTOGRAPHIC.test(String.fromCodePoint(point));
}

/**
 * Approximates the tokenizer count for packing, prompt room, and the tok/s
 * display. CJK characters are counted at half a token and other characters at
 * a quarter of a token, which stays slightly above the measured PLaMo ratio;
 * a script the tokenizer spells out is counted by `SCRIPT_TOKENS`.
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  let spelled = 0;

  for (const character of text) {
    const dense = scriptTokens(character.codePointAt(0) ?? 0);
    if (dense !== undefined) {
      spelled += dense;
    } else if (CJK_CHARACTER.test(character)) {
      cjk += 1;
    } else if (!WHITESPACE.test(character)) {
      other += 1;
    }
  }

  return Math.max(1, Math.ceil(cjk / 2 + other / 4 + spelled));
}

const KANA = /[\u3040-\u30ff]/u;
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
/**
 * A Chinese character carries more than a Japanese one: Japanese spends kana on what Chinese
 * writes in characters. Text with characters and no kana is counted as Chinese.
 */
const HAN_WITHOUT_KANA_TOKENS = 0.85;

interface SourceCount {
  /** Letters, counted by what they say: the translation of these depends on its language. */
  letters: number;
  /** Digits, punctuation, symbols and emoji, which come back as they went in. */
  verbatim: number;
}

function countSource(text: string): SourceCount {
  const hanTokens = KANA.test(text) ? 0.5 : HAN_WITHOUT_KANA_TOKENS;
  let letters = 0;
  let verbatim = 0;

  // One streaming pass: `previous` is the last code point seen (whitespace
  // included, as before) and `offset` its UTF-16 start, so the next code
  // point is read lazily with `codePointAt` only where a branch needs it.
  let previous: number | undefined;
  let offset = 0;
  for (const character of text) {
    const point = character.codePointAt(0) ?? 0;
    const nextOffset = offset + character.length;
    // `\s` in ASCII is only TAB–CR and space; the rest is tested as before.
    const whitespace =
      point === 0x20 ||
      (point >= 0x09 && point <= 0x0d) ||
      (point > 0x7f && point <= 0xffff && WHITESPACE.test(character));
    if (!whitespace) {
      if (point > 0xffff) verbatim += BYTE_FALLBACK_TOKENS;
      else if (
        point === 0x200d &&
        (isEmojiLike(previous) || isEmojiLike(text.codePointAt(nextOffset)))
      ) {
        verbatim += BYTE_FALLBACK_TOKENS;
      } else if (point === 0xfe0f && isEmojiLike(previous)) verbatim += BYTE_FALLBACK_TOKENS;
      else if (
        nextOffset < text.length &&
        text.charCodeAt(nextOffset) === 0xfe0f &&
        isEmojiLike(point)
      ) {
        verbatim += BYTE_FALLBACK_TOKENS;
      } else if (point < 0x80) {
        // The ASCII digit and punctuation ranges, without the regexes. ASCII
        // is never Han, CJK or extended pictographic, so this is the same chain.
        if (point >= 0x30 && point <= 0x39) verbatim += DIGIT_TOKENS;
        else if (
          (point >= 0x21 && point <= 0x2f) ||
          (point >= 0x3a && point <= 0x40) ||
          (point >= 0x5b && point <= 0x60) ||
          (point >= 0x7b && point <= 0x7e)
        ) {
          verbatim += PUNCTUATION_TOKENS;
        } else letters += 0.25;
      } else if (HAN.test(character)) letters += hanTokens;
      else if (CJK_CHARACTER.test(character)) letters += 0.5;
      else if (EXTENDED_PICTOGRAPHIC.test(character)) verbatim += BMP_SYMBOL_TOKENS;
      else letters += 0.25;
    }
    previous = point;
    offset = nextOffset;
  }

  return { letters, verbatim };
}

/** Conservative count for completion `max_tokens`, not for packing or tok/s. */
export function budgetTokens(text: string): number {
  const { letters, verbatim } = countSource(text);
  return Math.max(1, Math.ceil(letters + verbatim));
}

const PLACEHOLDER_TAG = /<\/?i\d+>/gu;

/**
 * Room for writing the DOM placeholder tags (`<i1>` … `</i1>`) back. The model spells a tag
 * out in more tokens than the tokenizer counts for it in the source, so a line of links ran
 * past twice its source count, and a completion that reaches `max_tokens` is thrown away and
 * generated again with four times the budget. On a saved Hacker News front page that
 * happened to 27 of 32 requests. One token per tag character is the most a tag can take.
 */
function placeholderTagTokens(text: string): number {
  let tokens = 0;
  for (const tag of text.matchAll(PLACEHOLDER_TAG)) tokens += tag[0].length;
  return tokens;
}

/**
 * Output tokens the model needs for one counted letter token, by target language.
 *
 * A letter is counted by what it says and not by its script: a quarter for a letter of any
 * alphabet, a half for kana and Hangul. How many tokens the translation of that takes depends
 * on the language it is written in. Japanese needed 0.9 tokens per counted token and never
 * more than 1.2, which is what the factor of two was chosen on. Russian needed 2.8 and Thai
 * 2.6, so every paragraph ran into `max_tokens` and was generated a second time. Telugu
 * needed 12, more than the retry's four times, and its paragraphs stayed untranslated.
 *
 * Each factor is the largest need of a paragraph in the measurement with a quarter on top,
 * rounded up to a half: the article "Earth" of the English and of the Japanese Wikipedia,
 * twelve paragraphs each, into every language the model translates.
 */
const OUTPUT_FACTOR_HEADROOM = 1.25;
const DEFAULT_OUTPUT_FACTOR = 2;
const UNLISTED_OUTPUT_FACTOR = 4;
const OUTPUT_FACTORS: Readonly<Record<string, number>> = {
  ja: DEFAULT_OUTPUT_FACTOR,
  'ja-easy': DEFAULT_OUTPUT_FACTOR,
  en: DEFAULT_OUTPUT_FACTOR,
  'zh-hans': 2.5,
  'zh-hant': 2.5,
  ca: 3,
  de: 3,
  es: 3,
  fr: 3,
  id: 3,
  it: 3,
  ko: 3,
  nl: 3,
  ceb: 3.5,
  et: 3.5,
  eu: 3.5,
  hr: 3.5,
  jv: 3.5,
  ms: 3.5,
  sl: 3.5,
  sr: 3.5,
  tl: 3.5,
  uz: 3.5,
  hu: 4,
  lt: 4,
  lv: 4,
  pl: 4,
  sk: 4,
  sw: 4,
  az: 4.5,
  vi: 4.5,
  ar: 5,
  th: 5,
  be: 5.5,
  bg: 5.5,
  ru: 5.5,
  he: 6,
  fa: 6.5,
  kk: 7,
  ka: 7.5,
  hi: 8.5,
  hy: 8.5,
  ne: 8.5,
  ur: 8.5,
  mr: 11,
  bn: 12,
  ta: 14,
  pa: 20.5,
  gu: 21.5,
  ml: 21.5,
  si: 22.5,
  te: 22.5,
  km: 26.5,
  my: 28.5,
};

function outputFactor(tgt: string | undefined): number {
  if (tgt === undefined) return DEFAULT_OUTPUT_FACTOR;
  return OUTPUT_FACTORS[tgt.trim().toLowerCase()] ?? UNLISTED_OUTPUT_FACTOR;
}

/**
 * Completion `max_tokens` from a conservative count of the source. Byte-fallback
 * sequences (subdivision flags, family emoji) need far more room than
 * {@link estimateTokens}; the prompt/available side keeps the lighter count.
 *
 * `counted` is a real tokenizer count of the source, when the runtime has one. `tgt` is the
 * language the model writes, as the prompt names it: only the letters grow with it, a number
 * or an emoji takes the same tokens in every language.
 */
export function completionTokenBudget(text: string, counted?: number, tgt?: string): number {
  const factor = outputFactor(tgt);
  const tags = placeholderTagTokens(text);
  if (counted !== undefined) return Math.max(32, Math.ceil(counted * factor) + 16) + tags;
  const { letters, verbatim } = countSource(text);
  const source = Math.max(1, Math.ceil(letters + verbatim));
  const more = Math.ceil(letters * (factor - DEFAULT_OUTPUT_FACTOR));
  return Math.max(32, source * DEFAULT_OUTPUT_FACTOR + more + 16) + tags;
}

/**
 * Tokens the translation is likely to need at most: the budget without its headroom, and
 * without the placeholder tags, which a caller cannot cut a text shorter to save. A request
 * whose translation cannot fit in what the prompt leaves of the context is cut into smaller
 * pieces before it is sent, instead of being generated until the context is full.
 */
export function expectedCompletionTokens(text: string, tgt?: string): number {
  const { letters, verbatim } = countSource(text.replace(PLACEHOLDER_TAG, ''));
  return Math.ceil(verbatim + (letters * outputFactor(tgt)) / OUTPUT_FACTOR_HEADROOM);
}
