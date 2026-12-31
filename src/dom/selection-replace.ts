import { isBlockElement, SELECTION_REPLACE_ATTR } from './blocks';

// A whole form control or button would be detached while its translation is shown.
const INTERACTIVE_SELECTOR = 'input, textarea, select, button, [contenteditable]';

interface Replacement {
  holder: HTMLSpanElement;
  originals: ChildNode[];
}

interface TextSlice {
  node: Text;
  start: number;
  end: number;
}

export interface SelectionBlock {
  range: Range;
  source: string;
}

function replaceSlice(doc: Document, range: Range, text: string): Replacement | null {
  const holder = doc.createElement('span');
  holder.setAttribute(SELECTION_REPLACE_ATTR, '');
  if (text.includes('\n')) holder.style.whiteSpace = 'pre-wrap';
  try {
    range.surroundContents(holder);
  } catch {
    return null;
  }

  const originals = Array.from(holder.childNodes);
  holder.textContent = text;
  return { holder, originals };
}

function restore(replacements: readonly Replacement[]): void {
  const parents = new Set<Node>();
  for (const { holder, originals } of replacements) {
    const parent = holder.parentNode;
    if (!parent) continue;
    holder.replaceWith(...originals);
    parents.add(parent);
  }
  for (const parent of parents) parent.normalize();
}

function selectedTextSlices(doc: Document, range: Range): TextSlice[] {
  const { startContainer, endContainer, startOffset, endOffset } = range;
  const walker = doc.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  const slices: TextSlice[] = [];
  for (
    let node = walker.root.nodeType === Node.TEXT_NODE ? walker.root : walker.nextNode();
    node;
    node = walker.nextNode()
  ) {
    if (!range.intersectsNode(node)) continue;
    const start = node === startContainer ? startOffset : 0;
    const end = node === endContainer ? endOffset : (node as Text).length;
    if (start < end) slices.push({ node: node as Text, start, end });
  }
  return slices;
}

/** Keep partial elements in place: only wrap the selected slice of each text node. */
function replaceTextSlices(doc: Document, range: Range, text: string): Replacement[] | null {
  const replacements: Replacement[] = [];
  const slice = doc.createRange();
  for (const { node, start, end } of selectedTextSlices(doc, range)) {
    slice.setStart(node, start);
    slice.setEnd(node, end);
    const replacement = replaceSlice(doc, slice, replacements.length === 0 ? text : '');
    if (!replacement) {
      restore(replacements);
      return null;
    }
    replacements.push(replacement);
  }
  return replacements.length > 0 ? replacements : null;
}

function insideInteractive(node: Node): boolean {
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return !!element?.closest(INTERACTIVE_SELECTOR);
}

function canReplace(range: Range): boolean {
  const { startContainer, endContainer } = range;
  return (
    !range.collapsed &&
    startContainer.isConnected &&
    endContainer.isConnected &&
    !insideInteractive(startContainer) &&
    !insideInteractive(endContainer) &&
    !range.cloneContents().querySelector(INTERACTIVE_SELECTOR)
  );
}

function blockOf(node: Text): Element | null {
  for (let element = node.parentElement; element; element = element.parentElement) {
    if (isBlockElement(element) || element.localName === 'pre') return element;
  }
  return node.ownerDocument.body;
}

/** A nested block ends the outer block's run so no sub-range contains both. */
export function selectionBlocks(doc: Document, range: Range): SelectionBlock[] {
  if (!canReplace(range)) return [];
  const owner = range.startContainer.ownerDocument ?? doc;
  const blocks: SelectionBlock[] = [];
  let previous: Element | null | undefined;
  let run: Range | null = null;
  const collect = (): void => {
    const source = run?.toString() ?? '';
    if (run && source.trim()) blocks.push({ range: run, source });
  };
  for (const { node, start, end } of selectedTextSlices(owner, range)) {
    const block = blockOf(node);
    if (!run || block !== previous) {
      collect();
      run = owner.createRange();
      run.setStart(node, start);
      previous = block;
    }
    run.setEnd(node, end);
  }
  collect();
  return blocks;
}

/** Write the completed blocks together; a missing answer leaves its source alone. */
export function replaceSelectionBlocks(
  doc: Document,
  blocks: readonly SelectionBlock[],
  translations: readonly string[],
): (() => void) | null {
  if (
    blocks.length !== translations.length ||
    blocks.some(({ range, source }) => !canReplace(range) || range.toString() !== source)
  ) {
    return null;
  }
  const replacements: Replacement[] = [];
  for (const [index, { range }] of blocks.entries()) {
    const text = translations[index];
    if (!text?.trim()) continue;
    const owner = range.startContainer.ownerDocument ?? doc;
    const replaced = replaceTextSlices(owner, range, text);
    if (!replaced) {
      restore(replacements);
      return null;
    }
    replacements.push(...replaced);
  }
  return replacements.length > 0 ? () => restore(replacements) : null;
}

/** Put `text` where `range` points, keeping the original nodes so the caller can undo it. */
export function replaceRangeText(doc: Document, range: Range, text: string): (() => void) | null {
  if (!canReplace(range)) return null;
  const owner = range.startContainer.ownerDocument ?? doc;
  const whole = replaceSlice(owner, range, text);
  const replacements = whole ? [whole] : replaceTextSlices(owner, range, text);
  return replacements ? () => restore(replacements) : null;
}
