import { chunkForTranslation } from '@sakutto/core/engine/text/sentences';
import { placeholderIds, type InlineFrame, type KeptPiece, type SegmentModel } from './segment';

/**
 * A request can leave out the placeholder tags that tell the model nothing, and put them back
 * into the answer:
 *
 * - a tag around the whole text (`<i1>Read more</i1>`, a block that is one link) says only
 *   that the translation goes inside it;
 * - a tag whose whole content is another tag (`<i4><i3>1 hour ago</i3></i4>`, a link in a
 *   span) says the same thing twice.
 *
 * The model writes a tag back in about four tokens, and on pages made of links the tags were
 * most of what it wrote: 70% of the output tokens of a saved Hacker News front page, 42% to
 * 48% on GitHub, BBC News and arXiv pages. These two rules remove 31% to 73% of the tags there.
 * Every tag left out is also one the model can no longer drop or misplace, which sent the
 * block through a second, flattened request.
 */
export interface PlaceholderWire {
  /** The source as it is sent. */
  readonly text: string;
  /**
   * Puts the tags back into a translation of `text`, or of one of the pieces `text` was cut
   * into. Text that is still arriving (`final: false`) may end inside a tag; it is left as it
   * is until the rest arrives.
   */
  expand(translation: string, piece: WirePiece): string;
  /**
   * What `expand` puts before the first piece and after the last one: the tags around the
   * whole text and the space that was just inside them. Empty when no such tag was left out.
   */
  readonly head: string;
  readonly tail: string;
  /** A piece cut from the source with all of its tags, as it is sent. */
  strip(piece: string): string;
}

export interface WirePiece {
  /** The piece that starts the text. */
  first: boolean;
  /** The piece that ends the text. */
  last: boolean;
  /** The whole answer for the piece, not text that is still arriving. */
  final: boolean;
}

interface TagNode {
  id: string;
  children: WireNode[];
}

type WireNode = string | TagNode;

const TAG = /<(\/?)(i\d+)>/g;

const open = (id: string): string => `<${id}>`;
const close = (id: string): string => `</${id}>`;

/** The source as a tree, with the text between the tags untouched. Null when they do not nest. */
function parse(source: string, ids: ReadonlySet<string>): WireNode[] | null {
  const root: WireNode[] = [];
  const stack: TagNode[] = [];
  let position = 0;
  const push = (node: WireNode): void => {
    (stack.at(-1)?.children ?? root).push(node);
  };

  for (const match of source.matchAll(TAG)) {
    const id = match[2] ?? '';
    // Page text that happens to look like a tag stays text, as it does when the answer is read.
    if (!ids.has(id)) continue;
    if (match.index > position) push(source.slice(position, match.index));
    position = match.index + match[0].length;
    if (match[1] === '') {
      const node: TagNode = { id, children: [] };
      push(node);
      stack.push(node);
    } else if (stack.pop()?.id !== id) {
      return null;
    }
  }
  if (stack.length > 0) return null;
  if (position < source.length) push(source.slice(position));
  return root;
}

function serialize(nodes: readonly WireNode[]): string {
  let output = '';
  for (const node of nodes) {
    output +=
      typeof node === 'string' ? node : open(node.id) + serialize(node.children) + close(node.id);
  }
  return output;
}

/**
 * Merges a tag with the tag that is its whole content. The inner tag stays, so an inline code
 * or a subscript placeholder keeps its own text; `outer` records what wrapped it.
 */
function merge(nodes: readonly WireNode[], outer: Map<string, string[]>): WireNode[] {
  return nodes.map((node) => {
    if (typeof node === 'string') return node;
    const children = merge(node.children, outer);
    const only = children.length === 1 ? children[0] : undefined;
    if (only === undefined || typeof only === 'string') return { id: node.id, children };
    outer.set(only.id, [node.id, ...(outer.get(only.id) ?? [])]);
    return only;
  });
}

/**
 * A tag around the whole text keeps it in one request however long it is, because a long text
 * is cut only outside its tags. Without that tag the text is cut wherever it leaves its other
 * tags, which can be between two letters. So the tag goes only when what is left is cut like
 * any other text: it is plain, or short enough to stay whole.
 */
function cutsLikePlainText(children: readonly WireNode[]): boolean {
  if (children.every((child) => typeof child === 'string')) return true;
  return chunkForTranslation(serialize(children)).length <= 1;
}

/** Placeholders that hold their own text in place: inline code, subscripts and superscripts. */
function atomicIds(children: readonly InlineFrame[], ids = new Set<string>()): Set<string> {
  for (const child of children) {
    if (child.gaps.length === 0) ids.add(child.id);
    atomicIds(child.children, ids);
  }
  return ids;
}

const CITATION_SUP_TEXT = /^[[(]?\s*(?:note\s+)?\d+[a-z]?[\])]?$/iu;
const NON_WORD_SHOWN = /^[\p{P}\p{S}\p{N}\s]+$/u;
const TRAILING_DOMAIN_TEXT =
  /^\s*\(\s*(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|edu|gov|co|jp|uk|ai|app|gg|me|name|info|xyz|ch|de|fr|nl|se|no|ca|au|nz|tv|cc|sh|rs|to|is|it|es|pl|cz|fi|dk|at|be|eu|us|in|kr|tw|hk|sg|br|mx|ru|ua)(?:\/\S*)?\s*\)\s*$/iu;

function isTrailingDomainNode(node: WireNode): node is TagNode {
  if (typeof node === 'string') return false;
  const plain = serialize(node.children).replace(TAG, '');
  return TRAILING_DOMAIN_TEXT.test(plain);
}

function serializeSubtreeWithOuter(node: WireNode, outer: Map<string, string[]>): string {
  if (typeof node === 'string') return node;
  const childrenStr = node.children.map((c) => serializeSubtreeWithOuter(c, outer)).join('');
  const inner = open(node.id) + childrenStr + close(node.id);
  const around = outer.get(node.id);
  if (!around || around.length === 0) return inner;
  outer.delete(node.id);
  return around.map(open).join('') + inner + [...around].reverse().map(close).join('');
}

/**
 * Atomic placeholders that are purely decorative or citation markers (e.g. Wikipedia `[1]`
 * superscripts, icons, arrows) and never reorder inside a translated sentence when they sit at
 * the very start or end of a block. Inline code and foreign-language words are excluded.
 */
function peelableEdgeIds(children: readonly InlineFrame[], ids = new Set<string>()): Set<string> {
  for (const child of children) {
    if (child.gaps.length === 0 && child.children.length === 0) {
      if (child.script === 'super') {
        const text = (child.element?.textContent ?? '').trim();
        const isRef =
          typeof child.element?.matches === 'function' &&
          child.element.matches('.reference, .mw-ref');
        if (isRef || CITATION_SUP_TEXT.test(text)) ids.add(child.id);
      } else if (child.kept !== undefined) {
        if (!child.shown || NON_WORD_SHOWN.test(child.shown)) ids.add(child.id);
      }
    }
    peelableEdgeIds(child.children, ids);
  }
  return ids;
}

function serializeWithOuter(node: WireNode, outer: Map<string, string[]>): string {
  if (typeof node === 'string') return node;
  const inner = open(node.id) + serialize(node.children) + close(node.id);
  const around = outer.get(node.id);
  if (!around || around.length === 0) return inner;
  outer.delete(node.id);
  return around.map(open).join('') + inner + [...around].reverse().map(close).join('');
}

function hasTranslatableLetters(nodes: readonly WireNode[]): boolean {
  const plain = serialize(nodes).replace(TAG, '');
  return /\p{L}/u.test(plain);
}

/**
 * The punctuation a translation writes for the source's: a full-width or Japanese mark for an
 * ASCII one. Used to find, in an answer that dropped the empty tag of a piece, the mark the
 * piece stood beside.
 */
const MARKS: Readonly<Record<string, string>> = {
  '(': '(（',
  ')': ')）',
  ',': ',、，',
  '.': '.。．',
  ':': ':：',
  ';': ';；',
  '!': '!！',
  '?': '?？',
  '[': '[［「',
  ']': ']］」',
  '|': '|｜',
  '/': '/／',
  '"': '"“”「」',
  "'": "'‘’「」",
};

function marksFor(character: string): string | null {
  if (MARKS[character]) return MARKS[character];
  return /^[\p{P}\p{S}]$/u.test(character) ? character : null;
}

/** Where in a stretch of answer text a piece goes when its tag was dropped. */
function droppedPlace(stretch: string, piece: KeptPiece): number {
  const leading = stretch.length - stretch.trimStart().length;
  const trailing = stretch.trimEnd().length;
  // A piece that started or ended its run of text still does.
  if (piece.before.length === 0) return leading;
  if (piece.after.length === 0) return trailing;
  const characters = [...stretch];
  const offset = (index: number): number => characters.slice(0, index).join('').length;
  const before = marksFor(piece.before.trim());
  if (before) {
    let at = characters.findIndex((character) => before.includes(character));
    if (at >= 0) {
      at += 1;
      // `| <a>parent</a>`: the space after the mark stays before the piece.
      if (piece.before.endsWith(' ') && /\s/u.test(characters[at] ?? '')) at += 1;
      return offset(at);
    }
  }
  const after = marksFor(piece.after.trim());
  if (after) {
    let at = characters.findIndex((character) => after.includes(character));
    if (at >= 0) {
      if (piece.after.startsWith(' ') && /\s/u.test(characters[at - 1] ?? '')) at -= 1;
      return offset(at);
    }
  }
  // Nothing to go by: after the text, where the piece stood before it had a tag.
  return trailing;
}

interface DroppablePiece {
  id: string;
  piece: KeptPiece;
  parent: string | null;
  /** The tags before and after it in the same frame, nearest first. */
  previous: string[];
  next: string[];
}

function droppablePieces(
  children: readonly InlineFrame[],
  parent: string | null = null,
  out: DroppablePiece[] = [],
): DroppablePiece[] {
  const ids = children.map((child) => child.id);
  children.forEach((child, index) => {
    if (child.kept) {
      out.push({
        id: child.id,
        piece: child.kept,
        parent,
        previous: ids.slice(0, index).reverse(),
        next: ids.slice(index + 1),
      });
    }
    droppablePieces(child.children, child.id, out);
  });
  return out;
}

/**
 * Puts back the empty tag of a piece that is not sent when the answer dropped it. The tag only
 * says where the piece goes, so an answer without it is still a whole translation: it is not
 * worth a second, flattened request, which would put the piece after the text anyway. The tag
 * goes beside the punctuation the piece stood beside (`（<i2></i2>、` for `(<i2></i2>,`), or
 * after the text between its neighbours. An answer that also lost other tags, or whose
 * neighbours are out of order, is returned as it was and fails the tag check as before.
 */
export function restoreDroppedPieces(
  answer: string,
  model: Pick<SegmentModel, 'children'>,
): string {
  let output = answer;
  for (const { id, piece, parent, previous, next } of droppablePieces(model.children)) {
    if (output.includes(open(id)) || output.includes(close(id))) continue;
    // The stretch between the nearest neighbours the answer has: a neighbour that is itself a
    // dropped piece is passed over (the later one), or was just put back (the earlier one).
    const startTag =
      previous.map(close).find((tag) => output.includes(tag)) ?? (parent ? open(parent) : null);
    const from = startTag === null ? 0 : output.indexOf(startTag);
    if (from < 0) continue;
    const start = from + (startTag?.length ?? 0);
    const endTag =
      next.map(open).find((tag) => output.includes(tag)) ?? (parent ? close(parent) : null);
    const end = endTag === null ? output.length : output.indexOf(endTag, start);
    if (end < 0) continue;
    const at = start + droppedPlace(output.slice(start, end), piece);
    output = `${output.slice(0, at)}${open(id)}${close(id)}${output.slice(at)}`;
  }
  return output;
}

const SINGLE_TOKEN_INLINE_TAGS = [
  'b',
  'i',
  'u',
  's',
  'span',
  'strong',
  'small',
  'sub',
  'sup',
] as const;

export interface CompactOptions {
  /** Map remaining non-empty `<iN>` tags to single-token HTML inline tags (`<b>`, `<i>`, ...). */
  aliasInlineTags?: boolean;
}

/** Collects non-empty tag IDs in document order from a WireNode tree. */
function collectNonEmptyTagIds(nodes: readonly WireNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (typeof node === 'string') continue;
    if (node.children.length > 0 && !out.includes(node.id)) {
      out.push(node.id);
    }
    collectNonEmptyTagIds(node.children, out);
  }
  return out;
}

/** The request form of a segment's source, or null when no tag can be left out. */
export function compactPlaceholders(
  source: string,
  model: Pick<SegmentModel, 'children'>,
  options: CompactOptions = {},
): PlaceholderWire | null {
  const tree = parse(source, placeholderIds(model));
  if (!tree) return null;

  const outer = new Map<string, string[]>();
  let nodes = merge(tree, outer);

  // Peel leading and trailing citation superscripts / non-word kept markers / trailing
  // parenthesized domain sitebits (e.g. Hacker News `(github.com/...)`) so the model
  // does not emit their tags or lose them. Reattached verbatim via `head` and `tail`.
  const peelable = peelableEdgeIds(model.children);
  let leadEdge = '';
  let trailEdge = '';
  if (nodes.length > 1) {
    const isPeelableNode = (n: WireNode | undefined): n is TagNode =>
      n !== undefined && typeof n !== 'string' && peelable.has(n.id);
    const isTrailPeelable = (n: WireNode | undefined): n is TagNode =>
      isPeelableNode(n) || (n !== undefined && isTrailingDomainNode(n));

    // Peel from the start
    let start = 0;
    while (start < nodes.length) {
      let probe = start;
      while (
        probe < nodes.length &&
        typeof nodes[probe] === 'string' &&
        (nodes[probe] as string).trim().length === 0
      ) {
        probe += 1;
      }
      if (!isPeelableNode(nodes[probe])) break;
      const remaining = nodes.slice(probe + 1);
      if (remaining.length === 0 || !hasTranslatableLetters(remaining)) break;
      for (let i = start; i <= probe; i += 1) {
        leadEdge += serializeWithOuter(nodes[i]!, outer);
      }
      start = probe + 1;
    }
    if (start > 0) nodes = nodes.slice(start);

    // Peel from the end
    let end = nodes.length;
    const trailChunks: string[] = [];
    while (end > 0) {
      let probe = end - 1;
      while (
        probe >= 0 &&
        typeof nodes[probe] === 'string' &&
        (nodes[probe] as string).trim().length === 0
      ) {
        probe -= 1;
      }
      if (!isTrailPeelable(nodes[probe])) break;
      const remaining = nodes.slice(0, probe);
      if (remaining.length === 0 || !hasTranslatableLetters(remaining)) break;
      let chunk = '';
      for (let i = probe; i < end; i += 1) {
        chunk += serializeSubtreeWithOuter(nodes[i]!, outer);
      }
      trailChunks.unshift(chunk);
      end = probe;
    }
    if (end < nodes.length) {
      nodes = nodes.slice(0, end);
      trailEdge = trailChunks.join('');
    }
  }

  let wrapper: string[] = [];
  const only = nodes.length === 1 ? nodes[0] : undefined;
  // The text of an atomic placeholder is not sent to be translated, so its tag stays.
  if (
    only !== undefined &&
    typeof only !== 'string' &&
    !atomicIds(model.children).has(only.id) &&
    cutsLikePlainText(only.children)
  ) {
    wrapper = [...(outer.get(only.id) ?? []), only.id];
    outer.delete(only.id);
    nodes = only.children;
  }
  const hasEnds = wrapper.length > 0 || leadEdge.length > 0 || trailEdge.length > 0;

  // Build single-token HTML inline tag aliases for remaining non-empty `<iN>` tags.
  const innerRaw = serialize(nodes);
  const innerPlain = innerRaw.replace(TAG, '');
  const idToAlias = new Map<string, string>();
  const aliasToId = new Map<string, string>();
  if (options.aliasInlineTags === true) {
    const remainingIds = collectNonEmptyTagIds(nodes);
    const atomic = atomicIds(model.children);
    let poolIndex = 0;
    for (const id of remainingIds) {
      if (atomic.has(id)) continue;
      while (poolIndex < SINGLE_TOKEN_INLINE_TAGS.length) {
        const candidate = SINGLE_TOKEN_INLINE_TAGS[poolIndex]!;
        poolIndex += 1;
        if (
          innerPlain.includes(`<${candidate}>`) ||
          innerPlain.includes(`</${candidate}>`) ||
          source.includes(`<${candidate}>`) ||
          source.includes(`</${candidate}>`)
        ) {
          continue;
        }
        idToAlias.set(id, candidate);
        aliasToId.set(candidate, id);
        break;
      }
      if (poolIndex >= SINGLE_TOKEN_INLINE_TAGS.length) break;
    }
  }

  if (!hasEnds && outer.size === 0 && idToAlias.size === 0) return null;

  const prefix = wrapper.map(open).join('');
  const suffix = [...wrapper].reverse().map(close).join('');

  const applyAliases = (s: string): string =>
    idToAlias.size === 0
      ? s
      : s.replace(TAG, (tag, slash: string, id: string) => {
          const alias = idToAlias.get(id);
          return alias ? `<${slash}${alias}>` : tag;
        });

  const aliasPattern =
    aliasToId.size === 0 ? null : new RegExp(`<(\\/?)(${[...aliasToId.keys()].join('|')})>`, 'g');

  // Space and line breaks just inside the wrapper or beside peeled edge tags are not sent:
  // they would sit at the ends of the request, where the answer is trimmed.
  const inner = applyAliases(innerRaw);
  const text = hasEnds ? inner.trim() : inner;
  const lead = hasEnds ? inner.slice(0, inner.length - inner.trimStart().length) : '';
  const trail = hasEnds ? inner.slice(inner.trimEnd().length) : '';

  const left = new Set([...wrapper, ...[...outer.values()].flat()]);
  const head = leadEdge + prefix + lead;
  const tail = trail + suffix + trailEdge;
  const leadEdgeTrim = leadEdge.trim();
  const trailEdgeTrim = trailEdge.trim();

  return {
    text,
    head,
    tail,
    strip(piece) {
      let sent = piece;
      if (leadEdge.length > 0 && sent.startsWith(leadEdge)) {
        sent = sent.slice(leadEdge.length);
      } else if (leadEdgeTrim.length > 0 && sent.trimStart().startsWith(leadEdgeTrim)) {
        const idx = sent.indexOf(leadEdgeTrim);
        sent = sent.slice(idx + leadEdgeTrim.length);
      }
      if (trailEdge.length > 0 && sent.endsWith(trailEdge)) {
        sent = sent.slice(0, sent.length - trailEdge.length);
      } else if (trailEdgeTrim.length > 0 && sent.trimEnd().endsWith(trailEdgeTrim)) {
        const idx = sent.lastIndexOf(trailEdgeTrim);
        sent = sent.slice(0, idx);
      }
      sent = sent.replace(TAG, (tag, _slash: string, id: string) => (left.has(id) ? '' : tag));
      sent = applyAliases(sent);
      return hasEnds ? sent.trim() : sent;
    },
    expand(translation, piece) {
      let output =
        aliasPattern === null
          ? translation
          : translation.replace(aliasPattern, (tag, slash: string, alias: string) => {
              const id = aliasToId.get(alias);
              return id ? `<${slash}${id}>` : tag;
            });
      if (outer.size > 0) {
        output = output.replace(TAG, (tag, slash: string, id: string) => {
          const around = outer.get(id);
          if (!around) return tag;
          return slash === ''
            ? around.map(open).join('') + tag
            : tag + [...around].reverse().map(close).join('');
        });
      }
      if (!hasEnds) return output;
      // An empty answer gets no tags: with them it would pass for a translation and empty the
      // link. Without them it fails the tag check like any answer that lost its tags.
      if (piece.final && output.trim().length === 0) return '';
      // The answer is trimmed where it meets the wrapper/edges, as a whole answer is trimmed.
      if (piece.first) {
        output = output.trimStart();
        if (piece.final || output.length > 0) output = head + output;
      }
      if (piece.last && piece.final) output = output.trimEnd() + tail;
      return output;
    },
  };
}
