import { expect, test, type Page } from '@playwright/test';
import { loadExtension } from './extension';
import {
  FIXTURE_ORIGIN,
  injectContentScript,
  invokeOnCommandPath,
  openExtensionShadowRoots,
  resetExtensionStorage,
  waitForContentSession,
} from './page';

const LEAD = '今日はよく晴れています。';

async function selectLead(page: Page): Promise<void> {
  await page.evaluate(() => {
    const lead = document.getElementById('lead');
    if (!lead) throw new Error('missing #lead');
    const range = document.createRange();
    range.selectNodeContents(lead);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
}

test.describe('selection translation shown in place', () => {
  test('replaces the highlighted text and puts it back when the selection is dismissed', async ({
    browserName,
  }) => {
    void browserName;
    const extension = await loadExtension('en-US');
    try {
      await resetExtensionStorage(extension.worker, { selectionReplace: true });
      const page = await extension.context.newPage();
      await page.goto(`${FIXTURE_ORIGIN}/article.html`);
      await injectContentScript(extension.worker, page);
      await waitForContentSession(extension.worker, page);

      const lead = page.locator('#lead');
      await selectLead(page);
      await invokeOnCommandPath(extension.worker, page, 'selection');

      await expect(lead).toContainText('§en§');
      await expect(page.locator('sakutto-pop')).toBeHidden();

      await page.mouse.click(5, 5);
      await expect(lead).toHaveText(LEAD);
      await page.close();
    } finally {
      await extension.close();
    }
  });

  test('enables replacement in settings and translates across paragraphs and part of a link', async () => {
    const extension = await loadExtension('ja');
    try {
      await resetExtensionStorage(extension.worker);
      const options = await extension.context.newPage();
      await options.goto(`chrome-extension://${extension.extensionId}/options.html#s-translate`);
      const setting = options.locator('[data-sakutto="selection-replace"]');
      const toggle = setting.getByRole('switch');
      await expect(setting).toContainText('選択したテキストをその場で訳文に置き換える');
      await expect(setting).toContainText('テキストを選択し、表示される翻訳ボタン');
      await expect(toggle).not.toBeChecked();
      await toggle.check();
      await expect
        .poll(() =>
          extension.worker.evaluate(async () => {
            const { chrome } = globalThis as unknown as {
              chrome: {
                storage: {
                  local: {
                    get(key: string): Promise<{ settings?: { selectionReplace?: boolean } }>;
                  };
                };
              };
            };
            const { settings } = await chrome.storage.local.get('settings');
            return settings?.selectionReplace;
          }),
        )
        .toBe(true);

      const page = await extension.context.newPage();
      await page.goto(`${FIXTURE_ORIGIN}/article.html`);
      await openExtensionShadowRoots(extension.worker, page);
      await waitForContentSession(extension.worker, page);
      const article = page.locator('article');
      const original = await article.innerHTML();
      await article.evaluate((element) => {
        const start = element.querySelector('#lead')?.firstChild;
        const end = element.querySelector('#link a')?.firstChild;
        if (!start || !end) throw new Error('missing selection text');
        const range = document.createRange();
        range.setStart(start, 2);
        range.setEnd(end, 3);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });

      const translate = page.getByRole('button', { name: '選択したテキストを翻訳します' });
      await expect(translate).toBeVisible();
      await translate.click();
      await expect(page.locator('#lead [data-sakutto-selection]')).toContainText('§en§');
      await expect(page.locator('#link [data-sakutto-selection]').first()).toContainText('§en§');
      await expect(page.locator('#link a')).toHaveText('メント');
      await expect(page.locator('sakutto-pop')).toBeHidden();

      await page.keyboard.press('Escape');
      await expect.poll(() => article.innerHTML()).toBe(original);
    } finally {
      await extension.close();
    }
  });

  test('keeps heading and list-item translations separate and restores them together', async () => {
    const extension = await loadExtension('en-US');
    try {
      await resetExtensionStorage(extension.worker, { selectionReplace: true });
      const page = await extension.context.newPage();
      await page.goto(`${FIXTURE_ORIGIN}/article.html`);
      await waitForContentSession(extension.worker, page);
      const article = page.locator('article');
      const original = '<h2>仕事の変化</h2>\n<ul><li>最初の項目</li>\n<li>次の項目</li></ul>';
      await article.evaluate((element, html) => {
        element.innerHTML = html;
        const range = document.createRange();
        range.selectNodeContents(element);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
      }, original);

      await invokeOnCommandPath(extension.worker, page, 'selection');
      await expect(article.locator('h2')).toHaveText('§en§仕事の変化');
      await expect(article.locator('li')).toHaveText(['§en§最初の項目', '§en§次の項目']);
      await expect(page.locator('sakutto-pop')).toBeHidden();

      await page.keyboard.press('Escape');
      await expect.poll(() => article.innerHTML()).toBe(original);
    } finally {
      await extension.close();
    }
  });
});
