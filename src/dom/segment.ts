import {
  containsBlock,
  isAriaHiddenLeaf,
  isBlockElement,
  isCollapsedDetail,
  isDataRowCell,
  isDataValueText,
  isFrozenInline,
  isInlineCode,
  isKeptInlineText,
  isOwnUi,
  isScreenReaderOnly,
  isTranslationExcluded,
  ownsText,
  scriptPositionOf,
  type RepeatedRowCache,
  type ScriptPosition,
} from './blocks';
import {
  githubCommentForBlock,
  shouldTranslateGitHubComment,
  isGitHubCodeComment,
  isGitHubCodeFileView,
  isGitHubCodeRegion,
  isGitHubPageProse,
  standaloneCommentRow,
} from './github-code';
import { shouldPreserveNewlines } from './x-post';

export interface TextSlot {
  node: Text;
  original: string;
  /**
   * True when `original` holds newlines the page paints as line breaks: X post copy and
   * prose `<pre>` bodies (`shouldPreserveNewlines`), or any element whose `white-space`
   * keeps newlines. Under `white-space: normal` a newline in `original` is only indentation
   * and this is false.
   */
  paintedNewlines: boolean;
}

export interface InlineFrame {
  id: string;
  element: Element;
  gaps: TextSlot[][];
  children: InlineFrame[];
  order: readonly ChildNode[];
  /** Set on an atomic subscript/superscript placeholder. */
  script?: ScriptPosition;
  /**
   * Set on the empty placeholder of a piece that is not sent (see `KeptPiece`): the visible
   * characters on either side of it in the source.
   */
  kept?: KeptPiece;
  /**
   * What a line without the page's own elements, the bilingual line, shows for this atomic
   * placeholder when the answer left it empty: the element's own text, or nothing for an icon.
   */
  shown?: string;
}

/**
 * An inline piece that stays in the DOM but is never sent: `translate="no"` text, an
 * `aria-hidden` link or glyph, a short `lang=` name, a pronunciation, an image. Inside a run of
 * text it is sent as an empty tag, so the model puts it where the translated sentence needs it.
 */
export interface KeptPiece {
  /**
   * The last visible character of the run before the piece, followed by a space when one
   * stood between them. Empty when the piece starts its run.
   */
  before: string;
  /** The first visible character after it, after a space when one stood between them. */
  after: string;
}

export interface SegmentModel {
  block: Element;
  githubComment?: Element;
  commentRow?: Element;
  gaps: TextSlot[][];
  children: InlineFrame[];
  source: string;
  placeholder: boolean;
  order: readonly ChildNode[];
}

interface BuiltFrame {
  gaps: TextSlot[][];
  children: InlineFrame[];
  source: string;
  order: readonly ChildNode[];
  /** True when a real `<br>`, here or in a nested frame, put a line break into `source`. */
  hasBreakElement: boolean;
}

export function placeholderIds(model: Pick<SegmentModel, 'children'>): Set<string> {
  const ids = new Set<string>();

  const visit = (children: readonly InlineFrame[]): void => {
    for (const child of children) {
      ids.add(child.id);
      visit(child.children);
    }
  };

  visit(model.children);
  return ids;
}

export function allSlots(frame: { gaps: TextSlot[][]; children: InlineFrame[] }): TextSlot[] {
  const slots = frame.gaps.flat();
  for (const child of frame.children) slots.push(...allSlots(child));
  return slots;
}

export function visibleOriginal(block: Element): string {
  const parts: string[] = [];
  const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent?.closest('script, style, noscript, svg')) parts.push(node.nodeValue ?? '');
  }
  return joinOriginalParts(parts);
}

function joinOriginalParts(parts: readonly string[]): string {
  let output = '';
  for (const part of parts) {
    if (part.length === 0) continue;
    if (output.length > 0 && needsOriginalSpace(output, part)) output += ' ';
    output += part;
  }
  return output.replace(/[ \t]{2,}/g, ' ').trim();
}

function needsOriginalSpace(left: string, right: string): boolean {
  const end = left.at(-1) ?? '';
  const start = right[0] ?? '';
  if (!end || !start || /\s/u.test(end) || /\s/u.test(start)) return false;
  return /\p{L}|\p{N}/u.test(end) && /\p{L}|\p{N}/u.test(start);
}

/** Recheck the original token, not its text: a partial paint may have changed it. */
export function isCurrentGitHubComment(block: Element, comment: Element): boolean {
  if (!comment.isConnected || !isGitHubCodeComment(comment) || isTranslationExcluded(comment)) {
    return false;
  }
  if (block === comment) return true;
  // A whole-row segment may only gain our own bilingual UI, never adjacent code.
  return (
    comment.parentElement === block &&
    [...block.childNodes].every(
      (node) => node === comment || (node instanceof Element && isOwnUi(node)),
    )
  );
}

export function buildSegment(
  block: Element,
  githubCodeCommentsOnly = true,
  rowCache?: RepeatedRowCache,
): SegmentModel | null {
  if (isOwnUi(block)) return null;
  const protectCode = githubCodeCommentsOnly && isGitHubCodeFileView(block.ownerDocument);
  const comment = protectCode ? githubCommentForBlock(block) : null;
  if (comment) {
    if (isTranslationExcluded(comment) || !shouldTranslateGitHubComment(comment)) return null;
  } else if (protectCode && !isGitHubPageProse(block)) return null;
  const commentRow = comment && standaloneCommentRow(comment);
  let nextId = 0;
  const frozen = isDataRowCell(block, rowCache);
  // X bodies (guest and logged-in) put paragraph breaks in the text nodes themselves:
  // `white-space: pre-wrap` paints them without any `<br>`. Treat those newlines like
  // the marker a real `<br>` produces so the model and the bilingual line both see the
  // source paragraphs.
  const preserveNewlines = shouldPreserveNewlines(block);
  const built = buildFrame(
    block,
    () => {
      nextId += 1;
      return `i${String(nextId)}`;
    },
    frozen,
    block,
    preserveNewlines,
    protectCode,
  );
  const source = collapseSource(built.source);
  // The empty tag of a piece that is not sent is not text to translate: `(<i1></i1>)` around a
  // foreign name is punctuation, as `()` was before the tag.
  const kept = keptIds(built.children);
  const text =
    kept.size === 0
      ? source
      : source.replace(/<(i\d+)><\/\1>/gu, (tag, id: string) => (kept.has(id) ? '' : tag));

  if (!/[^\s<>]/.test(text) || !/\p{L}/u.test(text)) return null;

  return {
    block,
    ...(comment ? { githubComment: comment } : {}),
    ...(commentRow ? { commentRow } : {}),
    gaps: built.gaps,
    children: built.children,
    source,
    placeholder: built.children.length > 0,
    order: built.order,
  };
}

function keptIds(children: readonly InlineFrame[], ids = new Set<string>()): Set<string> {
  for (const child of children) {
    if (child.kept) ids.add(child.id);
    keptIds(child.children, ids);
  }
  return ids;
}

/**
 * An inline element whose whole text is an identifier: a handle, a slug, a version. Only
 * consulted inside a data row, where such a value is the column's content rather than copy.
 */
function isIdentifierInline(element: Element): boolean {
  if (element.children.length > 0) return false;
  const text = (element.textContent ?? '').trim();
  if (text.length === 0 || text.length > 40) return false;
  return isDataValueText(text);
}

/**
 * Whether an element paints inside its parent's line. Anything that generates a block box
 * — a table cell, a grid item, a card — is laid out in its own slot, and folding its text
 * into the parent's segment rewrites the parent in a way the layout did not expect.
 *
 * `display: contents` is the exception: it has no box of its own and its children are laid
 * out by the grandparent, so its text really is part of the surrounding line.
 */
function isLaidOutInline(element: Element): boolean {
  const display = element.ownerDocument.defaultView?.getComputedStyle(element).display ?? '';
  if (display.length === 0) return true;
  if (display === 'contents') return true;
  return display.startsWith('inline') || display === 'ruby' || display === 'ruby-text';
}

/** `white-space` values under which the browser paints a newline in the text as a line break. */
const NEWLINE_WHITE_SPACE = new Set(['pre', 'pre-wrap', 'pre-line', 'break-spaces']);
/** The `white-space-collapse` longhand values that keep newlines (the shorthand may read ''). */
const NEWLINE_WHITE_SPACE_COLLAPSE = new Set(['preserve', 'preserve-breaks', 'break-spaces']);

/**
 * Whether the page paints the newlines inside this element's own text nodes as line breaks.
 * X draws a multi-line post this way: the text node holds a literal `\n` and the CSS
 * (`white-space: pre-wrap` / `break-spaces`) breaks the line, with no `<br>` in the markup.
 * Under `white-space: normal` a newline is only the document's indentation and collapses.
 * `white-space` is inherited, so the element's own computed value covers its text nodes.
 */
function paintsNewlines(element: Element): boolean {
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  if (!style) return false;
  if (NEWLINE_WHITE_SPACE.has(style.whiteSpace)) return true;
  return NEWLINE_WHITE_SPACE_COLLAPSE.has(style.whiteSpaceCollapse);
}

/** Marks each painted newline (`\r\n`, `\r` or `\n`) the way a real `<br>` is marked. */
function protectPaintedNewlines(value: string): string {
  return value.replace(/\r\n?|\n/gu, LINE_BREAK);
}

/** A piece left out of the request while the text on either side of it is not known yet. */
interface KeptCandidate {
  element: Element;
  /** The gap it sits in, and how many of that gap's slots come before it. */
  gap: number;
  slot: number;
  /** Where it sits in the frame's source. */
  offset: number;
  before: string;
  after: string;
  shown: string;
}

function buildFrame(
  element: Element,
  allocateId: () => string,
  freezeValues = false,
  boundary?: Element,
  preserveNewlines = false,
  githubCodeCommentsOnly = true,
): BuiltFrame {
  // A container that owns text of its own is one segment, and a child that paints as its
  // own box — a flex item is blockified even as a `<span>` — has to fold in as a
  // placeholder: dropping it merges the words on either side and reorders them. A container
  // whose own text is only the indentation between its cells folds nothing, so a grid row
  // can never become one segment.
  const foldChildren = ownsText(element);
  const order = [...element.childNodes];
  const gaps: TextSlot[][] = [[]];
  const children: InlineFrame[] = [];
  let source = '';
  let hasBreakElement = false;
  // Read at most once per element, and only once one of its text nodes holds a newline:
  // most text never needs the computed style, and the answer is the same for every text
  // node of this element.
  let newlinesPainted: boolean | undefined;

  // A piece left out of the request stays where it is in the DOM, and the translation of its
  // gap is written into the gap's first text. That is wrong for a piece inside a run of text:
  // `the system calls the <code translate="no">onStart</code> and …` sent `calls the and`, and
  // the code was left after the translated sentence. Such a piece gets an empty tag, the only
  // thing that can say where it goes in a sentence whose words the model reorders. So does a
  // word at either end of a run (`<span lang="ja">東京</span> is …`), which the translation
  // may move as well, and which the bilingual line shows only through its tag. A glyph or a
  // picture at the end of a run keeps that end without a tag, as it always did: an icon
  // before a label is the common case, and on pages made of such links the tags would cost.
  // `lastText` is the last visible character of the run so far; `waiting` holds the pieces
  // after it until the run goes on or ends.
  let lastText = '';
  let waiting: KeptCandidate[] = [];
  const kept: KeptCandidate[] = [];
  const endRun = (): void => {
    for (const piece of waiting) if (piece.before && piece.shown) kept.push(piece);
    lastText = '';
    waiting = [];
  };
  const leaveOut = (child: Element): void => {
    if (!paintsContent(child)) return;
    // A piece that paints as a box of its own, or that holds blocks translated as segments of
    // their own (Wikipedia's inline list of categories), breaks the line rather than sits in it.
    if (!isLaidOutInline(child) || containsBlock(child)) {
      endRun();
      return;
    }
    waiting.push({
      element: child,
      gap: gaps.length - 1,
      slot: gaps[gaps.length - 1]?.length ?? 0,
      offset: source.length,
      before: lastText && /\s$/u.test(source) ? `${lastText} ` : lastText,
      after: '',
      shown: shownText(child),
    });
  };

  for (const child of element.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      const value = child.nodeValue ?? '';
      if (!isKeptInlineText(value)) continue;
      const current = gaps[gaps.length - 1];
      if (!current) continue;
      const hasNewline = /[\n\r]/u.test(value);
      if (hasNewline && !preserveNewlines) newlinesPainted ??= paintsNewlines(element);
      // The page paints the newline as a line break when the block is an X post body or a
      // prose `<pre>` (`preserveNewlines`), or when the element's own `white-space` keeps
      // newlines. The slot keeps the raw text, so restoring the page puts the exact newlines
      // back. A painted newline is a line of the content, just like a `<br>`: without the
      // mark the whitespace collapse below turns it into a space, and a multi-line X post
      // reached the model, and came back, as one line.
      const painted = hasNewline && (preserveNewlines || newlinesPainted === true);
      current.push({ node: child as Text, original: value, paintedNewlines: painted });
      source += painted ? protectPaintedNewlines(value) : value;
      const lines = painted ? value.split(/\r\n?|\n/u) : [value];
      lines.forEach((line, index) => {
        if (index > 0) endRun();
        const visible = Array.from(line.trim());
        if (visible.length === 0) return;
        for (const piece of waiting) {
          if (!piece.before && !piece.shown) continue;
          const spaced = /^\s/u.test(source.slice(piece.offset));
          kept.push({ ...piece, after: `${spaced ? ' ' : ''}${visible[0] ?? ''}` });
        }
        waiting = [];
        lastText = visible.at(-1) ?? '';
      });
      continue;
    }

    if (!(child instanceof Element)) continue;
    if (githubCodeCommentsOnly && isGitHubCodeRegion(child)) {
      endRun();
      continue;
    }
    // Inline code keeps its place in the sentence but is never sent to the model as prose.
    // It goes in as a placeholder whose frame holds no text slots, so the translation keeps
    // the token where the sentence had it and the element's own text is never rewritten.
    // Checked before the exclusion list, because `<code>` is excluded from translation but
    // still has to hold its position in the line. `translate="no"` (every inline code of
    // Google's developer sites) and `.notranslate` (GitHub) ask for exactly this: the code is
    // never rewritten either way.
    if (isInlineCode(child) && isLaidOutInline(child)) {
      const id = allocateId();
      children.push({
        id,
        element: child,
        gaps: [],
        children: [],
        order: [...child.childNodes],
        shown: (child.textContent ?? '').trim(),
      });
      gaps.push([]);
      endRun();
      source += `<${id}>${child.textContent ?? ''}</${id}>`;
      continue;
    }
    // A subscript or superscript is content: the formula is wrong without its `4` or `12`.
    // It holds its place as an atomic placeholder, so the model keeps the marker where the
    // sentence had it while the element's own text stays in the DOM. Publisher spans that
    // paint as a script (NLM classes, `vertical-align: sub|super`) take the same path.
    const script = scriptPositionOf(child);
    if (script && isLaidOutInline(child) && !child.matches('[translate="no"], .notranslate')) {
      const id = allocateId();
      children.push({
        id,
        element: child,
        gaps: [],
        children: [],
        order: [...child.childNodes],
        script,
      });
      gaps.push([]);
      endRun();
      source += `<${id}>${child.textContent ?? ''}</${id}>`;
      continue;
    }
    if (isTranslationExcluded(child, boundary)) {
      leaveOut(child);
      continue;
    }
    // Screen-reader-only text and collapsed panels are not translated on their own, so
    // they must not be folded into a parent's segment either: the model would translate
    // a label the reader cannot see, and its text would then change behind their back.
    if (isScreenReaderOnly(child) || isCollapsedDetail(child)) continue;
    // An `aria-hidden` inline is decorative: an icon glyph, a spinner, a separator, or an
    // icon-font ligature such as `material-symbols-outlined`'s `search`. Sending it to the
    // model turns the ligature into a translated word, and the icon then paints that word
    // as a glyph — blank, or the wrong picture. It stays in the DOM, untranslated, between
    // the surrounding text nodes, which still get their own placeholders on either side.
    if (isAriaHiddenLeaf(child)) {
      leaveOut(child);
      continue;
    }
    if (child.tagName === 'BR') {
      source += LINE_BREAK;
      hasBreakElement = true;
      endRun();
      continue;
    }
    if (isFrozenInline(child)) {
      leaveOut(child);
      continue;
    }
    // Inside a cell of a repeating data row, an identifier is left in the DOM: a handle,
    // a slug or a version is not a word, and a placeholder keeps it out of the model's
    // reach while the rest of the cell still translates.
    if (freezeValues && isIdentifierInline(child)) {
      leaveOut(child);
      continue;
    }

    // Nested blocks are translated as their own segments, including direct text around them.
    if (isBlockElement(child)) {
      endRun();
      continue;
    }
    // An element that paints as a block of its own — a table cell, a card, a grid item — is
    // a segment or a container of segments, never inline text of its parent. Folding it in
    // rebuilt the parent's text with the child's words inside, and the grid the child sat in
    // reflowed as soon as the parent was rewritten.
    //
    // Unless this container owns text of its own. Then the container *is* one segment
    // (`Fluency <span>38.7</span>`, a flex paragraph with a link), and a child that paints
    // as a box has to stay a placeholder: dropping it merges the words on either side and
    // reorders them.
    if (!foldChildren && !isLaidOutInline(child)) continue;
    if (child.shadowRoot && child.childNodes.length === 0) {
      leaveOut(child);
      continue;
    }

    const inner = buildFrame(
      child,
      allocateId,
      freezeValues,
      boundary,
      preserveNewlines,
      githubCodeCommentsOnly,
    );
    // Nothing to translate inside: an image, an icon wrapper, an empty anchor.
    if (inner.source.trim().length === 0) {
      leaveOut(child);
      continue;
    }
    // An inline element holding only painted newlines (X puts a lone `\n` span between two
    // hashtag lines) has no words to translate. It stays in the DOM, still painting its
    // line break, instead of becoming an empty placeholder the model could drop.
    if (!inner.hasBreakElement && inner.source.replaceAll(LINE_BREAK, '').trim().length === 0) {
      continue;
    }
    if (inner.hasBreakElement) hasBreakElement = true;

    const id = allocateId();
    children.push({
      id,
      element: child,
      gaps: inner.gaps,
      children: inner.children,
      order: inner.order,
    });
    gaps.push([]);
    endRun();
    source += `<${id}>${inner.source}</${id}>`;
  }

  endRun();
  // The tags go in last, from the end, so the gap and source positions recorded for the
  // earlier pieces still hold. Their numbers are taken in document order.
  const ids = kept.map(() => allocateId());
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    const piece = kept[index];
    const id = ids[index];
    const slots = gaps[piece?.gap ?? -1];
    if (!piece || !id || !slots) continue;
    gaps.splice(piece.gap, 1, slots.slice(0, piece.slot), slots.slice(piece.slot));
    children.splice(piece.gap, 0, {
      id,
      element: piece.element,
      gaps: [],
      children: [],
      order: [...piece.element.childNodes],
      kept: { before: piece.before, after: piece.after },
      shown: piece.shown,
    });
    source = `${source.slice(0, piece.offset)}<${id}></${id}>${source.slice(piece.offset)}`;
  }

  return { gaps, children, source, order, hasBreakElement };
}

/** Elements that paint something without text of their own. */
const GRAPHIC_SELECTOR =
  'img, svg, math, picture, video, audio, canvas, iframe, object, embed, input, select, textarea, button, meter, progress';

/** Content that never paints as text of the line, or that a line cannot repeat. */
const UNSHOWN_SELECTOR =
  'script, style, noscript, template, rt, rp, svg, math, video, audio, object, canvas, iframe, select, textarea';

/** Whether a piece left out of the request paints anything a reader would see move. */
function paintsContent(element: Element): boolean {
  if (element.matches('script, style, noscript, template, [hidden]')) return false;
  const graphic = element.matches(GRAPHIC_SELECTOR) || element.querySelector(GRAPHIC_SELECTOR);
  if (!graphic && !/\S/u.test(element.textContent ?? '')) return false;
  return element.ownerDocument.defaultView?.getComputedStyle(element).display !== 'none';
}

/** The text of a left-out piece as a line of text would show it: none for a glyph or a picture. */
function shownText(element: Element): string {
  if (element.getAttribute('aria-hidden') === 'true' || element.matches(UNSHOWN_SELECTOR))
    return '';
  let text = '';
  const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (unshownWithin(node.parentElement, element)) continue;
    text += node.nodeValue ?? '';
  }
  return text.replace(/\s+/gu, ' ').trim();
}

/** Text inside the piece that a reader does not see as text: a glyph, a hidden label. */
function unshownWithin(from: Element | null, piece: Element): boolean {
  if (from && isScreenReaderOnly(from)) return true;
  for (let element = from; element && element !== piece; element = element.parentElement) {
    if (element.matches(UNSHOWN_SELECTOR) || element.getAttribute('aria-hidden') === 'true') {
      return true;
    }
  }
  return false;
}

/**
 * The mark used to keep a real `<br>` — or a newline in a `pre-wrap` X post body — apart
 * from the document's own indentation while the source is normalized. A private-use
 * character cannot appear in page text by accident.
 */
const LINE_BREAK = '\uE000';

/**
 * Page markup carries the indentation of the document: a row cell is often three hundred
 * characters of newlines and spaces around four words. That formatting is layout, not
 * text — the model has no use for it, and it inflated every prompt, made every short block
 * look long enough to be kept out of a packed request, and (through the newline rule) put
 * a whole table row in a request of its own.
 *
 * Runs of whitespace inside a text slot collapse to a single space, and the whole source is
 * trimmed. A real `<br>` keeps its newline, because that break is content: a batch is joined
 * at newlines, so a block that spans lines must stay in a request of its own. A newline the
 * page paints through `white-space` (see `paintsNewlines`) is marked the same way and kept
 * too. The slot nodes keep their original bytes, so restoring the page is unaffected.
 */
function collapseSource(value: string): string {
  return value
    .replace(/\s+/gu, ' ')
    .replace(new RegExp(`\\s*${LINE_BREAK}\\s*`, 'gu'), '\n')
    .trim();
}
