import { expect, test, type Page } from '@playwright/test';
import { loadExtension } from './extension';
import {
  FIXTURE_ORIGIN,
  injectContentScript,
  invokeOnCommandPath,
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
});
