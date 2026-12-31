import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import { loadExtension } from './extension';

/** A completions server that answers with the output language named in the prompt. */
async function startEchoTargetServer() {
  const targets: string[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => (raw += chunk.toString('utf8')));
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      if (!request.url?.includes('/completions')) {
        response.end(JSON.stringify({ data: [{ id: 'mock' }] }));
        return;
      }
      const { prompt } = JSON.parse(raw) as { prompt: string };
      const target =
        /output<\|plamo:key\|>lang<\|plamo:val\|>([a-z-]+)/u.exec(prompt)?.[1] ?? 'unknown';
      targets.push(target);
      response.end(
        JSON.stringify({ choices: [{ text: `into-${target}`, finish_reason: 'stop' }] }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected a TCP address');
  return {
    url: `http://127.0.0.1:${String(address.port)}/v1`,
    targets,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test.describe('typed page automatic direction', () => {
  test('translates while typing and turns Japanese input toward English', async () => {
    const fake = await startEchoTargetServer();
    const extension = await loadExtension('ja');
    try {
      const page = await extension.context.newPage();
      await page.goto(`chrome-extension://${extension.extensionId}/typed.html`);
      await page.evaluate(
        async (settings) => {
          const chrome = (
            globalThis as unknown as {
              chrome: {
                storage: { local: { set(items: Record<string, unknown>): Promise<void> } };
              };
            }
          ).chrome;
          await chrome.storage.local.set({ settings });
        },
        {
          schemaVersion: 1,
          targetLanguage: 'ja',
          engineSource: 'local-server',
          localServerUrl: fake.url,
          localServerModel: 'mock',
          consent: {
            license: 'plamo-community',
            version: '2026-11-05',
            notice: '2026-11-06',
            acceptedAt: '2026-11-05T00:00:00.000Z',
            ageNoticeShown: true,
          },
        },
      );
      await page.reload();

      const source = page.locator('#typed-panel-text textarea');
      const picker = page.locator('#typed-panel-text select');
      const result = page.locator('output.result');

      await source.pressSequentially('こんにちは', { delay: 50 });
      await expect(picker).toHaveValue('en');
      await expect(result).toHaveText('into-en');
      expect(fake.targets).toEqual(['en']);

      await source.fill('See you tomorrow.');
      await expect(picker).toHaveValue('ja');
      await expect(result).toHaveText('into-ja');

      await source.fill('ReactのuseEffectについて教えて');
      await expect(picker).toHaveValue('en');
      await expect(result).toHaveText('into-en');

      // A target picked for this text is kept, and translated without the button.
      await picker.selectOption('ko');
      await expect(result).toHaveText('into-ko');

      await source.fill('');
      await expect(result).toHaveCount(0);

      // The automatic direction never rewrites the saved target.
      await picker.selectOption('ja');
      await source.fill('今日はいい天気ですね。');
      await expect(result).toHaveText('into-en');

      await page.getByRole('button', { name: '翻訳する向きを入れ替える' }).click();
      await expect(source).toHaveValue('into-en');
      await expect(picker).toHaveValue('ja');
      await expect(result).toHaveText('into-ja');
      const saved = await page.evaluate(async () => {
        const chrome = (
          globalThis as unknown as {
            chrome: {
              storage: {
                local: { get(key: string): Promise<{ settings: { targetLanguage: string } }> };
              };
            };
          }
        ).chrome;
        return (await chrome.storage.local.get('settings')).settings.targetLanguage;
      });
      expect(saved).toBe('ja');
    } finally {
      await extension.close();
      await fake.close();
    }
  });
});
