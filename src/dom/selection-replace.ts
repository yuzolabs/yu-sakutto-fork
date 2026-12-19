/** Marks the span we insert so scanning and mutation handling ignore it. */
export const SELECTION_REPLACE_ATTR = 'data-sakutto-selection';

// A whole form control or button would be detached while its translation is shown.
const INTERACTIVE_SELECTOR = 'input, textarea, select, button, [contenteditable]';

/**
 * Put `text` where `range` points, keeping the original nodes so the caller can undo it.
 *
 * `surroundContents` refuses a range that partially selects an element, which is the
 * common case for a selection that starts in one paragraph and ends in another. Returning
 * null there lets the caller fall back to the popup instead of splitting the page.
 */
export function replaceRangeText(doc: Document, range: Range, text: string): (() => void) | null {
  if (range.collapsed || !range.startContainer.isConnected) return null;
  if (range.cloneContents().querySelector(INTERACTIVE_SELECTOR) !== null) return null;

  const holder = doc.createElement('span');
  holder.setAttribute(SELECTION_REPLACE_ATTR, '');
  try {
    range.surroundContents(holder);
  } catch {
    return null;
  }

  // Move the original nodes back on undo so listeners and live form state survive.
  const originals = Array.from(holder.childNodes);
  holder.textContent = text;
  return () => {
    if (!holder.isConnected) return;
    const parent = holder.parentNode;
    holder.replaceWith(...originals);
    if (parent instanceof Node) parent.normalize();
  };
}
