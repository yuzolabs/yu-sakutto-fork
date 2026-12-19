// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { PageOverlay, textDirectionForLanguage, uiShadow, type OverlayLabels } from '@/dom/overlay';

const labels: OverlayLabels = {
  original: '原文',
  chromeNote: 'Chrome の内蔵翻訳',
  machine: 'PLaMo による機械翻訳です。',
  selectionPending: '翻訳しています…',
  selectionFailed: 'この選択範囲を翻訳できませんでした。',
  selectionTitle: '選択したテキスト',
  selectionIcon: '選択したテキストを翻訳します',
  selectionResize: '翻訳ポップアップの幅を変更します',
  selectionCopy: '訳文をコピー',
  selectionCopied: 'コピーしました',
  selectionCopyFailed: 'コピーできませんでした。',
  close: '閉じる',
  barHide: 'ページ翻訳バーを隠す',
  barHidden: 'ページ翻訳バーを隠しました。設定で再表示できます。',
  bilingualOn: '対訳オン',
  replaceOn: '置換オン',
  barLabel: '翻訳の進み具合',
  barProgress: (done: number, total: number) => `${String(done)} / ${String(total)}`,
  barRate: (tokens: string, segments: string) => `${tokens} tok/s · ${segments} seg/s`,
  barDone: '翻訳しました。',
  barPartial: (blocks: number) => `${String(blocks)} 件残り`,
  barOriginal: '原文に戻す',
  barAlways: '常に翻訳',
  barAlwaysOn: '常に翻訳中',
};

const rect = new DOMRect(40, 40, 200, 20);

describe('selection popup writing direction on RTL pages', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('dir');
    document.body.innerHTML = '';
  });

  it('sets LTR on the popup card and body for LTR translations on RTL pages', () => {
    document.documentElement.dir = 'rtl';
    const overlay = new PageOverlay(document, labels);
    overlay.showSelection(rect, '日本語の訳文です。', 'plamo', false, 'ja');

    const shadow = uiShadow(document.querySelector('sakutto-pop'));
    const card = shadow?.querySelector('.card.selection') as HTMLElement | null;
    const body = shadow?.querySelector('.body') as HTMLElement | null;
    expect(card?.dir).toBe('ltr');
    expect(body?.dir).toBe('ltr');
    expect(body?.lang).toBe('ja');
    overlay.destroy();
  });

  it('sets RTL on the translation body for RTL target languages while keeping UI chrome LTR', () => {
    const overlay = new PageOverlay(document, labels);
    overlay.showSelection(rect, 'مرحبا بالعالم', 'plamo', false, 'ar');

    const shadow = uiShadow(document.querySelector('sakutto-pop'));
    const card = shadow?.querySelector('.card.selection') as HTMLElement | null;
    const body = shadow?.querySelector('.body') as HTMLElement | null;
    expect(card?.dir).toBe('ltr');
    expect(body?.dir).toBe('rtl');
    expect(textDirectionForLanguage('he-IL')).toBe('rtl');
    expect(textDirectionForLanguage('fa')).toBe('rtl');
    expect(textDirectionForLanguage('ur')).toBe('rtl');
    expect(textDirectionForLanguage('en-US')).toBe('ltr');
    overlay.destroy();
  });

  it('keeps UI direction and clears target lang while pending or failed for an RTL target', () => {
    const overlay = new PageOverlay(document, labels);
    overlay.showSelection(rect, labels.selectionPending, 'plamo', true, 'ar');

    const shadow = uiShadow(document.querySelector('sakutto-pop'));
    const body = shadow?.querySelector('.body') as HTMLElement | null;
    expect(body?.dir).toBe('ltr');
    expect(body?.lang).toBe('');

    overlay.showSelection(rect, labels.selectionFailed, 'plamo', false, 'ar', true);
    expect(body?.dir).toBe('ltr');
    expect(body?.lang).toBe('');
    overlay.destroy();
  });
});
