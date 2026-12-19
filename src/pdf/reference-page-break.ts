import type { LayoutBlock, PageLayout } from './layout';
import { splitQuotedReferenceTitle, type ReferenceTitle } from './language';
import { protectInlineMath } from './protect';

export interface PageReferencePart {
  part: 'head' | 'tail';
  headPage: number;
  reference: ReferenceTitle;
  authors: string;
}

function proseAtEdge(block: LayoutBlock | undefined): block is LayoutBlock {
  return block?.role === 'prose' && block.writing === 0 && !block.tableCell;
}

export function referenceHead(layout: PageLayout): LayoutBlock | undefined {
  const block = layout.blocks.at(-1);
  if (
    proseAtEdge(block) &&
    block.box.y + block.box.height >= layout.pageHeight * 0.88 &&
    /^\[\d+\]\s+[^"“”「」]+,\s*(?:"[^"]*|“[^“”]*|「[^「」]*)$/u.test(block.text)
  ) {
    return block;
  }
}

export function referenceTail(layout: PageLayout): LayoutBlock | undefined {
  const block = layout.blocks[0];
  if (
    proseAtEdge(block) &&
    block.box.y <= layout.pageHeight * 0.15 &&
    /^[\p{L}\p{N}(]/u.test(block.text) &&
    /["”」]/u.test(block.text)
  ) {
    return block;
  }
}

export function joinPageReference(
  head: LayoutBlock,
  tail: LayoutBlock,
): { reference: ReferenceTitle; authors: string } | null {
  if (Math.abs(head.fontSize - tail.fontSize) > 0.75) return null;
  // Use the same dehyphenation rule as a line break inside a bibliography entry.
  const dehyphenate = /[-‐‑]$/u.test(head.text) && /^\p{Ll}/u.test(tail.text);
  const start = dehyphenate ? head.text.slice(0, -1) : head.text;
  const separator = dehyphenate || /["“「]$/u.test(start) ? '' : ' ';
  const split = splitQuotedReferenceTitle(start + separator + tail.text);
  if (!split || split.before.length + split.title.length <= start.length + separator.length)
    return null;
  const opening = /["“「]\s*$/u.exec(split.before);
  if (!opening) return null;
  // A pair uses the existing title-only path. Keep the ordinary per-page behavior when
  // either fragment needs its own inline-math placeholders.
  if ([head, tail].some((block) => protectInlineMath(block).text !== block.text)) return null;
  return {
    reference: { ...split, before: opening[0] },
    authors: split.before.slice(0, opening.index).trimEnd(),
  };
}
