import { inferLanguage } from '@/dom/detect';
import type { TargetLanguage } from './languages';

const SAMPLE_CHARS = 600;

const ENGLISH_WORDS: ReadonlySet<string> = new Set(
  (
    'the a an is are am was were be been i you he she it we they this that these those ' +
    'my your our their of to and or but for with from on at by not do does did have has ' +
    'can will would should could what how why when where which who please thanks'
  ).split(' '),
);

/** Common words of other Latin-script languages that are not also common English words. */
const OTHER_LATIN_WORDS: ReadonlySet<string> = new Set(
  (
    'der das und ich nicht ist ein eine wir guten danke ' +
    'le les est et je vous nous pas bonjour merci ' +
    'el los que por una hola gracias usted ' +
    'il che sono ciao grazie buongiorno ' +
    'não obrigado você het een niet goedemorgen yang tidak selamat terima'
  ).split(' '),
);

/**
 * Characters that show up in ordinary Chinese and not in Japanese: the simplified forms,
 * and the pronouns and particles traditional Chinese writes in kanji.
 */
const CHINESE_ONLY =
  /[们这个吗呢吧很么说话还请谢对过时让给从车书东长门问间见现电买卖开关你您們這個嗎麼妳]/u;

/** A kana-less run longer than this, or punctuated like Chinese, is not read as Japanese. */
const MAX_HAN_ONLY_JAPANESE = 12;

function latinWords(sample: string): string[] {
  return sample.toLowerCase().match(/\p{Script=Latin}+/gu) ?? [];
}

function count(sample: string, pattern: RegExp): number {
  return sample.match(pattern)?.length ?? 0;
}

/**
 * True for input a reader would call Japanese, including a sentence full of product names
 * (`ReactのuseEffectについて`). `inferLanguage` counts Latin letters, which suits page blocks
 * but leaves such a sentence undecided, so this counts Latin words instead.
 */
export function looksJapanese(text: string): boolean {
  const sample = text.slice(0, SAMPLE_CHARS);
  const kana = count(sample, /[ぁ-ゖァ-ヺｦ-ﾝ]/gu);
  const han = count(sample, /\p{Script=Han}/gu);
  const words = latinWords(sample);
  if (count(sample, /\p{Script=Hangul}/gu) > kana + han) return false;
  if (kana > 0) {
    // An English sentence that quotes some Japanese needs more Japanese to flip.
    const weight = words.some((word) => ENGLISH_WORDS.has(word)) ? 2 : 1;
    return kana + han >= words.length * weight;
  }
  // Kanji alone is shared with Chinese; a short label such as `東京都` is read as Japanese.
  return (
    han > 0 &&
    han <= MAX_HAN_ONLY_JAPANESE &&
    words.length === 0 &&
    !CHINESE_ONLY.test(sample) &&
    !sample.includes('，')
  );
}

/**
 * True for Latin-script input that reads as English. A short phrase with no recognizable
 * word (`Hello`) counts when it is plain ASCII.
 */
export function looksEnglish(text: string): boolean {
  const sample = text.slice(0, SAMPLE_CHARS);
  const latin = count(sample, /\p{Script=Latin}/gu);
  if (latin === 0 || latin <= count(sample, /\p{L}/gu) - latin) return false;
  const words = latinWords(sample);
  const english = words.filter((word) => ENGLISH_WORDS.has(word)).length;
  const other = words.filter((word) => OTHER_LATIN_WORDS.has(word)).length;
  if (english > other) return true;
  return other === 0 && words.every((word) => /^[a-z]+$/u.test(word));
}

/** The language of typed input, or null when the script does not say. */
export function detectInputLanguage(text: string): string | null {
  if (looksJapanese(text)) return 'ja';
  if (looksEnglish(text)) return 'en';
  return inferLanguage(text);
}

/**
 * The other half of the pair a request can flip to. Japanese is one side; the reader's
 * saved target (or English, when that target is already Japanese) is the other.
 */
export function composePairOther(
  current: TargetLanguage,
  preferred: TargetLanguage,
): TargetLanguage {
  if (current === 'ja') return preferred === 'ja' ? 'en' : preferred;
  return 'ja';
}
