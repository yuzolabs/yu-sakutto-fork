import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { chromium } from '@playwright/test';

export interface RenderPdfPngOptions {
  root: string;
  pdfBytes: Uint8Array;
  /** Render scale factor (default 2 for crisp HiDPI PR screenshots). */
  scale?: number;
}

/**
 * Renders every page of an exported PDF buffer into crisp PNG buffers using the repo's pinned
 * `pdfjs-dist` inside headless Chromium. No external network or system binaries required.
 */
export async function renderPdfToPngs(options: RenderPdfPngOptions): Promise<Uint8Array[]> {
  const require = createRequire(join(options.root, 'package.json'));
  const pdfjsDir = dirname(require.resolve('pdfjs-dist/build/pdf.mjs'));
  const [pdfJs, pdfWorkerJs] = await Promise.all([
    readFile(join(pdfjsDir, 'pdf.mjs')),
    readFile(join(pdfjsDir, 'pdf.worker.mjs')),
  ]);
  const scale = options.scale ?? 2;

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:white}</style></head><body><canvas id="c"></canvas></body></html>`;

  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    } else if (url === '/pdf.mjs') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(pdfJs);
    } else if (url === '/pdf.worker.mjs') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(pdfWorkerJs);
    } else if (url === '/doc.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(options.pdfBytes);
    } else {
      res.writeHead(404).end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const browser = await chromium.launch({ headless: true });
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('PNG render server has no TCP port.');
    const origin = `http://127.0.0.1:${addr.port}`;
    const page = await browser.newPage({ viewport: { width: 1400, height: 1800 } });
    await page.goto(origin);

    const numPages = await page.evaluate(async () => {
      const modulePath = '/pdf.mjs';
      const pdfjs = (await import(modulePath)) as {
        GlobalWorkerOptions: { workerSrc: string };
        getDocument: (url: string) => { promise: Promise<{ numPages: number }> };
      };
      pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.mjs';
      const doc = await pdfjs.getDocument('/doc.pdf').promise;
      (globalThis as unknown as { __doc: unknown }).__doc = doc;
      return doc.numPages;
    });

    const pngs: Uint8Array[] = [];
    for (let pageNumber = 1; pageNumber <= numPages; pageNumber++) {
      const dataUrl = await page.evaluate(
        async ({ num, renderScale }) => {
          const doc = (
            globalThis as unknown as {
              __doc: {
                getPage: (n: number) => Promise<{
                  getViewport: (o: { scale: number }) => { width: number; height: number };
                  render: (o: {
                    canvasContext: CanvasRenderingContext2D;
                    viewport: { width: number; height: number };
                  }) => { promise: Promise<void> };
                }>;
              };
            }
          ).__doc;
          const pdfPage = await doc.getPage(num);
          const viewport = pdfPage.getViewport({ scale: renderScale });
          const canvas = document.getElementById('c') as HTMLCanvasElement;
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('2D canvas context unavailable.');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await pdfPage.render({ canvasContext: ctx, viewport }).promise;
          return canvas.toDataURL('image/png');
        },
        { num: pageNumber, renderScale: scale },
      );
      const base64 = dataUrl.slice('data:image/png;base64,'.length);
      pngs.push(new Uint8Array(Buffer.from(base64, 'base64')));
    }
    return pngs;
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
