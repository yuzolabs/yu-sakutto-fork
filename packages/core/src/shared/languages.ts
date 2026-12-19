export const SUPPORTED_LANGUAGES = [
  'ja',
  'en',
  'zh-hans',
  'zh-hant',
  'ko',
  'ar',
  'az',
  'be',
  'bg',
  'bn',
  'ca',
  'ceb',
  'de',
  'es',
  'et',
  'eu',
  'fa',
  'fr',
  'gu',
  'he',
  'hi',
  'hr',
  'hu',
  'hy',
  'id',
  'it',
  'jv',
  'ka',
  'kk',
  'km',
  'lt',
  'lv',
  'ml',
  'mr',
  'ms',
  'my',
  'ne',
  'nl',
  'pa',
  'pl',
  'ru',
  'si',
  'sk',
  'sl',
  'sr',
  'sw',
  'ta',
  'te',
  'th',
  'tl',
  'ur',
  'uz',
  'vi',
] as const;

export type LanguageCode = (typeof SUPPORTED_LANGUAGES)[number];
export const DEFAULT_TARGET_LANGUAGE: LanguageCode = 'en';
const SUPPORTED_SET: ReadonlySet<string> = new Set(SUPPORTED_LANGUAGES);
export const JA_EASY_TARGET = 'ja-easy' as const;
const PLAMO_ONLY_SET: ReadonlySet<string> = new Set([JA_EASY_TARGET]);
const NON_SPACE_DELIMITED_BASES: ReadonlySet<string> = new Set(['ja', 'zh', 'th']);

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replaceAll('_', '-');
}

function baseTag(tag: string): string {
  return normalizeTag(tag).split('-')[0] ?? '';
}

export function isCjkTarget(value: string | null | undefined): boolean {
  return NON_SPACE_DELIMITED_BASES.has(baseTag(value ?? ''));
}

/** Reduces a language tag to one of the model's supported codes. */
export function canonicalLanguage(tag: string): LanguageCode | null {
  const normalized = normalizeTag(tag);
  if (normalized.length === 0) return null;
  const [base, ...subtags] = normalized.split('-');
  if (base === 'zh') {
    if (
      subtags.includes('hant') ||
      subtags.includes('tw') ||
      subtags.includes('hk') ||
      subtags.includes('mo')
    ) {
      return 'zh-hant';
    }
    return 'zh-hans';
  }
  if (base === 'sr' && subtags.includes('latn')) return 'sr';
  return base !== undefined && SUPPORTED_SET.has(base) ? (base as LanguageCode) : null;
}

export function isLanguageCode(value: unknown): value is LanguageCode {
  return typeof value === 'string' && SUPPORTED_SET.has(value);
}

export function isPlamoOnlyTarget(value: string): boolean {
  return PLAMO_ONLY_SET.has(normalizeTag(value));
}

export function plamoPromptTargetLanguage(tgt: string): string {
  if (isPlamoOnlyTarget(tgt)) return JA_EASY_TARGET;
  return canonicalLanguage(tgt) ?? '';
}
