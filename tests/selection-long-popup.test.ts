// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUBBLE_STYLE,
  PageOverlay,
  SELECTION_LONG_BODY_MAX_HEIGHT,
  SELECTION_LONG_CHARS,
  SELECTION_LONG_WIDTH_EM,
  uiShadow,
  type OverlayLabels,
} from '@/dom/overlay';

const labels: OverlayLabels = {
  original: 'Original',
  chromeNote: 'Chrome built-in translation',
  machine: 'Machine translation by PLaMo.',
  selectionPending: 'Translating...',
  selectionFailed: 'Could not translate this selection.',
  selectionTitle: 'Selected text',
  selectionIcon: 'Translate selected text',
  selectionResize: 'Resize translation popup',
  selectionCopy: 'Copy translation',
  selectionCopied: 'Copied',
  selectionCopyFailed: 'Could not copy. Select and copy the text manually.',
  close: 'Close',
  barHide: 'Hide the page translation bar',
  barHidden: 'Page translation bar hidden. You can turn it back on in Settings.',
  bilingualOn: 'Bilingual on',
  replaceOn: 'Replace on',
  barLabel: 'Translation progress',
  barProgress: (done: number, total: number) => `${String(done)} / ${String(total)}`,
  barRate: (tokens: string, segments: string) => `${tokens} tok/s · ${segments} seg/s`,
  barDone: 'Translated.',
  barPartial: (blocks: number) => `${String(blocks)} remaining.`,
  barOriginal: 'Restore original',
  barAlways: 'Always translate this site',
  barAlwaysOn: 'Always translating this site.',
};

const rect = new DOMRect(40, 40, 200, 20);

function popCard(): HTMLElement {
  const host = document.querySelector('sakutto-pop');
  const shadow = uiShadow(host);
  const card = shadow?.querySelector('.card.selection');
  if (!(card instanceof HTMLElement)) throw new Error('missing selection popup card');
  return card;
}

describe('long selection popup sizing', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('keeps the compact card while pending or below the character threshold', () => {
    const overlay = new PageOverlay(document, labels);
    overlay.showSelection(rect, '', 'plamo', true, 'ja');
    expect(popCard().dataset.long).toBeUndefined();

    overlay.showSelection(rect, 'あ'.repeat(SELECTION_LONG_CHARS - 1), 'plamo', false, 'ja');
    expect(popCard().dataset.long).toBeUndefined();
    overlay.destroy();
  });

  it('marks the card as long at or above the threshold and clears it when shortened or hidden', () => {
    const overlay = new PageOverlay(document, labels);
    overlay.showSelection(rect, 'あ'.repeat(SELECTION_LONG_CHARS), 'plamo', false, 'ja');
    expect(popCard().dataset.long).toBe('1');

    overlay.showSelection(rect, '短い訳文です。', 'plamo', false, 'ja');
    expect(popCard().dataset.long).toBeUndefined();

    overlay.showSelection(rect, 'あ'.repeat(SELECTION_LONG_CHARS + 50), 'plamo', false, 'ja');
    expect(popCard().dataset.long).toBe('1');

    overlay.hideSelection();
    expect(popCard().dataset.long).toBeUndefined();
    overlay.destroy();
  });

  it('lets a user-resized width win over the automatic long-text width', () => {
    expect(BUBBLE_STYLE).toContain(
      `.card.selection[data-long]:not([data-resized]) {\n  max-width: min(${String(SELECTION_LONG_WIDTH_EM)}em, calc(100vw - 16px));`,
    );
    expect(BUBBLE_STYLE).toContain(
      `.card.selection[data-long] .body {\n  max-height: ${SELECTION_LONG_BODY_MAX_HEIGHT};`,
    );
  });
});
