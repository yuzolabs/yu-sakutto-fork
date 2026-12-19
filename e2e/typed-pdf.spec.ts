import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { loadExtension, type LoadedExtension } from './extension';
import { plantLicenseConsent } from './folder-model-helpers';
import { resetExtensionStorage } from './page';

const PDF_SOURCE = resolve('bench/pdf/paper.pdf');

function waitForPdfReader({ context, extensionId }: LoadedExtension) {
  const prefix = `chrome-extension://${extensionId}/reader.html?id=`;
  return context.waitForEvent('page', {
    predicate: (page) => page.url().startsWith(prefix),
    timeout: 15_000,
  });
}

test.describe('typed page local PDF handoff', () => {
  test('switches to PDF mode and opens a picked file in the reader', async () => {
    test.setTimeout(120_000);
    const extension = await loadExtension('en-US');
    try {
      const page = await extension.context.newPage();
      await page.goto(`chrome-extension://${extension.extensionId}/typed.html`);

      const textMode = page.getByRole('radio', { name: 'Text', exact: true });
      const pdfMode = page.getByRole('radio', { name: 'PDF', exact: true });
      await expect(textMode).toBeChecked();
      await expect(page.locator('textarea')).toBeVisible();

      await pdfMode.check();
      await expect(pdfMode).toBeChecked();
      await expect(page.locator('textarea')).toBeHidden();
      await expect(page.getByRole('heading', { name: 'Translate a PDF' })).toBeVisible();

      const readerPromise = waitForPdfReader(extension);
      await page.locator('#typed-pdf-file').setInputFiles(PDF_SOURCE);
      const reader = await readerPromise;
      await reader.waitForLoadState('load', { timeout: 15_000 });
      const id = new URL(reader.url()).searchParams.get('id') ?? '';
      expect(id).toMatch(/^[0-9a-f-]{36}$/iu);

      await expect(page.locator('[data-sakutto="typed-pdf-opened"]')).toBeVisible();
      await reader.close();
    } finally {
      await extension.close();
    }
  });

  test('labels the modes in Japanese with half-width PDF', async () => {
    const extension = await loadExtension('ja');
    try {
      const page = await extension.context.newPage();
      await page.goto(`chrome-extension://${extension.extensionId}/typed.html`);
      await expect(page.getByRole('radio', { name: 'テキスト', exact: true })).toBeChecked();
      await page.getByRole('radio', { name: 'PDF', exact: true }).check();
      await expect(page.getByRole('heading', { name: 'PDFを翻訳' })).toBeVisible();
      await expect(
        page.getByText('ここにPDFをドロップするか、ファイルを選んでください。'),
      ).toBeVisible();
    } finally {
      await extension.close();
    }
  });

  test('rejects a non-PDF and a damaged PDF without opening the reader', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sakutto-typed-pdf-'));
    const notPdf = join(directory, 'notes.txt');
    const damaged = join(directory, 'damaged.pdf');
    await writeFile(notPdf, 'This is not a PDF.');
    await writeFile(damaged, '<html>not a PDF body</html>');
    const extension = await loadExtension('en-US');
    try {
      const page = await extension.context.newPage();
      await page.goto(`chrome-extension://${extension.extensionId}/typed.html`);
      await page.getByRole('radio', { name: 'PDF', exact: true }).check();

      await page.locator('#typed-pdf-file').setInputFiles(notPdf);
      await expect(page.locator('[data-sakutto="typed-pdf-error"]')).toHaveText(
        'This file is not a PDF. Choose a PDF file.',
      );

      await page.locator('#typed-pdf-file').setInputFiles(damaged);
      await expect(page.locator('[data-sakutto="typed-pdf-error"]')).toHaveText(
        'The document could not be opened. It may be damaged, or protected by a password.',
      );
      expect(
        extension.context.pages().filter((item) => item.url().includes('/reader.html')),
      ).toHaveLength(0);
    } finally {
      await extension.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('recovers from a broken PDF with the reader file picker', async () => {
    test.setTimeout(120_000);
    const directory = await mkdtemp(join(tmpdir(), 'sakutto-typed-pdf-'));
    const broken = join(directory, 'broken.pdf');
    // The stored file passes the header check, so the typed page hands it off; pdf.js then
    // fails to open it and the reader shows its damaged-document state.
    await writeFile(broken, '%PDF-1.7\nthis is not a valid PDF body\n');
    const extension = await loadExtension('en-US');
    try {
      const page = await extension.context.newPage();
      await page.goto(`chrome-extension://${extension.extensionId}/typed.html`);
      await plantLicenseConsent(page);
      await page.getByRole('radio', { name: 'PDF', exact: true }).check();

      const readerPromise = waitForPdfReader(extension);
      await page.locator('#typed-pdf-file').setInputFiles(broken);
      const reader = await readerPromise;
      await reader.waitForLoadState('load', { timeout: 15_000 });
      await expect(reader.locator('#pages')).toHaveAttribute('data-phase', 'broken');
      await expect(
        reader.getByText(
          'The document could not be opened. It may be damaged, or protected by a password.',
        ),
      ).toBeVisible();

      const chooserPromise = reader.waitForEvent('filechooser');
      await reader.getByRole('button', { name: 'Choose a PDF file' }).click();
      const chooser = await chooserPromise;
      await chooser.setFiles(PDF_SOURCE);

      await expect(reader.locator('#pages')).toHaveAttribute('data-phase', 'ready');
      await expect(reader.locator('#pages .sakutto-page').first()).toBeVisible();
    } finally {
      await extension.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('hands off a PDF for a Chrome-only target when the built-in translator exists', async () => {
    test.setTimeout(120_000);
    const extension = await loadExtension('en-US');
    try {
      await resetExtensionStorage(extension.worker, { targetLanguage: 'cs' });
      const page = await extension.context.newPage();
      await page.goto(`chrome-extension://${extension.extensionId}/typed.html`);
      await page.getByRole('radio', { name: 'PDF', exact: true }).check();

      const picker = page.locator('#typed-panel-pdf select');
      await expect(picker).toHaveValue('cs');
      await expect(picker.locator('option[value="cs"]')).toHaveCount(1);
      await expect(page.locator('[data-sakutto="typed-pdf-chrome-only"]')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Choose a PDF file' })).toBeEnabled();
      await expect(page.locator('#typed-pdf-file')).toBeEnabled();

      const readerPromise = waitForPdfReader(extension);
      await page.locator('#typed-pdf-file').setInputFiles(PDF_SOURCE);
      const reader = await readerPromise;
      await reader.waitForLoadState('load', { timeout: 15_000 });
      const id = new URL(reader.url()).searchParams.get('id') ?? '';
      expect(id).toMatch(/^[0-9a-f-]{36}$/iu);
      await expect(page.locator('[data-sakutto="typed-pdf-opened"]')).toBeVisible();
      await reader.close();
    } finally {
      await extension.close();
    }
  });
});
