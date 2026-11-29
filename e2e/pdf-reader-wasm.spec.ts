import { expect, test, type Page } from '@playwright/test';
import { loadExtension, type LoadedExtension } from './extension';
import { plantLicenseConsent } from './folder-model-helpers';
import { resetExtensionStorage } from './page';

/**
 * pdf.js 6 keeps its JBIG2, CCITT fax and JPEG 2000 decoders, and its colour management
 * module, in WebAssembly files it loads from `wasmUrl` the first time a page needs one. A
 * page in an extension can only read them from the packaged `vendor/pdfjs/wasm/`, and a module
 * that cannot be read does not raise: the page is drawn with the image missing. The reader is
 * therefore opened on a document with such an image and the canvas is checked for ink.
 */

/**
 * An 8×8 all-black CCITT Group 4 image. Each row is one vertical-mode code for a run of
 * 8, and the code's bit is 1 for a white run and 0 for a black one, so eight black rows are
 * one `0x00` byte.
 */
const CCITT_FAX_BYTES = Buffer.from([0x00]);

/** An 8×8 grey JPEG 2000 codestream, 200 in every pixel, written by OpenJPEG 2.5. */
const JPEG2000_BYTES = Buffer.from(
  '/0//UQApAAAAAAAIAAAACAAAAAAAAAAAAAAACAAAAAgAAAAAAAAAAAABBwEB/1IADAAAAAEAAwQEAAH/XAANQEBISFBISFBISFD/ZAAlAAFDcmVhdGVkIGJ5IE9wZW5KUEVHIHZlcnNpb24gMi41LjT/kAAKAAAAAAAWAAH/k8+0CARPgICA/9k=',
  'base64',
);

/** A one-page PDF whose only content is one image, 400 points wide and tall. */
function imagePdf(dictionary: string, bytes: Buffer): Buffer {
  const content = 'q 400 0 0 400 100 220 cm /Im1 Do Q';
  const encoder = new TextEncoder();
  const objects: Uint8Array[] = [
    encoder.encode('<< /Type /Catalog /Pages 2 0 R >>'),
    encoder.encode('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    encoder.encode(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
    ),
    encoder.encode(`<< /Length ${String(content.length)} >>\nstream\n${content}\nendstream`),
    Buffer.concat([
      encoder.encode(
        `<< /Type /XObject /Subtype /Image /Width 8 /Height 8 ${dictionary} /Length ${String(bytes.length)} >>\nstream\n`,
      ),
      bytes,
      encoder.encode('\nendstream'),
    ]),
  ];

  const parts = [encoder.encode('%PDF-1.4\n')];
  const offsets: number[] = [];
  let length = parts[0]?.length ?? 0;
  objects.forEach((body, index) => {
    const chunk = Buffer.concat([
      encoder.encode(`${String(index + 1)} 0 obj\n`),
      body,
      encoder.encode('\nendobj\n'),
    ]);
    offsets.push(length);
    parts.push(chunk);
    length += chunk.length;
  });
  const startxref = length;
  const xref = [
    'xref',
    `0 ${String(objects.length + 1)}`,
    '0000000000 65535 f ',
    ...offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n `),
  ].join('\n');
  parts.push(
    encoder.encode(
      `${xref}\ntrailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(startxref)}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(parts);
}

const IMAGES = [
  {
    name: 'CCITT fax',
    dictionary:
      '/BitsPerComponent 1 /ColorSpace /DeviceGray /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 8 /Rows 8 >>',
    bytes: CCITT_FAX_BYTES,
    // A black image on white paper: the page's centre is dark, and would stay light if the
    // decoder were missing and the image skipped.
    centre: { red: 0, green: 0, blue: 0 },
  },
  {
    name: 'JPEG 2000',
    dictionary: '/BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /JPXDecode',
    bytes: JPEG2000_BYTES,
    // The codestream is grey 200, drawn over white paper.
    centre: { red: 200, green: 200, blue: 200 },
  },
] as const;

/** Writes a PDF into the extension's private file system the way the background does. */
async function storePdf(extension: LoadedExtension, bytes: Buffer, name: string): Promise<string> {
  return extension.worker.evaluate(
    async ({ bytes, name }) => {
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle('pdf', { create: true });
      const id = crypto.randomUUID();
      const handle = await directory.getFileHandle(`${id}.pdf`, { create: true });
      // Playwright's `evaluate` takes JSON, so the bytes travel as base64 and are decoded here.
      const binary = atob(bytes);
      const data = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) data[index] = binary.charCodeAt(index);
      const writable = await handle.createWritable();
      await writable.write(data as unknown as FileSystemWriteChunkType);
      await writable.close();
      const meta = await directory.getFileHandle(`${id}.json`, { create: true });
      const metaWriter = await meta.createWritable();
      await metaWriter.write(JSON.stringify({ name }));
      await metaWriter.close();
      return id;
    },
    { bytes: bytes.toString('base64'), name },
  );
}

interface Pixel {
  red: number;
  green: number;
  blue: number;
  /** 0 on a canvas the reader has not drawn yet; 255 once the page is on it. */
  alpha: number;
}

/**
 * Reads the pixel at the centre of the page's canvas. The reader draws the page on the tab's
 * device pixel ratio and scales the canvas to the page's box, so the point is found from the
 * canvas's pixel size rather than its CSS size. The compare panes hold copies of this canvas,
 * so the page's own canvas is the one to read.
 */
async function centrePixel(page: Page, selector: string): Promise<Pixel> {
  return page.evaluate((selector) => {
    const canvas = document.querySelector<HTMLCanvasElement>(selector);
    if (!canvas) throw new Error(`no ${String(selector)}`);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no 2d context');
    const x = Math.floor(canvas.width / 2);
    const y = Math.floor(canvas.height / 2);
    const data = context.getImageData(x, y, 1, 1).data;
    return { red: data[0] ?? 0, green: data[1] ?? 0, blue: data[2] ?? 0, alpha: data[3] ?? 0 };
  }, selector);
}

function channel(actual: number, expected: number): number {
  return Math.abs(actual - expected);
}

for (const image of IMAGES) {
  test(`the PDF reader draws a ${image.name} image from the packaged decoders`, async () => {
    test.setTimeout(120_000);
    const extension = await loadExtension('en-US');
    try {
      await resetExtensionStorage(extension.worker, { targetLanguage: 'en' });
      // The reader opens a document without a model, but not before the licence is accepted.
      const options = await extension.context.newPage();
      await options.goto(`chrome-extension://${extension.extensionId}/options.html`);
      await plantLicenseConsent(options);
      await options.close();
      const id = await storePdf(extension, imagePdf(image.dictionary, image.bytes), 'scan.pdf');

      const wasmRequests: string[] = [];
      extension.context.on('request', (request) => {
        if (request.url().includes('/vendor/pdfjs/')) wasmRequests.push(request.url());
      });

      const reader = await extension.context.newPage();
      await reader.goto(`chrome-extension://${extension.extensionId}/reader.html?id=${id}`);
      await expect(reader.locator('#pages[data-phase="ready"]')).toHaveAttribute(
        'data-phase',
        'ready',
        { timeout: 60_000 },
      );
      // The reader draws the page on the canvas in its translated pane; the original pane
      // only holds a copy while compare is on.
      const pageCanvas = '.sakutto-page__pane--translated .sakutto-page__canvas';
      await expect(reader.locator(pageCanvas)).toHaveCount(1);
      // The reader draws a page once it is near the viewport, which is after the phase turns
      // `ready`. Until then the canvas is blank and transparent, so the pixel's alpha is what
      // tells a drawn page from an undrawn one.
      await expect
        .poll(
          async () => {
            const pixel = await centrePixel(reader, pageCanvas);
            return (
              pixel.alpha === 255 &&
              channel(pixel.red, image.centre.red) <= 8 &&
              channel(pixel.green, image.centre.green) <= 8 &&
              channel(pixel.blue, image.centre.blue) <= 8
            );
          },
          { timeout: 30_000 },
        )
        .toBe(true);

      // Every decoder the page needed came from the package, not from the network.
      const outside = wasmRequests.filter((url) => !url.startsWith('chrome-extension://'));
      expect(outside).toEqual([]);
      expect(wasmRequests.some((url) => /\/vendor\/pdfjs\/wasm\/[^/]+\.wasm$/.test(url))).toBe(
        true,
      );
      await reader.close();
    } finally {
      await extension.close();
    }
  });
}
