import { segmentSourceText } from '@/shared/source-break-marks';
import { stripPlaceholderTokens } from './placeholders';
import { shouldPreserveNewlines } from './x-post';

/**
 * One line of a line-by-line block's source that goes to the model as a request of its
 * own, with the exact break bytes that end it. The bytes of the blank lines after it are
 * part of its break, so joining every line's text and break puts the layout back.
 */
export interface SourceRequestLine {
  text: string;
  lineBreak: string;
}

/**
 * Whether a block is translated line by line: the page paints its newlines as line breaks
 * (X post copy, a prose `<pre>`) and its source has more than one line. Each non-blank line
 * is then a request of its own, so the model cannot glue the lines into one paragraph.
 */
export function translatesLineByLine(block: Element, source: string): boolean {
  return shouldPreserveNewlines(block) && source.includes('\n');
}

/**
 * Splits the source of a line-by-line block into its translation requests, one per
 * non-blank line. The hover tooltip counts the lines of the same block with this split, so
 * the requests and the tooltip always agree on which line is which.
 */
export function splitSourceRequestLines(source: string): SourceRequestLine[] {
  const lines: SourceRequestLine[] = [];
  for (const line of segmentSourceText(source)) {
    if (line.text.trim().length === 0) {
      // A blank line is not a request: its bytes stay with the break of the line before
      // it. Attaching them to the next line's break instead moves the empty row and,
      // in replace mode, glues the first two translated lines together.
      const previous = lines.at(-1);
      if (previous) previous.lineBreak += line.lineBreak;
      continue;
    }
    lines.push({ text: line.text, lineBreak: line.lineBreak });
  }
  return lines;
}

/**
 * The original lines the hover tooltip can show for a line-by-line block, in order: each
 * request line without its placeholder tags. A line left with no text (the `<i1>` that
 * opens an X post's span before its first newline) paints nothing on the page and is
 * skipped, so these lines pair one to one with the translated lines that hold text.
 */
export function hoverOriginalLines(source: string): string[] {
  return splitSourceRequestLines(source)
    .map((line) => stripPlaceholderTokens(line.text).trim())
    .filter((text) => text.length > 0);
}

/** A DOM boundary point under the pointer or at a focused element: a node and an offset. */
export interface HoverCaret {
  node: Node;
  offset: number;
}

/**
 * The caret position at a viewport point inside `block`'s document, from
 * `caretPositionFromPoint` or, in Chrome before 128, `caretRangeFromPoint`. A block inside a
 * shadow root is passed to the hit test so the caret is not retargeted to the host. Null
 * when the browser has neither hit test or nothing is under the point.
 */
export function caretAtViewportPoint(block: Element, x: number, y: number): HoverCaret | null {
  const doc = block.ownerDocument;
  const root = block.getRootNode();
  try {
    if (typeof doc.caretPositionFromPoint === 'function') {
      const position =
        root instanceof ShadowRoot
          ? doc.caretPositionFromPoint(x, y, { shadowRoots: [root] })
          : doc.caretPositionFromPoint(x, y);
      return position ? { node: position.offsetNode, offset: position.offset } : null;
    }
    if (typeof doc.caretRangeFromPoint === 'function') {
      const range = doc.caretRangeFromPoint(x, y);
      return range ? { node: range.startContainer, offset: range.startOffset } : null;
    }
  } catch {
    // A hit test that throws tells nothing about the line; the tooltip shows the whole text.
  }
  return null;
}

/**
 * The text nodes a block's translation is painted in, in document order: its segment's text
 * slots and the nodes the paint created. Null when one of them has left the block: the page
 * redrew it, and its lines can no longer be paired with the source.
 */
export function paintedTextNodes(block: Element, nodes: Iterable<Text>): Text[] | null {
  const unique = [...new Set(nodes)];
  if (unique.some((node) => !block.contains(node))) return null;
  return unique.sort((left, right) =>
    left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
  );
}

/** Which line of a block's painted translation a caret sits on, out of how many. */
export interface TranslatedLineHit {
  /** Index among the lines that hold text. A caret on a blank line counts as the next line. */
  line: number;
  /** How many lines of the painted translation hold text. */
  lines: number;
}

const PAINTED_LINE_BREAK = /\r\n|\r|\n/u;

/**
 * Finds the line of a block's painted translation under a caret. `nodes` are the text nodes
 * the translation is painted in, in document order (`paintedTextNodes`). Text outside them is
 * not counted, because it is not in the source either: X puts a span holding only a newline
 * between two hashtag lines, and counting its break would shift every line after it. A caret
 * on such text, an emoji image or a link still finds its line from the painted text before
 * it. Null when the caret is outside the block.
 */
export function translatedLineAtCaret(
  block: Element,
  nodes: readonly Text[],
  caret: HoverCaret,
): TranslatedLineHit | null {
  if (!block.contains(caret.node)) return null;
  const point = block.ownerDocument.createRange();
  try {
    point.setStart(caret.node, caret.offset);
  } catch {
    return null;
  }
  let before = '';
  let whole = '';
  for (const node of nodes) {
    const value = node.data;
    whole += value;
    if (node === caret.node) before += value.slice(0, caret.offset);
    else if (point.comparePoint(node, value.length) <= 0) before += value;
  }
  // The last piece is the line the caret is on; the complete lines before it are counted.
  const passed = before.split(PAINTED_LINE_BREAK).slice(0, -1);
  return {
    line: passed.filter((line) => line.trim().length > 0).length,
    lines: whole.split(PAINTED_LINE_BREAK).filter((line) => line.trim().length > 0).length,
  };
}

/**
 * The caret for a focused element inside a block, such as a link in an X post: the first
 * character of painted text inside it. Null when it holds none.
 */
export function caretInFocusedElement(focused: Element, nodes: readonly Text[]): HoverCaret | null {
  for (const node of nodes) {
    if (!focused.contains(node)) continue;
    const offset = node.data.search(/\S/u);
    if (offset >= 0) return { node, offset };
  }
  return null;
}

/** What the hover tooltip shows for a block, and which of its lines (null: the whole text). */
export interface HoverOriginalChoice {
  text: string;
  line: number | null;
}

/**
 * Picks the original text for the hover tooltip of a line-by-line block: the source line
 * paired with the translated line under the caret. Falls back to `whole`, the block's full
 * original, when the line cannot be told: no hit, a single source line, a line out of range,
 * or a painted translation whose number of lines differs from the source's (an empty answer
 * or a plain-text rewrite of the block moved the lines).
 */
export function chooseHoverOriginal(
  sourceLines: readonly string[],
  hit: TranslatedLineHit | null,
  whole: string,
): HoverOriginalChoice {
  if (!hit || sourceLines.length < 2 || hit.lines !== sourceLines.length) {
    return { text: whole, line: null };
  }
  const text = sourceLines[hit.line];
  if (text === undefined) return { text: whole, line: null };
  return { text, line: hit.line };
}
