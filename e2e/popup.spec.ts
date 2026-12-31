import { expect, test, type Page } from '@playwright/test';
import { loadExtension } from './extension';
import { installOfficialModel } from './folder-model-helpers';
import {
  FIXTURE_ORIGIN,
  MARKER,
  resetExtensionStorage,
  tabIdForPage,
  waitForContentSession,
  waitTranslated,
} from './page';

type Loaded = Awaited<ReturnType<typeof loadExtension>>;

/**
 * A popup opened as a tab would look at itself, so its "which tab is active" question is
 * answered with the page under test.
 */
async function openPopupFor(extension: Loaded, page: Page): Promise<Page> {
  const tabId = await tabIdForPage(extension.worker, page);
  const popup = await extension.context.newPage();
  await popup.addInitScript(
    ({ id, url }) => {
      const api = (
        globalThis as unknown as {
          chrome: { tabs: { query: (q: Record<string, unknown>) => Promise<unknown[]> } };
        }
      ).chrome;
      const original = api.tabs.query.bind(api.tabs);
      api.tabs.query = (q) =>
        q.active === true && q.currentWindow === true
          ? Promise.resolve([{ id, url, active: true }])
          : original(q);
    },
    { id: tabId, url: page.url() },
  );
  await popup.goto(`chrome-extension://${extension.extensionId}/popup.html`);
  return popup;
}

test.describe('toolbar popup', () => {
  test('the main button translates, survives a double click, and restores', async () => {
    const extension = await loadExtension('en-US');
    try {
      await resetExtensionStorage(extension.worker);
      await installOfficialModel(extension);
      const page = await extension.context.newPage();
      await page.goto(`${FIXTURE_ORIGIN}/article.html`);
      await waitForContentSession(extension.worker, page);
      const popup = await openPopupFor(extension, page);

      const translate = popup.getByRole('button', { name: 'Translate this page' });
      await expect(translate).toBeEnabled();
      // A person's second click lands after the button has already turned into "restore".
      // It must not undo the translation; forced, because the button may still be busy.
      await translate.click();
      await popup.waitForTimeout(120);
      await popup
        .getByRole('button', { name: /^(Translate this page|Restore the original)$/ })
        .click({ force: true });
      await waitTranslated(page);
      await expect(page.locator('#lead')).toContainText(MARKER);

      const restore = popup.getByRole('button', { name: 'Restore the original' });
      await expect(restore).toBeEnabled();
      // Past the double-click window, the same button gives the original back.
      await popup.waitForTimeout(500);
      await restore.click();
      await expect(page.locator('#lead')).not.toContainText(MARKER);
      await expect(translate).toBeVisible();
    } finally {
      await extension.close();
    }
  });

  test('the show original on hover switch saves the preference', async () => {
    const extension = await loadExtension('en-US');
    try {
      await resetExtensionStorage(extension.worker);
      await installOfficialModel(extension);
      const page = await extension.context.newPage();
      await page.goto(`${FIXTURE_ORIGIN}/article.html`);
      await waitForContentSession(extension.worker, page);
      const popup = await openPopupFor(extension, page);

      const toggle = popup.locator('[data-sakutto="show-original-on-hover"]');
      await expect(toggle).not.toBeChecked();
      await toggle.check();
      await expect(toggle).toBeChecked();
      await expect
        .poll(async () =>
          extension.worker.evaluate(async () => {
            const chrome = (
              globalThis as unknown as {
                chrome: {
                  storage: {
                    local: { get(key: string): Promise<Record<string, unknown>> };
                  };
                };
              }
            ).chrome;
            const stored = await chrome.storage.local.get('settings');
            return (stored.settings as { showOriginalOnHover?: boolean } | undefined)
              ?.showOriginalOnHover;
          }),
        )
        .toBe(true);
    } finally {
      await extension.close();
    }
  });

  test('announces a pause instead of reporting that the page is busy translating', async () => {
    const extension = await loadExtension('en-US');
    try {
      await resetExtensionStorage(extension.worker);
      await installOfficialModel(extension);
      const page = await extension.context.newPage();
      await page.goto(`${FIXTURE_ORIGIN}/article.html`);
      await page.locator('html').evaluate((root) => {
        root.setAttribute('data-bench-pace', '{"ttfbMs":3000,"msPerChar":0,"deltas":0}');
      });
      await waitForContentSession(extension.worker, page);
      const popup = await openPopupFor(extension, page);

      await popup.getByRole('button', { name: 'Translate this page' }).click();
      const restore = popup.getByRole('button', { name: 'Restore the original' });
      const progress = popup.locator('.spoken[aria-live="polite"]');
      await expect(restore).toHaveAttribute('aria-busy', 'true');
      await expect(progress).toHaveText(/^Translating \d+ \/ \d+$/u);

      await popup.getByRole('button', { name: 'Pause translation' }).click();
      await expect(popup.getByRole('button', { name: 'Resume translation' })).toBeVisible();
      await expect(restore).toHaveAttribute('aria-busy', 'false');
      await expect(progress).toHaveText(/^Translation paused \d+ \/ \d+$/u);
    } finally {
      await extension.close();
    }
  });

  test('the shortcut list opens in place and hands the focus back', async () => {
    const extension = await loadExtension('en-US');
    try {
      await resetExtensionStorage(extension.worker);
      await installOfficialModel(extension);
      const page = await extension.context.newPage();
      await page.goto(`${FIXTURE_ORIGIN}/article.html`);
      await waitForContentSession(extension.worker, page);
      const popup = await openPopupFor(extension, page);

      const row = popup.getByRole('button', { name: 'Keyboard shortcuts' });
      await row.click();
      const list = popup.getByRole('region', { name: 'Keyboard shortcuts' });
      await expect(list.getByRole('listitem')).toHaveCount(4);
      await expect(popup.getByRole('button', { name: 'Translate this page' })).toHaveCount(0);

      const back = list.getByRole('button', { name: 'Close' });
      await expect(back).toBeFocused();
      await popup.keyboard.press('Enter');
      await expect(list).toHaveCount(0);
      await expect(row).toBeFocused();
    } finally {
      await extension.close();
    }
  });
});
