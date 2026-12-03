import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const PAPER_ID = /^\d{4}\.\d{4,5}v[1-9]\d*$/u;
export const PDF_LIMIT = 40 * 1024 * 1024;
const REQUEST_INTERVAL_MS = 1000;
export const sha256 = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

export async function atomicWrite(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data, { flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

type CachedPdf = { bytes: Buffer; hash: string };
type Transport = {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
};

class InvalidPdf extends Error {}

function pdfBytes(bytes: Buffer): CachedPdf {
  if (bytes.length > PDF_LIMIT) throw new InvalidPdf('PDF exceeds 40 MiB');
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-')
    throw new InvalidPdf('Invalid PDF header');
  return { bytes, hash: sha256(bytes) };
}

async function readResponse(response: Response): Promise<CachedPdf> {
  const reader = response.body?.getReader();
  if (!reader) throw new InvalidPdf('Empty PDF response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (Number(response.headers.get('content-length')) > PDF_LIMIT) {
      throw new InvalidPdf('PDF exceeds 40 MiB');
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return pdfBytes(Buffer.concat(chunks, size));
      size += value.byteLength;
      if (size > PDF_LIMIT) throw new InvalidPdf('PDF exceeds 40 MiB');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function retryDelay(value: string | null, now: number): number {
  if (!value) return 0;
  if (/^\d+$/u.test(value)) return Number(value) * 1000;
  return Math.max(0, Date.parse(value) - now || 0);
}

export function pdfCache(
  directory: string,
  transport: Transport = { fetch, sleep: delay, now: Date.now },
) {
  let nextRequest = 0;
  return async (id: string, offline: boolean): Promise<CachedPdf> => {
    if (!PAPER_ID.test(id)) throw new Error(`Invalid versioned arXiv ID: ${id}`);
    const path = join(directory, `${id}.pdf`);
    try {
      const cached = pdfBytes(await readFile(path));
      const expected = (await readFile(`${path}.sha256`, 'utf8')).trim();
      if (cached.hash !== expected) throw new Error('Cached PDF checksum mismatch');
      return cached;
    } catch (error) {
      if (offline)
        throw new Error(`PDF cache unavailable for ${id}: ${String(error)}`, { cause: error });
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const wait = nextRequest - transport.now();
      if (wait > 0) {
        if (wait > 300_000)
          throw new Error('arXiv requested a wait over five minutes; retry later');
        await transport.sleep(wait);
      }
      nextRequest = transport.now() + REQUEST_INTERVAL_MS;
      let response: Response;
      const headers = new AbortController();
      const headerTimer = setTimeout(
        () => headers.abort(new Error('arXiv PDF headers timed out')),
        30_000,
      );
      try {
        response = await transport.fetch(`https://export.arxiv.org/pdf/${id}`, {
          signal: AbortSignal.any([headers.signal, AbortSignal.timeout(120_000)]),
          headers: {
            'User-Agent': 'Sakutto-PDF-Benchmark (https://github.com/yuzolabs/yu-sakutto-fork)',
          },
        });
      } catch (error) {
        lastError = error;
        continue;
      } finally {
        clearTimeout(headerTimer);
      }
      if (response.ok) {
        let downloaded: CachedPdf;
        try {
          downloaded = await readResponse(response);
        } catch (error) {
          if (error instanceof InvalidPdf) throw error;
          lastError = error;
          continue;
        }
        await atomicWrite(path, downloaded.bytes);
        await atomicWrite(`${path}.sha256`, `${downloaded.hash}\n`);
        return downloaded;
      }
      await response.body?.cancel().catch(() => undefined);
      lastError = new Error(`arXiv HTTP ${response.status} for ${id}`);
      if (![408, 429, 500, 502, 503, 504].includes(response.status)) break;
      const waitMs = Math.max(
        attempt * 5000,
        retryDelay(response.headers.get('retry-after'), transport.now()),
      );
      nextRequest = Math.max(nextRequest, transport.now() + waitMs);
    }
    throw lastError;
  };
}
