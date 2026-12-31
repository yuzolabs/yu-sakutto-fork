import { expect, test } from '@playwright/test';
import { loadExtension } from './extension';
import { installOfficialModel } from './folder-model-helpers';
import {
  injectContentScript,
  openExtensionShadowRoots,
  resetExtensionStorage,
  tabIdForPage,
  waitForContentSession,
} from './page';

interface ChromeInWorker {
  storage: {
    local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
  };
  tabs: {
    query(query: Record<string, unknown>): Promise<Array<{ id?: number }>>;
    captureVisibleTab(windowId: number, options: unknown): Promise<string>;
  };
  contextMenus: { onClicked: { dispatch(info: unknown, tab: unknown): void } };
}

test('translates a dragged screen region', async () => {
  test.setTimeout(60_000);
  const extension = await loadExtension('en-US');
  try {
    await resetExtensionStorage(extension.worker);
    await extension.worker.evaluate(async () => {
      const chrome = (globalThis as unknown as { chrome: ChromeInWorker }).chrome;
      const stored = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({
        settings: {
          ...(stored.settings ?? {}),
          schemaVersion: 1,
          selectedOcrTier: 'standard',
          consent: {
            license: 'plamo-community',
            version: '2026-11-05',
            notice: '2026-11-06',
            acceptedAt: '2026-11-05T00:00:00.000Z',
            ageNoticeShown: true,
          },
        },
      });
    });
    const page = await extension.context.newPage();
    await page.goto('http://127.0.0.1:4173/article.html');
    await openExtensionShadowRoots(extension.worker, page);
    await injectContentScript(extension.worker, page);
    await waitForContentSession(extension.worker, page);
    // Text drawn on a canvas is reachable only through the screenshot.
    await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 600;
      canvas.height = 200;
      canvas.style.cssText = 'position:fixed;left:40px;top:40px;z-index:10';
      const draw = canvas.getContext('2d');
      if (!draw) throw new Error('no 2d context');
      draw.fillStyle = '#fff';
      draw.fillRect(0, 0, 600, 200);
      draw.fillStyle = '#000';
      draw.font = 'bold 48px sans-serif';
      draw.fillText('OPEN THE GATE', 40, 110);
      document.body.append(canvas);
    });
    // Playwright cannot grant activeTab, so the capture itself is replaced by a
    // screenshot of the same untouched page.
    const shot = (await page.screenshot()).toString('base64');
    await extension.worker.evaluate(async (data) => {
      const chrome = (globalThis as unknown as { chrome: ChromeInWorker }).chrome;
      chrome.tabs.captureVisibleTab = async () => 'data:image/png;base64,' + data;
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      chrome.contextMenus.onClicked.dispatch({ menuItemId: 'translate-region' }, tab);
    }, shot);

    const selector = page.locator('[data-sakutto-region-select]');
    await expect(selector).toBeAttached();
    await page.mouse.move(60, 80);
    await page.mouse.down();
    await page.mouse.move(520, 180, { steps: 5 });
    await page.screenshot({ path: test.info().outputPath('region-selecting.png') });
    await page.mouse.up();
    await expect(selector).not.toBeAttached();

    const panel = page.locator('[data-sakutto-image-translation]');
    // The fixture build's recognizer returns fixed text; this covers the path, not OCR.
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              document
                .querySelector('[data-sakutto-image-translation]')
                ?.shadowRoot?.querySelector('.body')?.textContent ?? null,
          ),
        { timeout: 30_000 },
      )
      .toContain('§en§LOCAL TRANSLATION NOTES');
    await expect(panel).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('region-result.png') });
  } finally {
    await extension.close();
  }
});

test('the popup button closes the popup and opens the selector on the page', async () => {
  const extension = await loadExtension('en-US');
  try {
    await resetExtensionStorage(extension.worker);
    await installOfficialModel(extension);
    const page = await extension.context.newPage();
    await page.goto('http://127.0.0.1:4173/article.html');
    const tabId = await tabIdForPage(extension.worker, page);

    const popup = await extension.context.newPage();
    // A popup opened as a tab would look at itself, so answer with the page under test.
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
    await popup.setViewportSize({ width: 380, height: 600 });
    await popup.goto(`chrome-extension://${extension.extensionId}/popup.html`);

    const button = popup.locator('[data-sakutto=popup-translate-region]');
    await expect(button).toBeEnabled();
    await popup.screenshot({
      path: test.info().outputPath('region-popup.png'),
      animations: 'disabled',
      fullPage: true,
    });
    const closed = popup.waitForEvent('close');
    await button.click();
    await closed;

    const selector = page.locator('[data-sakutto-region-select]');
    await expect(selector).toBeAttached();
    await page.bringToFront();
    await page.keyboard.press('Escape');
    await expect(selector).not.toBeAttached();
  } finally {
    await extension.close();
  }
});
