import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { plantLicenseConsent } from '../../../e2e/folder-model-helpers.ts';
import { resetExtensionStorage } from '../../../e2e/page.ts';
import type { Run } from './model.ts';

type Chrome = {
  tabs: { query: (query: object) => Promise<Array<{ id?: number }>> };
  runtime: { sendMessage: (message: object) => Promise<{ opened?: boolean; reason?: string }> };
};
type Reader = {
  parsedPages: () => number[];
  coverage: (page: number) => Array<{ state: string; drawn: unknown; overflow: boolean }>;
};

export async function browserRepro(
  root: string,
  bytes: Uint8Array,
  page: number,
  output: string,
): Promise<NonNullable<Run['browser']>> {
  const profile = await mkdtemp(join(tmpdir(), 'sakutto-arxiv-'));
  const extension = join(root, '.output', 'chrome-mv3');
  const server = createServer((request, response) => {
    if (request.url !== '/paper.pdf') {
      response.writeHead(404).end();
      return;
    }
    response
      .writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': bytes.byteLength })
      .end(bytes);
  });
  const viewport = { width: 1280, height: 1080 };
  let context;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('PDF fixture server has no TCP port');
    const url = `http://127.0.0.1:${address.port}/paper.pdf`;
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      headless: true,
      viewport,
      locale: 'ja-JP',
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker', { timeout: 30_000 }));
    await resetExtensionStorage(worker, { targetLanguage: 'ja' });
    const extensionId = new URL(worker.url()).hostname;
    const helper = await context.newPage();
    await helper.goto(`chrome-extension://${extensionId}/popup.html`);
    await plantLicenseConsent(helper);
    const source = await context.newPage();
    await source.goto(url);
    const tabId = await worker.evaluate(
      async (pdf) =>
        (await (globalThis as unknown as { chrome: Chrome }).chrome.tabs.query({ url: pdf }))[0]
          ?.id,
      url,
    );
    if (tabId === undefined) throw new Error('The cached PDF tab did not open');
    const [reader, opened] = await Promise.all([
      context.waitForEvent('page', { timeout: 30_000 }),
      helper.evaluate(
        ({ tabId, url, pages }) =>
          (globalThis as unknown as { chrome: Chrome }).chrome.runtime.sendMessage({
            type: 'pdf:open',
            tabId,
            url,
            pages,
          }),
        { tabId, url, pages: page },
      ),
    ]);
    if (!opened.opened) throw new Error(`Sakutto PDF reader could not open: ${opened.reason}`);
    await reader.waitForURL(/reader\.html/u);
    await reader.bringToFront();
    const index = page - 1;
    const host = reader.locator(`.sakutto-page[data-page="${index}"]`);
    await host.scrollIntoViewIfNeeded({ timeout: 45_000 });
    const handle = await reader.waitForFunction(
      (index) => {
        const api = (globalThis as { __sakuttoPdf?: Reader }).__sakuttoPdf;
        if (!api?.parsedPages().includes(index)) return false;
        const entries = api.coverage(index);
        if (!entries.length || entries.some(({ state }) => state !== 'done' && state !== 'failed'))
          return false;
        return {
          blocks: entries.length,
          painted: entries.filter(({ drawn }) => drawn !== null).length,
          overflow: entries.filter(({ overflow }) => overflow).length,
          failed: entries.filter(({ state }) => state === 'failed').length,
        };
      },
      index,
      { timeout: 90_000 },
    );
    const counts = await handle.jsonValue();
    if (counts === false) throw new Error('No browser coverage available');
    await mkdir(output, { recursive: true });
    const screenshot = 'browser.png';
    await host.screenshot({
      path: join(output, screenshot),
      style: '.toolbar, [role="progressbar"] { visibility: hidden !important; }',
    });
    const version =
      context.browser()?.version() ?? (await reader.evaluate(() => navigator.userAgent));
    return {
      version,
      headless: true,
      viewport: `${viewport.width}×${viewport.height}`,
      outcome: JSON.stringify(counts),
      screenshot,
    };
  } finally {
    await context?.close();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true });
  }
}
