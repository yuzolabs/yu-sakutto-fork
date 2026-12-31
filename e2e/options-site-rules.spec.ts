import { expect, test, type Page } from '@playwright/test';
import { loadExtension } from './extension';
import { resetExtensionStorage } from './page';

interface StorageChrome {
  storage: {
    local: {
      get(key: string): Promise<Record<string, unknown>>;
    };
  };
}

async function storedSiteRules(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(async () => {
    const chrome = (globalThis as unknown as { chrome: StorageChrome }).chrome;
    const value = await chrome.storage.local.get('siteRules');
    return (value.siteRules ?? {}) as Record<string, unknown>;
  });
}

test.describe('options site rules', () => {
  test('adds and removes a per-site rule from the settings page', async () => {
    const extension = await loadExtension('en-US');
    try {
      await resetExtensionStorage(extension.worker);
      const options = await extension.context.newPage();
      await options.goto(`chrome-extension://${extension.extensionId}/options.html#s-sites`);
      await expect(options.getByText('Per-site translation', { exact: true })).toBeVisible();

      // Nothing to remove before a site is added.
      await expect(options.getByText('Sites you add appear here')).toBeVisible();

      await options.getByRole('button', { name: 'Add site' }).click();
      await options.getByLabel('Host name').fill('news.example');
      await options.locator('.add-site-dialog').getByRole('button', { name: 'Add site' }).click();
      await expect(options.locator('.sites .site-host')).toHaveText('news.example');

      await options.getByRole('button', { name: 'news.example Remove' }).click();
      await expect(options.getByText('Sites you add appear here')).toBeVisible();
      await expect(options.locator('.sites .site-host')).toHaveCount(0);
      expect(await storedSiteRules(options)).toEqual({});

      await options.getByRole('button', { name: 'Add site' }).click();
      await options.getByLabel('Host name').fill('news.example');
      await options.locator('.add-site-dialog').getByRole('button', { name: 'Add site' }).click();
      await expect(options.locator('.sites .site-host')).toHaveText('news.example');
      await options.close();
    } finally {
      await extension.close();
    }
  });

  test('removes only the row the reader asked about', async () => {
    const extension = await loadExtension('en-US');
    try {
      await resetExtensionStorage(extension.worker);
      const options = await extension.context.newPage();
      await options.goto(`chrome-extension://${extension.extensionId}/options.html#s-sites`);
      await expect(options.getByText('Per-site translation', { exact: true })).toBeVisible();

      for (const host of ['docs.example', 'news.example']) {
        await options.getByRole('button', { name: 'Add site' }).click();
        await options.getByLabel('Host name').fill(host);
        await options.locator('.add-site-dialog').getByRole('button', { name: 'Add site' }).click();
        await expect(options.locator('.add-site-dialog')).toBeHidden();
      }
      await expect(options.locator('.sites .site-host')).toHaveCount(2);

      await options.getByRole('button', { name: 'news.example Remove' }).click();
      await expect(options.locator('.sites .site-host')).toHaveText(['docs.example']);

      const rules = await storedSiteRules(options);
      expect(Object.keys(rules)).toEqual(['docs.example']);
      await options.close();
    } finally {
      await extension.close();
    }
  });
});
