import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_PDF_BYTES } from '@/shared/pdf';
import {
  classifyFetchedPdf,
  fileNameFrom,
  openPdfFromUrl,
  pdfFetchUrl,
  storedPdfRecord,
  storePdfBytes,
  sweepStoredPdfs,
} from '@/background/pdf-store';

describe('PDF store records', () => {
  it('stores the file name and not the URL', () => {
    const record = storedPdfRecord('paper.pdf');
    expect(JSON.parse(record)).toEqual({ name: 'paper.pdf' });
    expect(record).not.toContain('http');
    expect(record).not.toContain('token');
  });

  it('classifies an oversized body as too-large', () => {
    const header = new TextEncoder().encode('%PDF-1.7\n');
    expect(classifyFetchedPdf(header, MAX_PDF_BYTES + 1)).toBe('too-large');
    expect(classifyFetchedPdf(header, header.byteLength)).toBe('ok');
    expect(classifyFetchedPdf(new TextEncoder().encode('<html>'), 10)).toBe('not-pdf');
  });

  it('rejects bytes without the PDF header before writing to the store', async () => {
    await expect(storePdfBytes(new TextEncoder().encode('<html>'), 'notes.pdf')).resolves.toEqual({
      ok: false,
      reason: 'not-pdf',
    });
  });
});

describe('fileNameFrom', () => {
  function responseWithDisposition(disposition: string): Response {
    return new Response(null, { headers: { 'content-disposition': disposition } });
  }

  it('prefers the RFC 6266 UTF-8 filename over the ASCII fallback', () => {
    const response = responseWithDisposition(
      'attachment; filename="paper.pdf"; filename*=UTF-8\'\'%E7%A0%94%E7%A9%B6%E8%AB%96%E6%96%87.pdf',
    );
    expect(fileNameFrom('https://example.org/download', response)).toBe('研究論文.pdf');
  });

  it('finds case-insensitive extended parameters with whitespace and a language tag', () => {
    const response = responseWithDisposition(
      "attachment; FILENAME* = utf-8'en'%E7%A0%94%E7%A9%B6.pdf ; filename=paper.pdf",
    );
    expect(fileNameFrom('https://example.org/download', response)).toBe('研究.pdf');
  });

  it('decodes an ISO-8859-1 extended filename', () => {
    const response = responseWithDisposition(
      'attachment; filename="fallback.pdf"; filename*=ISO-8859-1\'\'caf%E9.pdf',
    );
    expect(fileNameFrom('https://example.org/download', response)).toBe('café.pdf');
  });

  it('falls back when extended percent decoding fails or the charset is unsupported', () => {
    for (const extended of ["UTF-8''%E0%A4%A", "UTF-8''bad%ZZ.pdf", "KOI8-R''paper.pdf"]) {
      const response = responseWithDisposition(
        `attachment; filename*=${extended}; filename="fallback.pdf"`,
      );
      expect(fileNameFrom('https://example.org/download', response)).toBe('fallback.pdf');
    }
  });

  it('reads a quoted fallback containing a semicolon and preserves literal malformed escapes', () => {
    expect(
      fileNameFrom(
        'https://example.org/download',
        responseWithDisposition('attachment; filename="paper; 100% draft.pdf"'),
      ),
    ).toBe('paper; 100% draft.pdf');
  });

  it('uses only a sanitized basename from either filename parameter', () => {
    const extended = responseWithDisposition(
      "attachment; filename*=UTF-8''..%2F..%2Fprivate%2Freport%0A.pdf",
    );
    expect(fileNameFrom('https://example.org/download', extended)).toBe('report.pdf');

    const fallback = responseWithDisposition('attachment; filename="..\\\\..\\\\report.pdf"');
    expect(fileNameFrom('https://example.org/download', fallback)).toBe('report.pdf');
  });

  it('falls back to a URL basename and then to the generic name', () => {
    expect(fileNameFrom('https://example.org/files/room%20guide', new Response())).toBe(
      'room guide.pdf',
    );
    expect(fileNameFrom('not a URL', new Response())).toBe('document.pdf');
  });
});

describe('pdfFetchUrl', () => {
  it('rewrites a GitHub blob preview URL to the raw document route', () => {
    expect(
      pdfFetchUrl(
        'https://github.com/MiniMax-AI/MiniMax-M4/blob/main/docs/MiniMax_M4_Technical_Report.pdf?plain=1#page=2',
      ),
    ).toBe(
      'https://github.com/MiniMax-AI/MiniMax-M4/raw/main/docs/MiniMax_M4_Technical_Report.pdf',
    );
  });

  it('leaves other PDF URLs unchanged', () => {
    for (const url of [
      'https://example.org/paper.pdf',
      'https://github.com/owner/repo/raw/main/paper.pdf',
      'https://raw.githubusercontent.com/owner/repo/main/paper.pdf',
      'not a URL',
    ]) {
      expect(pdfFetchUrl(url)).toBe(url);
    }
  });
});

describe('openPdfFromUrl reasons', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns too-large from the content-length header without storing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(null, {
            status: 200,
            headers: { 'content-length': String(MAX_PDF_BYTES + 8) },
          }),
      ),
    );
    await expect(openPdfFromUrl('https://example.org/a.pdf')).resolves.toEqual({
      ok: false,
      reason: 'too-large',
    });
  });

  it('returns fetch-failed when the request does not succeed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    await expect(openPdfFromUrl('https://example.org/a.pdf')).resolves.toEqual({
      ok: false,
      reason: 'fetch-failed',
    });
  });

  it('requests the raw route for a GitHub blob preview', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    await openPdfFromUrl('https://github.com/owner/repo/blob/main/docs/paper.pdf');
    expect(fetch).toHaveBeenCalledWith('https://github.com/owner/repo/raw/main/docs/paper.pdf', {
      credentials: 'include',
    });
  });

  it('retries a local file URL that fails the first fetch', async () => {
    const header = new TextEncoder().encode('%PDF-1.7\n');
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(header, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    await expect(openPdfFromUrl('file:///tmp/sample.pdf')).resolves.toEqual({
      ok: false,
      reason: 'store-failed',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('PDF store index', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps a document stored while a sweep is rewriting the index', async () => {
    const files = new Map<string, string>([
      ['index.json', JSON.stringify([{ id: 'old', at: 0 }])],
      ['old.pdf', 'x'],
    ]);
    const directory = {
      getFileHandle: async (name: string, options: { create: boolean }) => {
        if (!files.has(name) && !options.create) throw new Error('missing');
        return {
          getFile: async () => ({ text: async () => files.get(name) ?? '' }),
          createWritable: async () => ({
            write: async (value: unknown) => {
              files.set(name, String(value));
            },
            close: async () => undefined,
          }),
        };
      },
      removeEntry: async (name: string) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        files.delete(name);
      },
    };
    let queue: Promise<unknown> = Promise.resolve();
    vi.stubGlobal('navigator', {
      storage: { getDirectory: async () => ({ getDirectoryHandle: async () => directory }) },
      locks: {
        request: (_name: string, task: () => Promise<void>) => (queue = queue.then(task)),
      },
    });

    const [, stored] = await Promise.all([
      sweepStoredPdfs(),
      storePdfBytes(new TextEncoder().encode('%PDF-1.7\n'), 'new.pdf'),
    ]);

    expect(stored.ok).toBe(true);
    const index = JSON.parse(files.get('index.json') ?? '[]') as { id: string }[];
    expect(index.map((entry) => entry.id)).toEqual([stored.ok ? stored.id : '']);
    expect(files.has('old.pdf')).toBe(false);
  });

  it.each(['old.pdf', 'old.json'])(
    'retries an expired entry when deleting %s fails',
    async (name) => {
      const expired = JSON.stringify([{ id: 'old', at: 0 }]);
      let index = expired;
      let fail = true;
      const files = new Set(['old.pdf', 'old.json']);
      const directory = {
        getFileHandle: async () => ({
          getFile: async () => ({ text: async () => index }),
          createWritable: async () => ({
            write: async (value: string) => {
              index = value;
            },
            close: async () => undefined,
          }),
        }),
        removeEntry: async (file: string) => {
          if (fail && file === name) {
            throw new DOMException('Could not remove file', 'NoModificationAllowedError');
          }
          if (!files.delete(file)) throw new DOMException('Missing file', 'NotFoundError');
        },
      };
      vi.stubGlobal('navigator', {
        storage: { getDirectory: async () => ({ getDirectoryHandle: async () => directory }) },
        locks: { request: (_name: string, task: () => Promise<void>) => task() },
      });

      await sweepStoredPdfs();
      expect(index).toBe(expired);
      expect([...files]).toEqual([name]);

      fail = false;
      await sweepStoredPdfs();
      expect(index).toBe('[]');
      expect(files.size).toBe(0);
    },
  );

  it('does not reject when the sweep cannot acquire the index lock', async () => {
    vi.stubGlobal('navigator', {
      locks: { request: vi.fn().mockRejectedValue(new DOMException('Lock failed', 'AbortError')) },
    });

    await expect(sweepStoredPdfs()).resolves.toBeUndefined();
  });
});
