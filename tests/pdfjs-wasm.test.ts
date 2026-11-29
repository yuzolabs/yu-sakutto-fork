import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadPdfjs } from './support/open-fixture-pdf';

/**
 * pdf.js 6 fetches its JBIG2, CCITT fax and JPEG 2000 decoders, and its colour management
 * module, from `wasmUrl` the first time a document needs one. The extension points that at
 * `vendor/pdfjs/wasm/`, which `scripts/sync-pdfjs.mjs` fills from `pdfjs-dist/wasm/`. A
 * missing module is not an error: the page is drawn with the image missing instead, which no
 * text or layout test notices. So the decoders are exercised here against the packaged files.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packaged = resolve(root, 'public/vendor/pdfjs/build/pdf.min.mjs');
const describePackaged = existsSync(packaged) ? describe : describe.skip;

/** A one-page PDF with one image, drawn with the document's only operator. */
function imagePdf(image: { dictionary: string; bytes: Buffer }): Uint8Array {
  const encoder = new TextEncoder();
  const content = 'q 8 0 0 8 0 0 cm /Im1 Do Q';
  const objects: Uint8Array[] = [
    encoder.encode('<< /Type /Catalog /Pages 2 0 R >>'),
    encoder.encode('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    encoder.encode(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 8 8] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
    ),
    encoder.encode(`<< /Length ${String(content.length)} >>\nstream\n${content}\nendstream`),
    Buffer.concat([
      encoder.encode(
        `<< /Type /XObject /Subtype /Image ${image.dictionary} /Length ${String(image.bytes.length)} >>\nstream\n`,
      ),
      image.bytes,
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
  return new Uint8Array(Buffer.concat(parts));
}

/**
 * An 8×8 all-white CCITT Group 4 image. Each white row is one vertical-mode code for a run of
 * 8, which is the bit string `1`, so eight rows make one `0xff` byte.
 */
function ccittImage(): { dictionary: string; bytes: Buffer } {
  return {
    dictionary:
      '/Width 8 /Height 8 /BitsPerComponent 1 /ColorSpace /DeviceGray /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 8 /Rows 8 >>',
    bytes: Buffer.from([0xff]),
  };
}

/** An 8×8 grey JPEG 2000 codestream, 200 in every pixel, written by OpenJPEG 2.5. */
function jpeg2000Image(): { dictionary: string; bytes: Buffer } {
  return {
    dictionary: '/Width 8 /Height 8 /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /JPXDecode',
    bytes: Buffer.from(
      '/0//UQApAAAAAAAIAAAACAAAAAAAAAAAAAAACAAAAAgAAAAAAAAAAAABBwEB/1IADAAAAAEAAwQEAAH/XAANQEBISFBISFBISFD/ZAAlAAFDcmVhdGVkIGJ5IE9wZW5KUEVHIHZlcnNpb24gMi41LjT/kAAKAAAAAAAWAAH/k8+0CARPgICA/9k=',
      'base64',
    ),
  };
}

/** Resolves once pdf.js has put the decoded image on the page, or to `null` if it gave up. */
function decodedImage(
  page: { objs: { get: (name: string, callback: (value: unknown) => void) => void } },
  name: string,
): Promise<unknown> {
  return new Promise((resolveImage) => {
    page.objs.get(name, resolveImage);
  });
}

describePackaged('packaged pdf.js WebAssembly decoders', () => {
  it('ships every module pdf.js 6 fetches, with the JavaScript fallback beside each decoder', () => {
    const manifest = JSON.parse(
      readFileSync(resolve(root, 'public/vendor/pdfjs/pdfjs-build.json'), 'utf8'),
    ) as { files: Record<string, { sha256: string }> };
    const expected = [
      'wasm/jbig2.wasm',
      'wasm/jbig2_nowasm_fallback.js',
      'wasm/openjpeg.wasm',
      'wasm/openjpeg_nowasm_fallback.js',
      'wasm/qcms_bg.wasm',
    ];
    for (const file of expected) {
      expect(manifest.files[file], file).toBeDefined();
      expect(existsSync(resolve(root, 'public/vendor/pdfjs', file)), file).toBe(true);
    }
    // The JavaScript evaluator for PDF-embedded scripts is never shipped.
    expect(Object.keys(manifest.files).some((file) => file.includes('quickjs'))).toBe(false);
  });

  for (const [name, image] of [
    ['CCITT fax', ccittImage],
    ['JPEG 2000', jpeg2000Image],
  ] as const) {
    it(`decodes a ${name} image with the packaged modules`, async () => {
      const pdfjs = await loadPdfjs();
      const document = await pdfjs.getDocument({
        data: imagePdf(image()),
        useSystemFonts: false,
        isEvalSupported: false,
        // The same URL shape the reader passes, resolved against the source tree in a test.
        wasmUrl: `${pathToFileURL(resolve(root, 'public/vendor/pdfjs/wasm')).href}/`,
      }).promise;
      try {
        const page = (await document.getPage(1)) as {
          getOperatorList: () => Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
          objs: { get: (name: string, callback: (value: unknown) => void) => void };
        };
        const operators = await page.getOperatorList();
        const paint = operators.fnArray.indexOf(pdfjs.OPS.paintImageXObject ?? -1);
        expect(paint, 'the image is painted').toBeGreaterThan(-1);
        const imageName = operators.argsArray[paint]?.[0];
        expect(imageName).toBeTypeOf('string');

        const decoded = (await decodedImage(page, imageName as string)) as {
          width: number;
          height: number;
          data?: Uint8ClampedArray | Uint8Array;
        } | null;
        // A decoder that failed to load resolves the image as `null`.
        expect(decoded, `${name} decoded`).not.toBeNull();
        expect(decoded?.width).toBe(8);
        expect(decoded?.height).toBe(8);
        expect(decoded?.data?.length).toBeGreaterThan(0);
      } finally {
        await document.loadingTask.destroy();
      }
    });
  }
});
