import {
  canonicalLanguage,
  DEFAULT_TARGET_LANGUAGE,
  isLanguageCode,
  isPlamoOnlyTarget,
  JA_EASY_TARGET,
  type LanguageCode,
} from '@sakutto/core/shared/languages';

export {
  canonicalLanguage,
  DEFAULT_TARGET_LANGUAGE,
  isCjkTarget,
  isLanguageCode,
  isPlamoOnlyTarget,
  JA_EASY_TARGET,
  plamoPromptTargetLanguage,
  SUPPORTED_LANGUAGES,
  type LanguageCode,
} from '@sakutto/core/shared/languages';

export const CHROME_ONLY_LANGUAGES = [
  'cs',
  'da',
  'el',
  'fi',
  'kn',
  'no',
  'pt',
  'ro',
  'sv',
  'tr',
  'uk',
] as const;

const CHROME_SHARED_LANGUAGES = [
  'ja',
  'en',
  'zh-hans',
  'zh-hant',
  'ko',
  'ar',
  'bg',
  'bn',
  'de',
  'es',
  'fr',
  'he',
  'hi',
  'hr',
  'hu',
  'id',
  'it',
  'lt',
  'mr',
  'nl',
  'pl',
  'ru',
  'sk',
  'sl',
  'ta',
  'te',
  'th',
  'vi',
] as const satisfies readonly LanguageCode[];

export const CHROME_SUPPORTED_LANGUAGES = [
  ...CHROME_SHARED_LANGUAGES,
  ...CHROME_ONLY_LANGUAGES,
] as const;

const CHROME_SET: ReadonlySet<string> = new Set(CHROME_SUPPORTED_LANGUAGES);
const CHROME_ONLY_SET: ReadonlySet<string> = new Set(CHROME_ONLY_LANGUAGES);

const displayNamesCache = new Map<string, Intl.DisplayNames>();

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replaceAll('_', '-');
}

function baseTag(tag: string): string {
  return normalizeTag(tag).split('-')[0] ?? '';
}

/**
 * Resolves a tag to a code the built-in translator accepts, including the Chrome-only
 * languages that the on-device model does not support.
 */
export function canonicalChromeLanguage(tag: string): string | null {
  if (isPlamoOnlyTarget(tag)) return null;

  const canonical = canonicalLanguage(tag);
  if (canonical !== null && CHROME_SET.has(canonical)) return canonical;

  const base = baseTag(tag);
  return CHROME_SET.has(base) ? base : null;
}

export function isChromeLanguage(value: unknown): boolean {
  return typeof value === 'string' && canonicalChromeLanguage(value) !== null;
}

export function isChromeOnlyLanguage(value: string): boolean {
  const canonical = canonicalChromeLanguage(value);
  return canonical !== null && CHROME_ONLY_SET.has(canonical);
}

export function toChromeLanguage(code: string): string {
  const normalized = canonicalChromeLanguage(code) ?? normalizeTag(code);
  if (normalized === 'zh-hans') return 'zh';
  if (normalized === 'zh-hant') return 'zh-Hant';
  return normalized;
}

export function fromChromeLanguage(tag: string): string {
  return canonicalChromeLanguage(tag) ?? normalizeTag(tag);
}

function getDisplayNames(locale: string): Intl.DisplayNames | null {
  const key = locale.trim().toLowerCase() || 'en';
  const cached = displayNamesCache.get(key);
  if (cached) return cached;

  try {
    const names = new Intl.DisplayNames([key], { type: 'language', fallback: 'code' });
    displayNamesCache.set(key, names);
    return names;
  } catch {
    return null;
  }
}

export type TargetLanguage =
  LanguageCode | (typeof CHROME_ONLY_LANGUAGES)[number] | typeof JA_EASY_TARGET;

/** A translation target the page can request: a PLaMo language, or a Chrome-only one. */
export function isTargetLanguage(value: unknown): value is TargetLanguage {
  return (
    typeof value === 'string' &&
    (isLanguageCode(value) || CHROME_ONLY_SET.has(value) || isPlamoOnlyTarget(value))
  );
}

export function resolveTargetLanguage(
  uiLanguage: string,
  fallback: LanguageCode = DEFAULT_TARGET_LANGUAGE,
): LanguageCode {
  return canonicalLanguage(uiLanguage) ?? fallback;
}

/**
 * When the page is already in the preferred language, pick the other side of the
 * main pair so the first translation is not a no-op. An explicit site choice wins.
 */
export function chooseTargetLanguage(
  pageLanguage: string | null,
  preferred: string,
  explicit: boolean,
): TargetLanguage {
  const plamoOnly = isPlamoOnlyTarget(preferred);
  const target: TargetLanguage = plamoOnly
    ? JA_EASY_TARGET
    : (canonicalLanguage(preferred) ?? DEFAULT_TARGET_LANGUAGE);
  if (explicit) return target;
  const page = pageLanguage ? canonicalLanguage(pageLanguage) : null;
  // Easy Japanese is a different style, so even a Japanese page needs this target.
  if (!page || plamoOnly || page !== target) return target;
  return target === 'ja' ? 'en' : 'ja';
}

/**
 * The language shown for a page. An explicit site choice is kept, including a
 * Chrome-only language. Otherwise the page is never translated into itself.
 */
export function resolvePageTarget(
  pageLanguage: string | null,
  preferred: string,
  explicit: boolean,
): string {
  if (explicit && isTargetLanguage(preferred)) return preferred;
  return chooseTargetLanguage(pageLanguage, preferred, false);
}

/**
 * The target a page should use. The saved global language is the default. A per-site
 * language is used only when that site actually stores one.
 */
export function effectivePageTarget(
  globalTarget: string,
  siteTarget: string | undefined,
): TargetLanguage {
  if (isTargetLanguage(siteTarget)) return siteTarget;
  return isTargetLanguage(globalTarget) ? globalTarget : DEFAULT_TARGET_LANGUAGE;
}

export function displayLanguage(tag: string, uiLanguage: string): string {
  const normalized = tag.trim();
  if (normalized.length === 0) return '';

  try {
    return getDisplayNames(uiLanguage)?.of(normalized) ?? normalized;
  } catch {
    return normalized;
  }
}
