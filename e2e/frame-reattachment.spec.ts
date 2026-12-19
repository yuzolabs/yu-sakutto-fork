import { expect, test, type ElementHandle } from '@playwright/test';
import { loadExtension, type LoadedExtension } from './extension';
import { FIXTURE_ORIGIN, commandPage, resetExtensionStorage } from './page';

/**
 * Translates a page with a same-origin iframe, then detaches that frame and
 * translates a new paragraph so a scan runs while it is disconnected. Returns
 * the same (now detached) frame element handle for reinsertion.
 */
async function detachWatchedFrame(extension: LoadedExtension, withPanel: boolean) {
  await resetExtensionStorage(extension.worker, {
    targetLanguage: 'ja',
    translationReveal: 'stream',
  });
  const page = await extension.context.newPage();
  await page.route(`${FIXTURE_ORIGIN}/review-frame.html`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html lang="en"><style>iframe{width:640px;height:120px}</style><p>There is a field of tall grass across the bridge outside town.</p>${withPanel ? '<div id="panel"></div>' : ''}<iframe srcdoc="<p>Here is a sentence in the first frame document.</p>"></iframe></html>`,
    }),
  );
  await page.goto(`${FIXTURE_ORIGIN}/review-frame.html`);
  await commandPage(extension.worker, page, 'toggle');
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.sakuttoState))
    .toBe('translated');

  const frame = await page.locator('iframe').elementHandle();
  if (!frame) throw new Error('missing iframe');
  await frame.evaluate((el) => {
    el.remove();
    const p = document.createElement('p');
    p.id = 'after';
    p.textContent = 'This paragraph appeared while the frame was detached.';
    document.body.append(p);
  });
  await expect(page.locator('#after')).toContainText('§ja§');
  return { frame, page };
}

/** Reinserts the detached frame, resolving only once its new document has loaded. */
async function reinsertFrame(frame: ElementHandle, srcdoc: string, shadowHost?: string) {
  await frame.evaluate(
    (el, { srcdoc, shadowHost }: { srcdoc: string; shadowHost: string | undefined }) => {
      const host = shadowHost ? document.querySelector(shadowHost) : document.body;
      const parent = shadowHost ? host?.attachShadow({ mode: 'open' }) : host;
      if (!host || !parent) throw new Error(`missing ${shadowHost ?? 'body'}`);
      const target = el as HTMLIFrameElement;
      return new Promise<void>((done) => {
        target.addEventListener('load', () => done(), { once: true });
        target.srcdoc = srcdoc;
        parent.append(target);
      });
    },
    { srcdoc, shadowHost },
  );
}

test('selection icon appears in a frame reinserted into the body after Restore', async () => {
  const extension = await loadExtension('en-US');
  try {
    const { frame, page } = await detachWatchedFrame(extension, false);
    await commandPage(extension.worker, page, 'restore');
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.sakuttoState))
      .toBeUndefined();

    await reinsertFrame(
      frame,
      '<p>Welcome back to the <span>garden</span> after a long winter.</p>',
    );
    await page.frameLocator('iframe').locator('span').dblclick();
    await expect
      .poll(() =>
        frame.evaluate(
          (el) => (el as HTMLIFrameElement).contentWindow?.getSelection()?.toString().trim() ?? '',
        ),
      )
      .toBe('garden');
    await expect(page.locator('sakutto-select')).toBeVisible();
    // The icon comes from passive selection handling, not a page retranslation.
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.sakuttoState))
      .toBeUndefined();
  } finally {
    await extension.close();
  }
});

test('frame appended to a newly attached shadow root is translated while translation is active', async () => {
  const extension = await loadExtension('en-US');
  try {
    const { frame, page } = await detachWatchedFrame(extension, true);

    // #panel pre-exists; only its shadow root is new, so the light DOM is untouched.
    await reinsertFrame(frame, '<p>Welcome back to the garden after a long winter.</p>', '#panel');
    await expect
      .poll(() =>
        page.evaluate(() => {
          const frame = document.querySelector('#panel')?.shadowRoot?.querySelector('iframe');
          return frame?.contentDocument?.querySelector('p')?.textContent ?? '';
        }),
      )
      .toContain('§ja§');
  } finally {
    await extension.close();
  }
});
