import { canonicalLanguage } from '@/shared/languages';
import { contradictsScript, inferLanguage } from '@/dom/detect';
import type { LayoutBlock } from './layout';

const ENGLISH_WORD =
  /\b(?:the|and|of|to|in|for|with|that|this|from|are|was|were|have|has|not|but|as|on|by|an|or|be|at|it|is)\b/giu;

/**
 * Language of a PDF block, as far as a script heuristic can tell.
 *
 * CJK and other non-Latin scripts use the same detector the page translator uses. Latin text
 * is English when it carries English function words; other Latin languages are left
 * undecided so a French page can still be translated into English.
 */
export function pdfBlockLanguage(text: string): string | null {
  const inferred = inferLanguage(text);
  if (inferred) return inferred;
  if (looksLikeEnglish(text)) return 'en';
  return null;
}

export function pdfPageLanguage(blocks: readonly LayoutBlock[]): string | null {
  const counts = new Map<string, number>();
  for (const block of blocks) {
    if (block.role !== 'prose' && block.role !== 'heading' && block.role !== 'caption') continue;
    const language = pdfBlockLanguage(block.text);
    if (!language) continue;
    counts.set(language, (counts.get(language) ?? 0) + Math.max(1, block.text.length));
  }
  let best: string | null = null;
  let score = 0;
  for (const [language, count] of counts) {
    if (count > score) {
      score = count;
      best = language;
    }
  }
  return best;
}

import { hasTranslatableProse } from './prose-detect';

export { hasSourceProse, hasTranslatableProse } from './prose-detect';

function normalizedText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/**
 * Languages written with Latin letters. `pdfBlockLanguage` can only say "English" for a
 * Latin run, so comparing an English-looking output with an English-looking source would
 * reject a correct German or French translation. For these targets the reliable echo test is
 * the text itself: identical, or opening with the same long prefix.
 */
const LATIN_SCRIPT_LANGUAGES: ReadonlySet<string> = new Set([
  'az',
  'ca',
  'ceb',
  'de',
  'en',
  'es',
  'et',
  'eu',
  'fr',
  'hr',
  'hu',
  'id',
  'it',
  'jv',
  'lt',
  'lv',
  'ms',
  'nl',
  'pl',
  'sk',
  'sl',
  'sw',
  'tl',
  'uz',
  'vi',
]);

function isLatinScriptTarget(language: string | null): boolean {
  return language !== null && LATIN_SCRIPT_LANGUAGES.has(language);
}

const QUOTED_REFERENCE_START = /^\[(\d+)\]\s+([^"“”「」]+?)[,、]\s*(["“「])/u;
const TITLE_QUOTE_PAIRS = new Map([
  ['"', '"'],
  ['“', '”'],
  ['「', '」'],
]);
const SURNAME = String.raw`\p{Sk}*\p{Lu}[\p{L}\p{M}\p{Pd}\p{Sk}'’]*`;
const AUTHOR_NAME = new RegExp(
  String.raw`^(?:\p{Sk}*\p{L}\.(?:\p{Pd}\p{Lu}\.)*\s*){1,5}(?:\p{Ll}+\s+){0,3}${SURNAME}(?:\s+(?:\p{Ll}+\s+){0,3}${SURNAME}){0,4}$`,
  'u',
);
const BIBLIOGRAPHIC_DETAIL = /\b(?:vol|no|pp?)\.|\b(?:doi|arxiv):/iu;
const REFERENCE_YEAR = /(?:^|[,、;]\s*)(?:in\s+)?(?:[A-Z][a-z]{2,8}\.\s+)?(?:18|19|20|21)\d{2}\b/u;

function hasReferenceAuthors(text: string): boolean {
  const authors = text
    .trim()
    .replace(/(?<=\p{L})-\s+(?=\p{Ll})/gu, '-')
    .replace(/\s+(?=\p{Sk}+\p{Ll})/gu, '')
    .replace(/(?:,\s*|\s+)et al\.$/u, '');
  if (/^\p{Pd}{2,}$/u.test(authors)) return true; // Repeated authors in a numbered bibliography.
  return authors
    .split(/\s*,\s*(?:and\s+)?|\s+and\s+/u)
    .every((author) => AUTHOR_NAME.test(author.trim()));
}

function isReferenceTitleEnd(text: string, end: number): boolean {
  const suffix = text.slice(end + 1);
  const following = suffix.trimStart();
  const hasSeparator = /[,、]/u.test(text[end - 1] ?? '') || /^[,、]/u.test(following);
  // Without a comma, require whitespace and an unquoted venue. An inner straight quote
  // still has the outer closer ahead of it, even if its following text looks like a venue.
  if (!hasSeparator && (!/^\s/u.test(suffix) || /["“”「」]/u.test(following))) return false;
  const metadata = following.replace(/^[,、]\s*/u, '');
  return (
    /^(?:[\p{Lu}\p{N}]|in\s+[\p{Lu}\p{N}]|arXiv\b|doi:)/u.test(metadata) &&
    (BIBLIOGRAPHIC_DETAIL.test(metadata) || REFERENCE_YEAR.test(metadata))
  );
}

interface QuotedReferenceTitle {
  number: string;
  title: string;
  before: string;
  after: string;
}

/** Splits comma-delimited references such as IEEE entries, retaining their typography. */
export function splitQuotedReferenceTitle(
  text: string,
  verifiedNumber?: string,
): QuotedReferenceTitle | null {
  const match = QUOTED_REFERENCE_START.exec(text);
  const number = match?.[1];
  const authors = match?.[2];
  const opening = match?.[3];
  if (!match || !number || !authors || !opening) return null;
  // Once the source is verified, math placeholders may replace characters in the authors.
  if (verifiedNumber === undefined ? !hasReferenceAuthors(authors) : number !== verifiedNumber)
    return null;
  const closing = TITLE_QUOTE_PAIRS.get(opening);
  if (!closing) return null;
  const startQuote = match[0].length;
  let depth = 1;
  let straightQuotes = 0;
  let end = startQuote;
  for (; end < text.length; end++) {
    const char = text[end];
    if (opening === closing) {
      if (char !== closing) continue;
      straightQuotes++;
      // An outer closer has an even number of inner quotes before it and precedes the venue.
      if (straightQuotes % 2 === 1 && isReferenceTitleEnd(text, end)) break;
    } else {
      if (char === opening) depth++;
      if (char === closing && --depth === 0) break;
    }
  }
  if (end === text.length || !isReferenceTitleEnd(text, end)) return null;
  const quoted = text.slice(startQuote, end);
  const title = quoted.replace(/[,、]\s*$/u, '').trim();
  if (!title) return null;
  const start = startQuote + quoted.indexOf(title);
  return { number, title, before: text.slice(0, start), after: text.slice(start + title.length) };
}

/** Removes a pair the model added around the entire title. The reference supplies its own pair. */
function removeEnclosingTitleQuotes(translation: string): string {
  const opening = translation[0];
  const closing = opening === undefined ? undefined : TITLE_QUOTE_PAIRS.get(opening);
  if (!closing || translation.length < 2 || !translation.endsWith(closing)) return translation;
  const inside = translation.slice(1, -1);
  // Straight quotes have no direction. Inner straight quotes make the outer pair ambiguous.
  if (opening === closing) return inside.includes(opening) ? translation : inside.trim();

  let depth = 1;
  for (const character of inside) {
    if (character === opening) depth += 1;
    if (character === closing) depth -= 1;
    if (depth === 0) return translation;
  }
  return depth === 1 ? inside.trim() : translation;
}

/** The source supplies the delimiter after its title; preserve meaningful title punctuation. */
export function unwrapReferenceTitle(translation: string, sourceTitle: string): string {
  let title = translation.trim().replace(/(["”」])[,、，.。]+$/u, '$1');
  title = removeEnclosingTitleQuotes(title)
    .replace(/[,、，]+$/u, '')
    .trimEnd();
  if (/[.。…]$/u.test(sourceTitle) || /\p{L}\.\p{L}\.$/u.test(title)) return title;
  return title.replace(/(?<!\.)[.。]$/u, '').trimEnd();
}

/** A reference's authors and venue can stay in English when its quoted title is translated. */
function echoTextPair(source: string, output: string): [string, string] {
  const from = splitQuotedReferenceTitle(source);
  if (!from) return [source, output];
  const end = output.length - from.after.length;
  // The session reuses the original metadata and quotes. Those boundaries also work when
  // the translated title itself contains the same quote character.
  if (end >= from.before.length && output.startsWith(from.before) && output.endsWith(from.after)) {
    return [from.title, output.slice(from.before.length, end).trim()];
  }
  const to = splitQuotedReferenceTitle(output);
  if (!to || from.number !== to.number) return [source, output];
  return [from.title, to.title];
}

function sameOrSharedOpening(source: string, output: string): boolean {
  if (output.length > 0 && output === source) return true;
  if (source.length >= 32 && output.length >= 32) {
    const prefix = source.slice(0, 48);
    if (output.startsWith(prefix)) return true;
  }
  return false;
}

/** True when the translated text is unchanged or starts with the same long opening. */
export function translationRepeatsSource(source: string, output: string): boolean {
  return sameOrSharedOpening(...echoTextPair(normalizedText(source), normalizedText(output)));
}

/**
 * True when a prose output stayed in the source language, without needing the requested
 * target. The cache uses this to refuse to store an echo even though it sees only a segment.
 */
export function translationStaysInSourceLanguage(
  source: string,
  output: string,
  target = '',
): boolean {
  const trimmedOut = normalizedText(output);
  const trimmedSrc = normalizedText(source);
  if (!hasTranslatableProse(trimmedSrc)) return false;
  const [from, to] = echoTextPair(trimmedSrc, trimmedOut);
  if (to.length === 0 || sameOrSharedOpening(from, to)) return true;
  const canonicalTarget = canonicalLanguage(target);
  if (isLatinScriptTarget(canonicalTarget)) return false;
  const outLang = pdfBlockLanguage(to);
  const srcLang = pdfBlockLanguage(from);
  return outLang !== null && srcLang !== null && outLang === srcLang;
}

/**
 * True when the model output is still the source (or the same language as the source) while
 * the reader asked for another language. Only real prose counts: a short label that comes
 * back unchanged is intentionally kept by the session, not a failed translation.
 */
export function translationEchoesSource(source: string, output: string, target: string): boolean {
  const canonicalTarget = canonicalLanguage(target);
  if (!canonicalTarget) return false;
  const trimmedOut = normalizedText(output);
  const trimmedSrc = normalizedText(source);
  // The bench fake engine prefixes every translated segment so fixtures can see that work ran.
  // Outside that build the prefix is ordinary source text and must not buy an exemption.
  const fakePrefix = `§${canonicalTarget}§`;
  if (__SAKUTTO_FAKE_ENGINE__ && trimmedOut.startsWith(fakePrefix)) return false;
  // A label, a number, a header or a formula cannot be an echo of prose. Treating it as one
  // failed a row of table numbers and retried it forever. A CJK sentence counts as prose here
  // because the Latin word counter undercounts it; a two- or three-glyph label still falls
  // under the CJK sentence threshold and stays exempt.
  if (!hasTranslatableProse(trimmedSrc)) return false;
  const [from, to] = echoTextPair(trimmedSrc, trimmedOut);
  if (__SAKUTTO_FAKE_ENGINE__ && to.startsWith(fakePrefix)) return false;
  if (to.length === 0) return true;
  // Latin targets cannot be compared by script: a correct German translation may still look
  // English to the heuristic. Only the text itself can prove that nothing was translated.
  if (isLatinScriptTarget(canonicalTarget)) {
    return sameOrSharedOpening(from, to);
  }
  if (sameOrSharedOpening(from, to)) return true;
  const outLang = pdfBlockLanguage(to);
  const srcLang = pdfBlockLanguage(from);
  if (outLang !== null && srcLang !== null && outLang === srcLang && outLang !== canonicalTarget) {
    return true;
  }
  return false;
}

/** True when this block is already in the language the reader asked for. */
export function isSameLanguage(text: string, target: string, pageLanguage: string | null): boolean {
  const canonicalTarget = canonicalLanguage(target);
  if (!canonicalTarget) return false;
  const own = pdfBlockLanguage(text);
  if (own !== null) return own === canonicalTarget;
  // Short English labels (`Data quality`, `Table 2`) inherit an English page. They must still
  // be translated into another language: `contradictsScript` needs 24 letters, so without this
  // they would follow the page and be marked done.
  if (pageLanguage === 'en' && isShortLatinLabel(text)) return canonicalTarget === 'en';
  // A Latin paragraph on a page whose running header is Japanese is still English. The page
  // language is a hint for short labels, not a licence to skip the body and mark it done.
  if (pageLanguage !== null && contradictsScript(pageLanguage, text)) return false;
  return pageLanguage !== null && pageLanguage === canonicalTarget;
}

/** A brief Latin caption or table tag, too short for `looksLikeEnglish`. */
function isShortLatinLabel(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length >= 24) return false;
  let latin = 0;
  for (const character of trimmed) {
    const code = character.codePointAt(0) ?? 0;
    if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) latin += 1;
    else if (code > 0x7f && /\p{L}/u.test(character)) return false;
  }
  return latin > 0;
}

function looksLikeEnglish(text: string): boolean {
  let latin = 0;
  let letters = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
      latin += 1;
      letters += 1;
    } else if (code > 0x7f && /\p{L}/u.test(character)) {
      letters += 1;
    }
  }
  if (letters < 24 || latin * 2 < letters) return false;
  const hits = text.match(ENGLISH_WORD)?.length ?? 0;
  return hits >= 3;
}
