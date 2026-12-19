import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { loadExtension } from './extension';

const PDF_SOURCE = resolve('bench/pdf/paper.pdf');

test.describe('reader stored PDF after license consent', () => {
  test('loads the same stored PDF once onboarding records consent', async () => {
    test.setTimeout(120_000);
    const extension = await loadExtension('en-US');
    try {
      const page = await extension.context.newPage();
      await page.goto(`chrome-extension://${extension.extensionId}/typed.html`);
      await page.getByRole('radio', { name: 'PDF', exact: true }).check();

      const readerPromise = extension.context.waitForEvent('page');
      await page.locator('#typed-pdf-file').setInputFiles(PDF_SOURCE);
      const reader = await readerPromise;
      await reader.waitForURL(/\/reader\.html\?id=/u, { timeout: 15_000 });
      const id = new URL(reader.url()).searchParams.get('id') ?? '';
      expect(id).toMatch(/^[0-9a-f-]{36}$/iu);
      await expect(reader.locator('#pages')).toHaveAttribute('data-phase', 'no-consent');
      // The hidden picker is not rendered before consent, so it cannot be reached by keyboard.
      await expect(reader.locator('#pdf-file')).toHaveCount(0);

      const onboardingPromise = extension.context.waitForEvent('page');
      await reader.getByRole('button', { name: 'Review the licence and start' }).click();
      const onboarding = await onboardingPromise;
      await onboarding.waitForURL(/\/onboarding\.html/u, { timeout: 15_000 });
      await onboarding.getByRole('button', { name: 'Agree to the license and start' }).click();

      // The consent write reaches the still-open reader through storage, and it opens the
      // stored id itself; the user does not pick the file again.
      await expect(reader.locator('#pages')).toHaveAttribute('data-phase', 'ready', {
        timeout: 30_000,
      });
      await expect(reader.locator('#pages .sakutto-page').first()).toBeVisible();
      await expect(reader.locator('#pdf-file')).toHaveCount(1);
      expect(new URL(reader.url()).searchParams.get('id')).toBe(id);
    } finally {
      await extension.close();
    }
  });
});
