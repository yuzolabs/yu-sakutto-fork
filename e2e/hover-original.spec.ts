import { expect, test, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { loadExtension } from './extension';
import {
  FIXTURE_ORIGIN,
  injectContentScript,
  invokeOnCommandPath,
  resetExtensionStorage,
  waitForContentSession,
  waitTranslated,
} from './page';

async function selectLead(page: Page): Promise<void> {
  await page.evaluate(() => {
    const lead = document.getElementById('lead');
    if (!lead) throw new Error('missing #lead');
    const range = document.createRange();
    range.selectNodeContents(lead);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  });
}

async function storedShowOriginalOnHover(worker: {
  evaluate<T>(fn: () => Promise<T>): Promise<T>;
}): Promise<boolean | undefined> {
  return worker.evaluate(async () => {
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
    const settings = stored.settings as { showOriginalOnHover?: boolean } | undefined;
    return settings?.showOriginalOnHover;
  });
}

test('replace view hides the original-text hover tooltip by default and the setting turns it on', async ({
  browserName,
}, testInfo) => {
  void browserName;
  const extension = await loadExtension('en-US');
  const artifactDir = join(testInfo.outputDir, 'hover-original');
  await mkdir(artifactDir, { recursive: true });
  try {
    await resetExtensionStorage(extension.worker, { targetLanguage: 'en' });
    const page = await extension.context.newPage();
    await page.setViewportSize({ width: 900, height: 520 });
    await page.goto(`${FIXTURE_ORIGIN}/article.html`);
    await injectContentScript(extension.worker, page);
    await waitForContentSession(extension.worker, page);
    await invokeOnCommandPath(extension.worker, page, 'toggle');
    await waitTranslated(page);

    await page.mouse.move(5, 5);
    await page.locator('#lead').hover();
    await expect(page.locator('sakutto-tip')).toBeHidden();
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(artifactDir, 'hover-after.png') });

    // Selection behavior is unchanged from main; only the hover tooltip is gated.
    await selectLead(page);
    await expect(page.locator('sakutto-select')).toBeVisible({ timeout: 15_000 });

    const options = await extension.context.newPage();
    await options.setViewportSize({ width: 1100, height: 760 });
    await options.goto(`chrome-extension://${extension.extensionId}/options.html#s-translate`);
    const toggle = options.locator('[data-sakutto="show-original-on-hover-switch"]');
    await expect(toggle).not.toBeChecked();
    await expect(
      options.getByText('Show the original text on hover in replace view'),
    ).toBeVisible();
    await options.locator('[data-sakutto="show-original-on-hover"]').scrollIntoViewIfNeeded();
    await options.screenshot({ path: join(artifactDir, 'hover-setting.png') });

    await toggle.check();
    await expect(toggle).toBeChecked();
    await expect.poll(() => storedShowOriginalOnHover(extension.worker)).toBe(true);
    await options.close();

    await page.bringToFront();
    await page.evaluate(() => {
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    await page.mouse.move(5, 5);
    await page.waitForTimeout(120);
    await page.locator('#lead').hover();
    await expect(page.locator('sakutto-tip')).toBeVisible();
    await page.screenshot({ path: join(artifactDir, 'hover-before.png') });

    const optionsAgain = await extension.context.newPage();
    await optionsAgain.goto(`chrome-extension://${extension.extensionId}/options.html#s-translate`);
    const toggleAgain = optionsAgain.locator('[data-sakutto="show-original-on-hover-switch"]');
    await expect(toggleAgain).toBeChecked();
    await toggleAgain.uncheck();
    await expect(toggleAgain).not.toBeChecked();
    await expect.poll(() => storedShowOriginalOnHover(extension.worker)).toBe(false);
    await optionsAgain.close();

    await page.bringToFront();
    await expect(page.locator('sakutto-tip')).toBeHidden();
    await page.close();
  } finally {
    await extension.close();
  }
});
