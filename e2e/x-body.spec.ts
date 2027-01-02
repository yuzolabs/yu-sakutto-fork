import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type Worker,
} from '@playwright/test';
import type { FakePace } from '../src/dom/fake-engine';
import { loadExtension } from './extension';
import { installOfficialModel } from './folder-model-helpers';
import { commandPage, openExtensionShadowRoots, resetExtensionStorage, tabIdForPage } from './page';

const FIXTURE_DIR = join(import.meta.dirname, 'fixtures');
const X_BODY_HTML = readFileSync(join(FIXTURE_DIR, 'x-body.html'), 'utf8');
const X_ARTICLE_HTML = readFileSync(join(FIXTURE_DIR, 'x-article.html'), 'utf8');
/** What the fake engine puts in front of a Japanese translation. */
const MARK = '§ja§';

/** The Grok-translated post as X first draws it, to add a newly loaded post later. */
const GROK_POST = (() => {
  const start = X_BODY_HTML.indexOf(
    '<article data-testid="tweet" role="article" tabindex="0" id="post-grok">',
  );
  const end = X_BODY_HTML.indexOf('</article>', start) + '</article>'.length;
  return X_BODY_HTML.slice(start, end);
})();

interface ExtensionChrome {
  tabs: { sendMessage(tabId: number, message: unknown): Promise<unknown> };
  storage: {
    local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
  };
}

interface ViewState {
  active: boolean;
  scope?: string;
  stopped?: boolean;
  pending: number;
}

/**
 * The timeline with the multi-line post drawn the way logged-in X draws it: the post text
 * paints its own newlines (`white-space: pre-wrap`), so each line is translated on its own.
 * Its markup holds no indentation, which that style would paint as blank lines.
 */
const X_BODY_PREWRAP_HTML = X_BODY_HTML.replace(
  /(<article [^>]*id="post-multiline"[\s\S]*?)<div dir="auto" lang="en" data-testid="tweetText">[\s\S]*?<\/div>/u,
  '$1<div dir="auto" lang="en" data-testid="tweetText" class="r-whitespace-pre-wrap" ' +
    'style="white-space: pre-wrap"><span>Shipping today.&#10;&#10;Thanks to all testers.&#10;</span>' +
    '<a href="/hashtag/release" dir="ltr" role="link">#release</a></div>',
);

/**
 * Serves the synthetic timeline for any x.com page and the Article for an Article path.
 * A pace makes the fake engine take a measurable time over each request, so the order the
 * page sends them in can be read while the translation runs.
 */
async function mockX(
  context: BrowserContext,
  pace?: FakePace,
  timeline = X_BODY_HTML,
): Promise<void> {
  const withPace = (html: string): string =>
    pace === undefined
      ? html
      : html.replace(
          '<html lang="ja">',
          `<html lang="ja" data-bench-pace='${JSON.stringify(pace)}'>`,
        );
  const article = withPace(X_ARTICLE_HTML);
  const home = withPace(timeline);
  await context.route('https://x.com/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: path.includes('/article/') ? article : home,
    });
  });
}

/**
 * Notes each block as the page sends it to the model. A block is marked
 * `data-sakutto-pending` when its request starts, so the order of those marks is the order
 * of the requests, whatever the engine does afterwards.
 */
async function recordRequestStarts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const starts: string[] = [];
    (window as unknown as { requestStarts: string[] }).requestStarts = starts;
    const seen = new WeakSet<Element>();
    const label = (element: Element): string =>
      (element.textContent ?? '').replace(/\s+/gu, ' ').trim();
    new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target;
        if (!(target instanceof Element) || seen.has(target)) continue;
        if (!target.hasAttribute('data-sakutto-pending')) continue;
        seen.add(target);
        starts.push(label(target));
      }
    }).observe(document.documentElement, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-sakutto-pending'],
    });
  });
}

function requestStarts(page: Page): Promise<string[]> {
  return page.evaluate(
    () => (window as unknown as { requestStarts: string[] }).requestStarts ?? [],
  );
}

async function pageState(worker: Worker, page: Page): Promise<ViewState> {
  const tabId = await tabIdForPage(worker, page);
  return worker.evaluate(async (tabId) => {
    const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
    return (await chrome.tabs.sendMessage(tabId, { type: 'page:state' })) as ViewState;
  }, tabId);
}

async function setSiteRules(worker: Worker, rules: Record<string, unknown>): Promise<void> {
  await worker.evaluate(async (rules) => {
    const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
    await chrome.storage.local.set({ siteRules: rules });
  }, rules);
}

async function setXBodySetting(worker: Worker, on: boolean): Promise<void> {
  await worker.evaluate(async (on) => {
    const chrome = (globalThis as unknown as { chrome: ExtensionChrome }).chrome;
    const stored = await chrome.storage.local.get('settings');
    const settings = (stored.settings ?? {}) as Record<string, unknown>;
    await chrome.storage.local.set({ settings: { ...settings, translateXBody: on } });
  }, on);
}

async function presses(page: Page): Promise<Record<string, number>> {
  return page.evaluate(
    () =>
      JSON.parse(document.documentElement.dataset.fixturePresses ?? '{}') as Record<string, number>,
  );
}

function postText(page: Page, selector: string) {
  return page.locator(`${selector} [data-testid="tweetText"]`).first();
}

const ALL_PRESSES = { 'post-grok:post': 1, 'post-note:post': 1, 'post-note:note': 1 };

/**
 * Waits until an element stays put. A translation fades and glides in as it is shown, a post
 * above that is translated again pushes the ones below it, and a scroll is reported a frame
 * after it happens. Any of them under a resting pointer moves the text away from it or hides
 * the hover tooltip. At rest means no animation running and the same place for ten frames;
 * a paused animation that holds a block's height never finishes and moves nothing.
 */
async function waitAtRest(target: Locator): Promise<void> {
  await target.evaluate(
    (element) =>
      new Promise<void>((resolve) => {
        let last = Number.NaN;
        let still = 0;
        const step = (): void => {
          const top = element.getBoundingClientRect().top;
          const moving = document
            .getAnimations()
            .some((animation) => animation.playState === 'running');
          still = !moving && top === last ? still + 1 : 0;
          last = top;
          if (still >= 10) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
  );
}

/**
 * Scrolls the post with a Community Note into view. Grok translations are only turned off
 * near the screen, and this post sits below the first screen of the timeline.
 */
async function revealNotePost(page: Page): Promise<void> {
  await page.locator('#post-note').scrollIntoViewIfNeeded();
  await expect.poll(async () => presses(page)).toEqual(ALL_PRESSES);
}

/** Waits until every visible X text the fixture holds has settled. */
async function waitTranslated(page: Page): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('data-sakutto-state', /translated|partial/);
}

/**
 * Opens the toolbar popup as a tab. Such a tab would ask about itself when it looks for the
 * active tab, so that question is answered with the x.com page under test.
 */
async function openPopupFor(
  extension: Awaited<ReturnType<typeof loadExtension>>,
  page: Page,
): Promise<Page> {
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

async function openTimeline(
  context: BrowserContext,
  worker: Worker,
  options: { translateXBody: boolean; timeline?: string; pace?: FakePace },
): Promise<Page> {
  await mockX(context, options.pace, options.timeline);
  await resetExtensionStorage(worker, {
    targetLanguage: 'ja',
    translateXBody: options.translateXBody,
  });
  const page = await context.newPage();
  await page.goto('https://x.com/home');
  return page;
}

test.describe('X post translation', () => {
  test('turns off Grok translations and translates only foreign X text', async () => {
    const extension = await loadExtension('ja');
    try {
      const page = await openTimeline(extension.context, extension.worker, {
        translateXBody: true,
      });
      // The background injects the content script into the x.com tab on its own.
      await waitTranslated(page);
      // Only the post on the first screen had its Grok translation turned off so far.
      expect(await presses(page)).toEqual({ 'post-grok:post': 1 });

      // Scrolling further turns off the next ones, once per item, and they are translated.
      await revealNotePost(page);
      await expect(postText(page, '#post-grok')).toContainText(MARK);
      await expect(postText(page, '#post-grok')).toContainText(
        'The original post is written in English.',
      );
      await expect(postText(page, '#post-note')).toContainText(MARK);
      await expect(page.locator('[data-testid="birdwatch-pivot"] > div[dir]')).toContainText(MARK);
      // A foreign post X never translated, a quoted post and an article preview.
      await expect(postText(page, '#post-untranslated')).toContainText(MARK);
      await expect(postText(page, '[data-fixture="quote-foreign"]')).toContainText(MARK);
      await expect(
        page.locator('#post-article-preview [data-testid="article-cover-image"] + div'),
      ).toContainText(MARK);

      // Text already in the target language stays as it is, Grok's own included.
      await expect(postText(page, '#post-japanese')).not.toContainText('§');
      await expect(postText(page, '[data-fixture="quote-grok"]')).not.toContainText('§');
      // Names, trends, polls, link cards and X's own labels are not X text.
      for (const selector of [
        '#post-grok [data-testid="User-Name"]',
        '[data-testid="trend"]',
        '[data-testid="cardPoll"]',
        '[data-testid="card.wrapper"]',
        'nav[aria-label="Primary"]',
      ]) {
        await expect(page.locator(selector).first()).not.toContainText('§');
      }
      // The page language belongs to X; a scoped run leaves it alone.
      await expect(page.locator('html')).toHaveAttribute('lang', 'ja');

      const state = await pageState(extension.worker, page);
      expect(state.scope).toBe('x-body');
      expect(state.active).toBe(true);
      await expect(page.locator('sakutto-bar')).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.style.paddingTop)).toBe('');
      await expect(page.locator('sakutto-status')).toHaveAttribute(
        'aria-label',
        'X本文翻訳の進み具合',
      );
    } finally {
      await extension.close();
    }
  });

  test('translates the foreign primary post on the new status detail markup', async () => {
    const extension = await loadExtension('ja');
    try {
      const detailHtml = `<!doctype html><html lang="ja"><head><title>X</title></head><body>
        <main><ul data-virtualized><li data-index="0"><div><div data-navigation-stop>
          <article><div><div><div><div>
            <div lang="en" dir="auto" class="whitespace-pre-wrap"><span>Detail post written in English.</span></div>
          </div></div></div></div>
          <a aria-current="page" href="/writer/status/123">Permalink</a>
          </article>
        </div></div></li></ul></main>
      </body></html>`;
      await mockX(extension.context, undefined, detailHtml);
      await resetExtensionStorage(extension.worker, {
        targetLanguage: 'ja',
        translateXBody: true,
      });
      const page = await extension.context.newPage();
      await page.goto('https://x.com/writer/status/123');

      await expect(page.locator('main article div[dir="auto"].whitespace-pre-wrap')).toHaveText(
        `${MARK}Detail post written in English.`,
      );
    } finally {
      await extension.close();
    }
  });

  test('restores a remounted virtual reply without another engine request', async () => {
    const extension = await loadExtension('ja');
    try {
      const replyInner =
        '<article role="none"><div><div lang="en" dir="auto" class="whitespace-pre-wrap">[laugh]</div></div></article>';
      const detailHtml = `<!doctype html><html lang="ja"><head><title>X</title></head><body>
        <main><ul data-virtualized>
          <li data-index="0"><div role="article" data-href="/writer/status/201">${replyInner}</div></li>
          <li data-index="1"><div role="article" data-href="/writer/status/202">${replyInner.replace('[laugh]', '[applause]')}</div></li>
        </ul></main>
      </body></html>`;
      await mockX(extension.context, undefined, detailHtml);
      await resetExtensionStorage(extension.worker, {
        targetLanguage: 'ja',
        translateXBody: true,
      });
      const page = await extension.context.newPage();
      await page.goto('https://x.com/writer/status/201');

      await expect(page.locator('html')).toHaveAttribute('data-bench-sound-tag-translations', '2');
      await expect(page.locator('li[data-index="0"] .whitespace-pre-wrap')).toHaveText(
        `${MARK}[laugh]`,
      );

      await page.locator('li[data-index="0"] > div[role="article"]').evaluate((node) => {
        node.remove();
      });
      await page.waitForTimeout(300);
      await page.locator('li[data-index="0"]').evaluate((li, html) => {
        li.insertAdjacentHTML('beforeend', html);
      }, `<div role="article" data-href="/writer/status/201">${replyInner}</div>`);

      await expect(page.locator('li[data-index="0"] .whitespace-pre-wrap')).toHaveText(
        `${MARK}[laugh]`,
      );
      await expect(page.locator('html')).toHaveAttribute('data-bench-sound-tag-translations', '2');
    } finally {
      await extension.close();
    }
  });

  test('retries ignored Grok presses after a status detail reload', async () => {
    const extension = await loadExtension('ja');
    try {
      const detailHtml = `<!doctype html><html lang="ja"><body>
        <article>
          <div><div><button>原文を表示</button></div></div>
          <div dir="auto" class="whitespace-pre-wrap">Grok 翻訳</div>
          <a aria-current="page" href="/writer/status/123">Permalink</a>
        </article>
        <script>
          const button = document.querySelector('button');
          const body = document.querySelector('.whitespace-pre-wrap');
          const reloaded = performance.getEntriesByType('navigation')[0].type === 'reload';
          let attempts = 0;
          button.addEventListener('click', () => {
            button.dataset.attempts = String(++attempts);
            if (reloaded && attempts <= 2) return;
            button.textContent = '翻訳を表示';
            body.lang = 'en';
            body.textContent = 'Detail post written in English.';
          });
        </script>
      </body></html>`;
      await mockX(extension.context, undefined, detailHtml);
      await resetExtensionStorage(extension.worker, { targetLanguage: 'ja', translateXBody: true });
      const page = await extension.context.newPage();
      await page.goto('https://x.com/writer/status/123');
      const body = page.locator('article .whitespace-pre-wrap');
      await expect(body).toHaveText(`${MARK}Detail post written in English.`);

      await page.reload();
      await expect(page.locator('article button')).toHaveAttribute('data-attempts', '3');
      await expect(body).toHaveText(`${MARK}Detail post written in English.`);
    } finally {
      await extension.close();
    }
  });

  test('presses once per item and stops and resumes from the page command', async () => {
    const extension = await loadExtension('ja');
    try {
      const page = await openTimeline(extension.context, extension.worker, {
        translateXBody: true,
      });
      await waitTranslated(page);
      await revealNotePost(page);
      await expect(postText(page, '#post-note')).toContainText(MARK);

      // The reader switches one post back to Grok's translation; Sakutto leaves it.
      await page.locator('#post-grok button[aria-label="翻訳を表示"]').click();
      await expect(postText(page, '#post-grok')).toHaveText('元のポストは英語で書かれています。');
      await page.waitForTimeout(600);
      await expect(postText(page, '#post-grok')).toHaveText('元のポストは英語で書かれています。');
      expect((await presses(page))['post-grok:post']).toBe(1);

      // The popup's page button sends `restore` while translated: it stops for this tab.
      await commandPage(extension.worker, page, 'restore');
      await expect.poll(async () => (await pageState(extension.worker, page)).stopped).toBe(true);
      const stopped = await pageState(extension.worker, page);
      expect(stopped.active).toBe(false);
      expect(stopped.scope).toBe('x-body');
      await expect(postText(page, '#post-note')).not.toContainText('§');
      await expect(postText(page, '#post-note')).toContainText('这是一条用中文写的帖子。');

      // While stopped, a newly loaded post still gets its original back but no translation.
      await page.evaluate((html) => {
        const cell = document.createElement('div');
        cell.setAttribute('data-testid', 'cellInnerDiv');
        cell.innerHTML = html
          .replace('id="post-grok"', 'id="post-new"')
          .replace(/\/status\/1001/g, '/status/1099');
        document.querySelector('[aria-label="Timeline: Your Home Timeline"]')?.append(cell);
      }, GROK_POST);
      await page.locator('#post-new').scrollIntoViewIfNeeded();
      await expect.poll(async () => (await presses(page))['post-new:post']).toBe(1);
      await expect(postText(page, '#post-new')).toHaveText(
        'The original post is written in English.',
      );

      // The page button again: it resumes, and the new post is translated.
      await commandPage(extension.worker, page, 'toggle');
      await expect(postText(page, '#post-new')).toContainText(MARK);
      const resumed = await pageState(extension.worker, page);
      expect(resumed.active).toBe(true);
      expect(resumed.stopped).toBeUndefined();
      expect((await presses(page))['post-new:post']).toBe(1);
    } finally {
      await extension.close();
    }
  });

  test('shows a transient rate pill during slow X runs and reports rate in the popup', async () => {
    const extension = await loadExtension('ja');
    try {
      await installOfficialModel(extension);
      const page = await openTimeline(extension.context, extension.worker, {
        translateXBody: true,
        pace: { ttfbMs: 350, msPerChar: 8, deltas: 2 },
      });

      await expect(page.locator('sakutto-bar')).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.style.paddingTop)).toBe('');

      const status = page.locator('sakutto-status');
      await expect(status).toBeVisible({ timeout: 5000 });
      await expect(status).toContainText('翻訳中');
      expect(await status.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none');

      await waitTranslated(page);
      await expect(status).toContainText('tok/s');
      await expect(status).not.toContainText('翻訳しました');
      await expect(status).toBeHidden({ timeout: 5000 });

      const popup = await openPopupFor(extension, page);
      const rate = popup.locator('[data-sakutto="page-rate"]');
      await expect(rate).toBeVisible();
      await expect(rate).toContainText('tok/s');
      const height = await popup
        .locator('main.popup')
        .evaluate((main) => main.getBoundingClientRect().height);
      expect(height).toBeLessThanOrEqual(600);
    } finally {
      await extension.close();
    }
  });

  test('stops and resumes from the popup, which says what it translates on x.com', async () => {
    const extension = await loadExtension('en-US');
    try {
      const page = await openTimeline(extension.context, extension.worker, {
        translateXBody: true,
      });
      // Without a model the popup shows only the download gate.
      await installOfficialModel(extension);
      await waitTranslated(page);
      const popup = await openPopupFor(extension, page);

      const stop = popup.getByRole('button', { name: 'Stop X post translation' });
      await expect(stop).toBeEnabled();
      const scope = popup.locator('[data-sakutto="x-body-hint"]');
      await expect(scope).toHaveText(
        'On x.com, only post text, Community Notes, and Articles are translated, not the whole page.',
      );
      const paused = popup.locator('[data-sakutto="x-body-stopped"]');
      await expect(paused).toHaveCount(0);

      // Past the guard that keeps a double click from undoing a start.
      await popup.waitForTimeout(500);
      await stop.click();
      await expect.poll(async () => (await pageState(extension.worker, page)).stopped).toBe(true);
      await expect(postText(page, '#post-grok')).toHaveText(
        'The original post is written in English.',
      );
      const resume = popup.getByRole('button', { name: 'Resume X post translation' });
      await expect(resume).toBeEnabled();
      await expect(paused).toBeVisible();
      await expect(scope).toBeVisible();
      // Both notes at once still fit the 600px a popup may be tall.
      const height = await popup
        .locator('main.popup')
        .evaluate((main) => main.getBoundingClientRect().height);
      expect(height).toBeLessThanOrEqual(600);
      const wideFontHeight = await popup.locator('main.popup').evaluate((main) => {
        main.style.setProperty('--font-sans', '"DejaVu Sans", sans-serif');
        const measured = main.getBoundingClientRect().height;
        main.style.removeProperty('--font-sans');
        return measured;
      });
      expect(wideFontHeight).toBeLessThanOrEqual(600);

      await resume.click();
      await expect.poll(async () => (await pageState(extension.worker, page)).active).toBe(true);
      await expect(postText(page, '#post-grok')).toContainText(MARK);
      await expect(stop).toBeVisible();
      await expect(paused).toHaveCount(0);
    } finally {
      await extension.close();
    }
  });

  test('stops for a never rule and right away when the setting turns off', async () => {
    const extension = await loadExtension('en-US');
    try {
      const page = await openTimeline(extension.context, extension.worker, {
        translateXBody: true,
      });
      await waitTranslated(page);
      await revealNotePost(page);
      await expect(postText(page, '#post-grok')).toContainText(MARK);
      await expect(page.locator('sakutto-bar')).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.style.paddingTop)).toBe('');
      await expect(page.locator('sakutto-status')).toHaveAttribute(
        'aria-label',
        'X post translation progress',
      );

      await setSiteRules(extension.worker, { 'x.com': { host: 'x.com', auto: 'never' } });
      await expect(postText(page, '#post-grok')).not.toContainText('§');
      await expect.poll(async () => (await pageState(extension.worker, page)).scope).toBe('page');
      expect((await pageState(extension.worker, page)).active).toBe(false);

      await setSiteRules(extension.worker, {});
      await expect(postText(page, '#post-grok')).toContainText(MARK);

      await setXBodySetting(extension.worker, false);
      await expect(postText(page, '#post-grok')).not.toContainText('§');
      // The original X already shows stays; Grok's translation is not brought back.
      await expect(postText(page, '#post-grok')).toHaveText(
        'The original post is written in English.',
      );
      expect(await presses(page)).toEqual(ALL_PRESSES);
      const off = await pageState(extension.worker, page);
      expect(off.active).toBe(false);
      expect(off.scope).toBe('page');
    } finally {
      await extension.close();
    }
  });

  test('keeps the lines of a multi-line post that X paints without <br>', async () => {
    const extension = await loadExtension('ja');
    try {
      const page = await openTimeline(extension.context, extension.worker, {
        translateXBody: true,
      });
      await waitTranslated(page);
      await page.locator('#post-multiline').scrollIntoViewIfNeeded();
      const post = postText(page, '#post-multiline');
      await expect(post).toContainText(MARK);

      // How many line boxes the post's text span is painted on.
      const paintedLines = () =>
        post.evaluate((element) => element.querySelector('span')?.getClientRects().length ?? 0);

      // innerText follows the rendering, so the newlines are still painted as line breaks.
      expect(await post.innerText()).toBe(
        `${MARK}Shipping today.\n\nThanks to all testers.\n${MARK}#release`,
      );
      expect(await post.locator('br').count()).toBe(0);
      const translatedLines = await paintedLines();

      // Back to the original: the text node gets its own newlines back.
      await commandPage(extension.worker, page, 'restore');
      await expect.poll(async () => (await pageState(extension.worker, page)).stopped).toBe(true);
      await expect(post).not.toContainText('§');
      expect(await post.innerText()).toBe('Shipping today.\n\nThanks to all testers.\n#release');
      expect(await post.evaluate((element) => element.querySelector('span')?.textContent)).toBe(
        'Shipping today.\n\nThanks to all testers.\n',
      );
      const originalLines = await paintedLines();
      expect(originalLines).toBeGreaterThanOrEqual(3);
      expect(translatedLines).toBe(originalLines);
    } finally {
      await extension.close();
    }
  });

  test('shows the original of the line under the pointer in a multi-line post', async () => {
    const extension = await loadExtension('ja');
    try {
      const page = await openTimeline(extension.context, extension.worker, {
        translateXBody: false,
        timeline: X_BODY_PREWRAP_HTML,
      });
      // The tooltip lives in a closed shadow root; open it for this test before the content
      // script arrives, which it does once the setting turns on.
      await openExtensionShadowRoots(extension.worker, page);
      await setXBodySetting(extension.worker, true);
      await waitTranslated(page);
      // Every Grok translation on the way down is turned off and translated again first: each
      // one changes the height of a post above and moves the multi-line post.
      await revealNotePost(page);
      // The multi-line post is the last one on the timeline. Room below it lets it scroll to
      // the middle of the screen, so its last line is not cut off at the bottom edge.
      await page.addStyleTag({ content: 'main { padding-bottom: 100vh; }' });
      await page
        .locator('#post-multiline')
        .evaluate((element) => element.scrollIntoView({ block: 'center' }));
      const post = postText(page, '#post-multiline');
      // One request per line, each painted back on its own line.
      await expect
        .poll(() => post.innerText())
        .toBe(`${MARK}Shipping today.\n\n${MARK}Thanks to all testers.\n${MARK}#release`);
      await waitTranslated(page);
      await waitAtRest(post);

      // The middle of a piece of painted text, where the reader's pointer would be.
      const pointAt = (needle: string) =>
        post.evaluate((element, needle) => {
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const index = (node.nodeValue ?? '').indexOf(needle);
            if (index < 0) continue;
            const range = document.createRange();
            range.setStart(node, index);
            range.setEnd(node, index + needle.length);
            const rect = range.getClientRects()[0];
            if (!rect) break;
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          }
          throw new Error(`missing painted text ${needle}`);
        }, needle);
      const tip = page.locator('sakutto-tip');
      const original = tip.locator('.body');

      const second = await pointAt('Thanks to all testers.');
      await page.mouse.move(second.x, second.y);
      await expect(original).toHaveText('Thanks to all testers.');
      const secondTop = (await tip.boundingBox())?.y;

      // Both lines are in one text node, so only the pointer's moves tell them apart. The
      // tooltip follows the pointer to the line above.
      const first = await pointAt('Shipping today.');
      await page.mouse.move(first.x, first.y);
      await expect(original).toHaveText('Shipping today.');
      expect((await tip.boundingBox())?.y).toBeLessThan(secondTop ?? 0);

      const tag = await pointAt('#release');
      await page.mouse.move(tag.x, tag.y);
      await expect(original).toHaveText('#release');

      // Off the post, the tooltip goes away.
      const viewport = page.viewportSize();
      await page.mouse.move((viewport?.width ?? 1280) - 4, (viewport?.height ?? 720) - 4);
      await expect(tip).toBeHidden();

      // A keyboard reader on the hashtag link gets the line of that link.
      await post.locator('a[href="/hashtag/release"]').focus();
      await expect(original).toHaveText('#release');
      await expect(tip).toBeVisible();
    } finally {
      await extension.close();
    }
  });

  test('translates the title, headings, paragraphs, lists and captions of an Article', async () => {
    const extension = await loadExtension('ja');
    try {
      await mockX(extension.context);
      await resetExtensionStorage(extension.worker, { targetLanguage: 'ja', translateXBody: true });
      const page = await extension.context.newPage();
      await page.goto('https://x.com/fixture_kappa/article/2001');
      await waitTranslated(page);

      const article = page.locator('[data-testid="twitterArticleReadView"]');
      await expect(article.locator('[data-testid="twitter-article-title"]')).toContainText(MARK);
      for (const text of [
        'Running a translation model locally',
        'Why it matters',
        'Nothing leaves the browser.',
        'It keeps working offline.',
        'A laptop running the model without a network.',
        'A closing paragraph that is long enough',
      ]) {
        await expect(
          article.locator('[data-block="true"]', { hasText: text }).last(),
        ).toContainText(MARK);
      }
      await expect(
        article.locator('[data-block="true"]', { hasText: '最後の段落' }),
      ).not.toContainText('§');
      await expect(article.locator('[itemprop="author"]')).not.toContainText('§');
      await expect(article.locator('[data-testid="UserCell"]')).not.toContainText('§');
    } finally {
      await extension.close();
    }
  });

  test('translates an Article from its first block, headings and short paragraphs first', async () => {
    const extension = await loadExtension('ja');
    try {
      await mockX(extension.context, { ttfbMs: 200, msPerChar: 4, deltas: 0 });
      await resetExtensionStorage(extension.worker, {
        targetLanguage: 'ja',
        translateXBody: false,
      });
      const page = await extension.context.newPage();
      await page.goto('https://x.com/fixture_kappa/article/2001');
      // The closing paragraph is the one block long enough to read as prose by its length
      // alone. It sits far below the first screen; every other block of the Article is on it.
      await page.addStyleTag({
        content: '[data-block][data-offset-key="i-0-0"] { margin-top: 2400px; }',
      });
      await recordRequestStarts(page);

      await setXBodySetting(extension.worker, true);
      await waitTranslated(page);

      // Every block of the Article reader is a `div`, heading or not, and all but the
      // closing paragraph are shorter than the length that reads as prose on a whole page.
      // Inside the X scope they all count as body copy, so the first screen goes first in
      // reading order and the long paragraph far below waits for it.
      expect(await requestStarts(page)).toEqual([
        'Notes on translating text on your own computer',
        'Running a translation model locally keeps your text on the device.',
        'Why it matters',
        'Nothing leaves the browser.',
        'It keeps working offline.',
        'A laptop running the model without a network.',
        // The closing paragraph, whose text the fixture gives in full.
        'A closing paragraph that is long enough to read as prose by its length alone, the way a whole-page translation ranks a block, so that the order it is translated in shows whether the short blocks above it are treated the same.',
      ]);
      const article = page.locator('[data-testid="twitterArticleReadView"]');
      await expect(
        article.locator('[data-block="true"]', { hasText: 'A closing paragraph' }),
      ).toContainText(MARK);
      await expect(
        article.locator('[data-block="true"]', { hasText: 'Why it matters' }),
      ).toContainText(MARK);
    } finally {
      await extension.close();
    }
  });

  test('starts from the settings switch on an open x.com tab without a reload', async () => {
    const extension = await loadExtension('ja');
    try {
      const page = await openTimeline(extension.context, extension.worker, {
        translateXBody: false,
      });
      await page.waitForTimeout(800);
      await expect(page.locator('html')).not.toHaveAttribute('data-sakutto-state', /.+/);
      expect(await presses(page)).toEqual({});

      const options = await extension.context.newPage();
      await options.goto(`chrome-extension://${extension.extensionId}/options.html`);
      const toggle = options.locator('[data-sakutto="x-body"]');
      await expect(toggle).toBeVisible();
      await expect(toggle).not.toBeChecked();
      await expect(options.getByText('X本文翻訳', { exact: true })).toBeVisible();
      await toggle.check();
      await expect(toggle).toBeChecked();
      await expect(options.locator('[data-sakutto="x-body-denied"]')).toHaveCount(0);
      await options.close();

      await waitTranslated(page);
      await expect(postText(page, '#post-grok')).toContainText(MARK);
      expect((await presses(page))['post-grok:post']).toBe(1);
    } finally {
      await extension.close();
    }
  });

  test('starts from the onboarding ready checkbox on an open x.com tab without a reload', async () => {
    const extension = await loadExtension('ja');
    try {
      const page = await openTimeline(extension.context, extension.worker, {
        translateXBody: false,
      });
      await installOfficialModel(extension);

      const onboarding = await extension.context.newPage();
      await onboarding.goto(`chrome-extension://${extension.extensionId}/onboarding.html`);
      await expect(onboarding.locator('[data-sakutto="x-body"]')).toHaveCount(0);
      await onboarding.getByRole('button', { name: 'ライセンスに同意して開始' }).click();
      await expect(onboarding.getByRole('heading', { name: '準備ができました。' })).toBeVisible({
        timeout: 30_000,
      });

      const toggle = onboarding.locator('[data-sakutto="x-body"]');
      await expect(toggle).toBeVisible();
      await expect(toggle).not.toBeChecked();
      await expect(onboarding.getByText('X本文翻訳', { exact: true })).toBeVisible();
      await toggle.check();
      await expect(toggle).toBeChecked();
      await expect(onboarding.locator('[data-sakutto="x-body-denied"]')).toHaveCount(0);

      const options = await extension.context.newPage();
      await options.goto(`chrome-extension://${extension.extensionId}/options.html`);
      await expect(options.locator('[data-sakutto="x-body"]')).toBeChecked();
      await options.close();
      await onboarding.close();

      await waitTranslated(page);
      await expect(postText(page, '#post-grok')).toContainText(MARK);
      expect((await presses(page))['post-grok:post']).toBe(1);
    } finally {
      await extension.close();
    }
  });
});
