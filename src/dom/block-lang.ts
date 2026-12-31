/**
 * A block's own `lang` outranks the one on `<html>`, so a translation written over it would
 * still be typeset as the source language. Both values are kept on the element, where a
 * later content-script generation can find them too.
 */
export const BLOCK_SOURCE_LANG_ATTR = 'data-sakutto-source-lang';
export const BLOCK_TARGET_LANG_ATTR = 'data-sakutto-target-lang';

const pageControlledLanguages = new WeakSet<Element>();
const ownLanguageWrites = new WeakMap<Element, Set<object>>();

function clearBlockLanguageMarkers(block: Element): void {
  block.removeAttribute(BLOCK_SOURCE_LANG_ATTR);
  block.removeAttribute(BLOCK_TARGET_LANG_ATTR);
}

function writeBlockLanguage(block: Element, value: string): void {
  let tokens = ownLanguageWrites.get(block);
  if (!tokens) {
    tokens = new Set();
    ownLanguageWrites.set(block, tokens);
  }
  const token = {};
  tokens.add(token);
  block.setAttribute('lang', value);
  queueMicrotask(() => {
    const current = ownLanguageWrites.get(block);
    if (!current) return;
    current.delete(token);
    if (current.size === 0) ownLanguageWrites.delete(block);
  });
}

export function noteLanguageMutation(element: Element): void {
  const tokens = ownLanguageWrites.get(element);
  if (tokens && tokens.size > 0) {
    const oldest = tokens.values().next().value;
    if (oldest !== undefined) tokens.delete(oldest);
    if (tokens.size === 0) ownLanguageWrites.delete(element);
    return;
  }
  if (element.hasAttribute(BLOCK_TARGET_LANG_ATTR)) {
    pageControlledLanguages.add(element);
    clearBlockLanguageMarkers(element);
  }
}

export function setBlockLanguage(block: Element, target: string): void {
  if (block === block.ownerDocument.documentElement || pageControlledLanguages.has(block)) return;
  const current = block.getAttribute('lang');
  const written = block.getAttribute(BLOCK_TARGET_LANG_ATTR);
  if (written !== null && current !== written) {
    pageControlledLanguages.add(block);
    clearBlockLanguageMarkers(block);
    return;
  }
  if (current === null || written === target) return;
  const source = declaredLanguage(block) ?? '';
  block.setAttribute(BLOCK_SOURCE_LANG_ATTR, source);
  block.setAttribute(BLOCK_TARGET_LANG_ATTR, target);
  writeBlockLanguage(block, target);
}

/** Puts the block's own `lang` back, unless the page has changed it since. */
export function restoreBlockLanguage(block: Element): void {
  pageControlledLanguages.delete(block);
  const written = block.getAttribute(BLOCK_TARGET_LANG_ATTR);
  if (written === null) return;
  if (block.getAttribute('lang') === written) {
    const source = block.getAttribute(BLOCK_SOURCE_LANG_ATTR);
    if (source !== null) writeBlockLanguage(block, source);
  }
  clearBlockLanguageMarkers(block);
}

/** The `lang` the page gave this element, seen through a translation written over it. */
export function declaredLanguage(element: Element): string | null {
  const current = element.getAttribute('lang');
  const written = element.getAttribute(BLOCK_TARGET_LANG_ATTR);
  return written !== null && current === written
    ? element.getAttribute(BLOCK_SOURCE_LANG_ATTR)
    : current;
}
