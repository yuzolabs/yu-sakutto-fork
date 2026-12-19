export const DEFAULT_SENTENCE_THRESHOLD = 250;
export const DEFAULT_MAX_CHUNK_CHARS = 450;
/**
 * About 150 source tokens of English: a full paragraph of most articles. Larger pieces keep
 * more context but hold the first token back by their whole prefill, which on the CPU
 * runtime costs nearly as much per token as decoding does.
 */
export const DEFAULT_PIECE_CHARS = 600;

const NO_SPACE_TARGETS: ReadonlySet<string> = new Set([
  'ja',
  'ja-easy',
  'zh-hans',
  'zh-hant',
  'th',
]);

const TERMINATORS: ReadonlySet<string> = new Set(['.', '!', '?', '。', '！', '？', '…']);
const CLOSERS: ReadonlySet<string> = new Set([
  '"',
  "'",
  '”',
  '’',
  ')',
  ']',
  '}',
  '）',
  '］',
  '」',
  '』',
  '】',
  '〕',
  '〉',
  '》',
]);

/**
 * Inline tags the DOM wire may send as placeholders. Other HTML-looking text is source text,
 * not structure: a selection or code sample can contain a cut-off `<div>` and must not freeze
 * splitting behind it. Plaintext callers bypass even these names because their tags are never
 * wire placeholders.
 */
const PLACEHOLDER_TAG_NAME = String.raw`i\d+|b|i|u|s|span|strong|small|sub|sup`;
const PLACEHOLDER_TAG_SOURCE = `<(\\/?)(${PLACEHOLDER_TAG_NAME})>`;
const PLACEHOLDER_TAG_EXACT = new RegExp(`^${PLACEHOLDER_TAG_SOURCE}$`);
const HTML_LIKE_TAG_EXACT = /^<\/?[A-Za-z][\w-]*\d*>$/u;

function placeholderTagPattern(): RegExp {
  return new RegExp(PLACEHOLDER_TAG_SOURCE, 'g');
}

/** Tag offsets that form a balanced nested pair in this exact text. */
function structuralTagOffsets(text: string): ReadonlySet<number> {
  const offsets = new Set<number>();
  const stack: Array<{ name: string; start: number }> = [];
  for (const match of text.matchAll(placeholderTagPattern())) {
    if (match.index === undefined) continue;
    const name = match[2];
    if (!name) continue;
    if (match[1] !== '/') {
      stack.push({ name, start: match.index });
      continue;
    }
    let openIndex = -1;
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      if (stack[index]?.name === name) {
        openIndex = index;
        break;
      }
    }
    if (openIndex === -1) continue;
    const open = stack[openIndex];
    if (!open) continue;
    // Tags above the matching opener cannot nest correctly. Treat them as source-text noise
    // instead of letting one unmatched inline example hide the real pair around it.
    stack.length = openIndex;
    offsets.add(open.start);
    offsets.add(match.index);
  }
  return offsets;
}

const ABBREVIATIONS: ReadonlySet<string> = new Set([
  'approx',
  'corp',
  'dept',
  'dr',
  'e.g',
  'est',
  'etc',
  'fig',
  'i.e',
  'inc',
  'jr',
  'ltd',
  'mr',
  'mrs',
  'ms',
  'no',
  'prof',
  'sr',
  'st',
  'u.k',
  'u.s',
  'vol',
  'vs',
]);

interface TextRange {
  start: number;
  end: number;
}

export interface SentenceSplitOptions {
  sentenceThreshold?: number;
  maxChunkChars?: number;
}

function findProtectedRanges(text: string, protectPlaceholderTags = true): TextRange[] {
  const ranges: TextRange[] = [];

  const patterns = [
    /(?:https?:\/\/|www\.)[^\s<>"'）)】」』]+/giu,
    // Try an email once per run, even in paragraphs written without spaces.
    /(?<=^|[\s<>()"'])[^\s<>()"']+@[^\s<>()"']+\.[a-z]{2,}/giu,
    ...(protectPlaceholderTags ? [placeholderTagPattern()] : []),
  ];

  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (match.index === undefined) continue;
      ranges.push({ start: match.index, end: match.index + match[0].length });
    }
  }

  return ranges.sort((a, b) => a.start - b.start);
}

function insideRange(ranges: readonly TextRange[], index: number): boolean {
  return ranges.some((range) => index >= range.start && index < range.end);
}

function isAsciiWordCharacter(character: string): boolean {
  return /[A-Za-z0-9_]/u.test(character);
}

function isAbbreviation(text: string, periodIndex: number): boolean {
  let start = periodIndex;

  while (start > 0 && /[A-Za-z.&]/.test(text[start - 1] ?? '')) start -= 1;
  const word = text
    .slice(start, periodIndex)
    .toLowerCase()
    .replace(/^[("\u2018\u201c]+/u, '');

  return word.length > 0 && (ABBREVIATIONS.has(word) || /^[a-z]$/u.test(word));
}

function isCjkTerminator(character: string): boolean {
  return character !== '.' && character !== '!' && character !== '?';
}

export interface SentenceSpan {
  /** First UTF-16 index of the trimmed sentence in the source string. */
  start: number;
  /** End UTF-16 index, just past the terminator and any closing punctuation. */
  end: number;
  text: string;
}

function pushTrimmedRange(ranges: TextRange[], text: string, start: number, end: number): void {
  let first = start;
  let last = end;
  while (first < last && /\s/u.test(text[first] ?? '')) first += 1;
  while (last > first && /\s/u.test(text[last - 1] ?? '')) last -= 1;
  if (last > first) ranges.push({ start: first, end: last });
}

function rawSentenceRanges(text: string, ranges: readonly TextRange[]): TextRange[] {
  const sentences: TextRange[] = [];
  let start = 0;
  let index = 0;

  while (index < text.length) {
    const character = text[index] ?? '';
    if (!TERMINATORS.has(character) || insideRange(ranges, index)) {
      index += 1;
      continue;
    }

    let end = index + 1;
    while (end < text.length && TERMINATORS.has(text[end] ?? '')) end += 1;
    while (end < text.length && CLOSERS.has(text[end] ?? '')) end += 1;

    const next = text[end];
    const followedBySpace = next === undefined || /\s/u.test(next);
    const cjkBreak =
      isCjkTerminator(character) && next !== undefined && !isAsciiWordCharacter(next);
    if (!followedBySpace && !cjkBreak) {
      index = end;
      continue;
    }

    if (character === '.' && isAbbreviation(text, index)) {
      index = end;
      continue;
    }

    const before = text[index - 1] ?? '';
    if (character === '.' && /\d/u.test(before) && next !== undefined && /\d/u.test(next)) {
      index = end;
      continue;
    }

    pushTrimmedRange(sentences, text, start, end);
    start = end;
    index = end;
  }

  pushTrimmedRange(sentences, text, start, text.length);
  return sentences;
}

/**
 * Sentence ranges in `text`, for callers that need to map a source break onto the
 * corresponding translated sentence instead of translating line by line.
 */
export function sentenceSpans(text: string): SentenceSpan[] {
  return rawSentenceRanges(text, findProtectedRanges(text)).map((range) => ({
    ...range,
    text: text.slice(range.start, range.end),
  }));
}

/** Depth of balanced placeholder structure at each source offset. */
function structuralDepthAt(text: string): (offset: number) => number {
  const structural = structuralTagOffsets(text);
  const events: Array<{ offset: number; delta: number }> = [];
  for (const match of text.matchAll(placeholderTagPattern())) {
    if (match.index === undefined || !structural.has(match.index)) continue;
    events.push({ offset: match.index, delta: match[1] === '/' ? -1 : 1 });
  }
  return (offset) => {
    let depth = 0;
    for (const event of events) {
      if (event.offset >= offset) break;
      depth += event.delta;
    }
    return depth;
  };
}

function joinChunks(left: string, right: string): string {
  const needsSpace = !/[\s\u3000-\u303f\uff00-\uffef]$/u.test(left);
  return needsSpace ? `${left} ${right}` : `${left}${right}`;
}

function mergeUnbalanced(
  text: string,
  ranges: readonly TextRange[],
  protectPlaceholderTags = true,
): string[] {
  const depthAt = protectPlaceholderTags ? structuralDepthAt(text) : () => 0;
  const merged: string[] = [];
  let current = '';

  for (const range of ranges) {
    const chunk = text.slice(range.start, range.end);
    current = current.length > 0 ? joinChunks(current, chunk) : chunk;
    if (depthAt(range.end) === 0) {
      merged.push(current);
      current = '';
    }
  }

  if (current.length > 0) merged.push(current);
  return merged;
}

/**
 * A split inside CJK text or at whitespace. Used only inside one placeholder span whose
 * text alone is longer than a prompt; see `findSplitIndex`.
 */
const DEEP_BREAK = /\s|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;

function findSplitIndex(text: string, limit: number, protectPlaceholderTags = true): number {
  const structural = protectPlaceholderTags ? structuralTagOffsets(text) : new Set<number>();
  let depth = 0;
  let bestSpace = -1;
  let bestTag = -1;
  let bestSafe = -1;
  let deepBreak = -1;
  let index = 0;

  while (index < text.length) {
    if (text[index] === '<') {
      const end = text.indexOf('>', index + 1);
      if (end !== -1 && end > index + 1) {
        const tag = text.slice(index, end + 1);
        if (HTML_LIKE_TAG_EXACT.test(tag)) {
          if (protectPlaceholderTags && PLACEHOLDER_TAG_EXACT.test(tag) && structural.has(index)) {
            if (tag.startsWith('</')) {
              depth = Math.max(0, depth - 1);
            } else {
              if (depth === 0 && index <= limit && index > 0) bestTag = index;
              depth += 1;
            }
          }
          // Even when a tag-looking string is source text, its bytes form one token. Splitting
          // `<i0` from `>` would make a PDF math placeholder impossible to restore.
          index = end + 1;
          continue;
        }
      }
    }

    if (index <= limit && index > 0) {
      if (depth === 0) {
        bestSafe = index;
        if (/\s/u.test(text[index] ?? '')) bestSpace = index;
      } else if (DEEP_BREAK.test(text[index] ?? '')) {
        // One placeholder span can hold several paragraphs, far more than one prompt. A
        // split between its words (or between CJK characters) still translates the text;
        // the dangling tags of the two halves reunite when the pieces are joined again.
        deepBreak = index;
      }
    }
    index += 1;
  }

  if (bestSpace > 0) return bestSpace;
  if (bestTag > 0) return bestTag;
  if (deepBreak > 0) return deepBreak;
  return bestSafe;
}

function splitLongChunk(
  chunk: string,
  maxChunkChars: number,
  protectPlaceholderTags = true,
): string[] {
  if (chunk.length <= maxChunkChars) return [chunk];

  const pieces: string[] = [];
  let rest = chunk;

  while (rest.length > maxChunkChars) {
    const splitIndex = findSplitIndex(rest, maxChunkChars, protectPlaceholderTags);
    if (splitIndex <= 0) break;
    const piece = rest.slice(0, splitIndex).trim();
    if (piece.length > 0) pieces.push(piece);
    rest = rest.slice(splitIndex).trim();
  }

  if (rest.length > 0) pieces.push(rest);
  return pieces;
}

/**
 * Splits a paragraph that is longer than the sentence threshold. Placeholder tags are kept
 * inside one piece and hard splits happen only at tag depth zero, at a depth-zero tag
 * start, or between words inside one span that alone is longer than the chunk.
 */
export function splitForTranslation(text: string, options: SentenceSplitOptions = {}): string[] {
  const sentenceThreshold = options.sentenceThreshold ?? DEFAULT_SENTENCE_THRESHOLD;
  const maxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const trimmed = text.trim();

  if (trimmed.length === 0) return [];
  if (trimmed.length <= sentenceThreshold) return [trimmed];

  const ranges = findProtectedRanges(trimmed);
  const merged = mergeUnbalanced(trimmed, rawSentenceRanges(trimmed, ranges));
  return merged.flatMap((chunk) => splitLongChunk(chunk, maxChunkChars));
}

function chunkForTranslationMode(
  text: string,
  maxChars: number,
  protectPlaceholderTags: boolean,
): string[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const sentences = mergeUnbalanced(
    trimmed,
    rawSentenceRanges(trimmed, findProtectedRanges(trimmed, protectPlaceholderTags)),
    protectPlaceholderTags,
  );
  const pieces: string[] = [];
  let current = '';
  for (const sentence of sentences.flatMap((chunk) =>
    splitLongChunk(chunk, maxChars, protectPlaceholderTags),
  )) {
    const joined = current.length > 0 ? joinChunks(current, sentence) : sentence;
    if (current.length > 0 && joined.length > maxChars) {
      pieces.push(current);
      current = sentence;
      continue;
    }
    current = joined;
  }
  if (current.length > 0) pieces.push(current);
  return pieces;
}

/**
 * Splits text only when it is longer than one ordinary paragraph, and then into runs of whole
 * sentences rather than single sentences. Each piece becomes its own prompt, so the model
 * sees a sentence together with its neighbours, as it does when it translates a paragraph,
 * and no piece depends on the model echoing back a line structure.
 */
export function chunkForTranslation(text: string, maxChars = DEFAULT_PIECE_CHARS): string[] {
  return chunkForTranslationMode(text, maxChars, true);
}

/**
 * Splits text that cannot contain DOM wire placeholders, such as a user selection.
 * HTML-looking tags in that text are source characters, so even a balanced `<span>` in
 * a code sample must not stop an overlong piece from splitting.
 */
export function chunkPlainTextForTranslation(
  text: string,
  maxChars = DEFAULT_PIECE_CHARS,
): string[] {
  return chunkForTranslationMode(text, maxChars, false);
}

export function sentenceSeparator(tgt: string): string {
  return NO_SPACE_TARGETS.has(tgt.trim().toLowerCase()) ? '' : ' ';
}

/**
 * True when the text already ends on a sentence boundary, ignoring trailing closers
 * (`."`, `。」`). Caption buffers use this to wait for a finished phrase instead of
 * translating auto-captions word by word.
 */
export function hasSentenceTerminator(text: string): boolean {
  const trimmed = text.trimEnd();
  if (trimmed.length === 0) return false;
  let index = trimmed.length - 1;
  while (index >= 0 && CLOSERS.has(trimmed[index] ?? '')) index -= 1;
  return index >= 0 && TERMINATORS.has(trimmed[index] ?? '');
}

export function joinTranslatedSentences(parts: readonly string[], tgt: string): string {
  const cleaned = parts.map((part) => part.trim()).filter((part) => part.length > 0);
  if (cleaned.length === 0) return '';

  return cleaned.join(sentenceSeparator(tgt));
}
