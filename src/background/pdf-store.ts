import { MAX_PDF_BYTES, PDF_STORE_DIRECTORY, isPdfStoreId, looksLikePdfBytes } from '@/shared/pdf';
/**
 * Reads the PDF the tab is showing and keeps it for the reader page.
 *
 * Chrome's PDF viewer is a browser-internal page, so a content script cannot read the
 * document. What the extension can do is request the document URL itself: `activeTab` grants
 * the page's origin for the click that opened the popup, while a preview URL can resolve to
 * the host's canonical download URL first. Nothing is written to the user's Downloads folder,
 * and no server is involved beyond the one that already served the page and its download host.
 *
 * The copy is keyed by a random id, because a PDF's URL is not unique enough: the same paper
 * can be open from two places, and two tabs must not read each other's document.
 */
export type PdfStoreReason = 'fetch-failed' | 'too-large' | 'store-failed' | 'not-pdf';

export type PdfStoreResult =
  { ok: true; id: string; name: string } | { ok: false; reason: PdfStoreReason };

/** Sidecar written next to the bytes: the file name only, never the URL (signed tokens). */
export function storedPdfRecord(name: string): string {
  return JSON.stringify({ name });
}

export function classifyFetchedPdf(
  bytes: Uint8Array,
  contentLength: number | null,
): 'ok' | 'too-large' | 'not-pdf' {
  if (contentLength !== null && Number.isFinite(contentLength) && contentLength > MAX_PDF_BYTES) {
    return 'too-large';
  }
  if (bytes.byteLength > MAX_PDF_BYTES) return 'too-large';
  if (!looksLikePdfBytes(bytes)) return 'not-pdf';
  return 'ok';
}

/**
 * The URL whose bytes represent the document the page is previewing.
 *
 * GitHub's `/blob/…` pages end in `.pdf` but answer HTML: the PDF is only the preview inside
 * that page. The matching `/raw/…` route is the document itself, and GitHub resolves the ref
 * server-side even when a branch name contains slashes.
 */
export function pdfFetchUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() !== 'github.com') return url;
    const blob = /^\/([^/]+\/[^/]+)\/blob\/(.+)$/u.exec(parsed.pathname);
    if (!blob) return url;
    parsed.pathname = `/${blob[1] ?? ''}/raw/${blob[2] ?? ''}`;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

export async function openPdfFromUrl(url: string): Promise<PdfStoreResult> {
  const response = await fetchPdfBytes(pdfFetchUrl(url));
  if (!response) return { ok: false, reason: 'fetch-failed' };

  const headerLength = Number(response.headers.get('content-length') ?? '');
  const announced = Number.isFinite(headerLength) && headerLength > 0 ? headerLength : null;
  if (announced !== null && announced > MAX_PDF_BYTES) return { ok: false, reason: 'too-large' };

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    return { ok: false, reason: 'fetch-failed' };
  }
  const kind = classifyFetchedPdf(bytes, announced);
  if (kind !== 'ok') return { ok: false, reason: kind };

  return storePdfBytes(bytes, fileNameFrom(url, response));
}

/**
 * Writes PDF bytes already held by the caller and returns the reader's id.
 *
 * Both sources use this: the background after fetching a tab's URL, and the typed page
 * after the user picks or drops a local file. Keeping the write here means the OPFS layout,
 * the sidecar (name only, never a URL), and the sweep index stay in one place.
 */
export async function storePdfBytes(bytes: Uint8Array, name: string): Promise<PdfStoreResult> {
  if (bytes.byteLength > MAX_PDF_BYTES) return { ok: false, reason: 'too-large' };
  if (!looksLikePdfBytes(bytes)) return { ok: false, reason: 'not-pdf' };

  const id = crypto.randomUUID();
  const storedName = safeFileName(name) || 'document.pdf';
  let directory: FileSystemDirectoryHandle | null = null;

  try {
    const root = await navigator.storage.getDirectory();
    directory = await root.getDirectoryHandle(PDF_STORE_DIRECTORY, { create: true });
    const handle = await directory.getFileHandle(`${id}.pdf`, { create: true });
    const writable = await handle.createWritable();
    await writable.write(bytes as unknown as FileSystemWriteChunkType);
    await writable.close();

    // The reader shows the name from the store rather than from the URL, so a redirect or a
    // signed link does not decide what the document is called. The URL itself is not stored:
    // it can carry a signed token that would otherwise sit in OPFS until the copy is swept.
    const meta = await directory.getFileHandle(`${id}.json`, { create: true });
    const metaWriter = await meta.createWritable();
    await metaWriter.write(storedPdfRecord(storedName));
    await metaWriter.close();

    const stored = directory;
    await withIndexLock(async () => {
      await writeIndex(stored, [...(await readIndex(stored)), { id, at: Date.now() }]);
    });
  } catch {
    // A write can fail after the bytes or sidecar already exist but before the index knows
    // about them. Remove what this call created so a failed upload leaves no orphan.
    if (directory) {
      await directory.removeEntry(`${id}.pdf`).catch(() => undefined);
      await directory.removeEntry(`${id}.json`).catch(() => undefined);
    }
    return { ok: false, reason: 'store-failed' };
  }

  return { ok: true, id, name: storedName };
}

interface IndexEntry {
  id: string;
  at: number;
}

const INDEX_FILE = 'index.json';

/**
 * A sweep or delete that rewrites the index must not drop an entry written meanwhile. The
 * background and the Typed page both write it, so the lock spans extension contexts.
 */
async function withIndexLock(task: () => Promise<void>): Promise<void> {
  await navigator.locks.request('sakutto-pdf-index', task);
}

async function readIndex(directory: FileSystemDirectoryHandle): Promise<IndexEntry[]> {
  try {
    const handle = await directory.getFileHandle(INDEX_FILE, { create: false });
    const value: unknown = JSON.parse(await (await handle.getFile()).text());
    if (!Array.isArray(value)) return [];
    return value.filter(isIndexEntry);
  } catch {
    return [];
  }
}

function isIndexEntry(value: unknown): value is IndexEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as IndexEntry).id === 'string' &&
    typeof (value as IndexEntry).at === 'number'
  );
}

async function writeIndex(
  directory: FileSystemDirectoryHandle,
  entries: readonly IndexEntry[],
): Promise<void> {
  const handle = await directory.getFileHandle(INDEX_FILE, { create: true });
  const writable = await handle.createWritable();
  await writable.write(JSON.stringify(entries));
  await writable.close();
}

/** Reads stored PDF bytes for the reader page. */
export async function readStoredPdf(id: string): Promise<Uint8Array | null> {
  if (!isPdfStoreId(id)) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle(PDF_STORE_DIRECTORY, { create: false });
    const handle = await directory.getFileHandle(`${id}.pdf`, { create: false });
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}

/** The stored file name, or null when the document is not in the store. */
export async function storedPdfName(id: string): Promise<string | null> {
  if (!isPdfStoreId(id)) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle(PDF_STORE_DIRECTORY, { create: false });
    const handle = await directory.getFileHandle(`${id}.json`, { create: false });
    const file = await handle.getFile();
    const value = JSON.parse(await file.text()) as { name?: unknown };
    return typeof value.name === 'string' ? value.name : null;
  } catch {
    return null;
  }
}

/** Removes one stored document. The reader calls this when its tab closes. */
export async function deleteStoredPdf(id: string): Promise<void> {
  if (!isPdfStoreId(id)) return;
  try {
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle(PDF_STORE_DIRECTORY, { create: false });
    await directory.removeEntry(`${id}.pdf`).catch(() => undefined);
    await directory.removeEntry(`${id}.json`).catch(() => undefined);
    await withIndexLock(async () => {
      const index = await readIndex(directory);
      await writeIndex(
        directory,
        index.filter((entry) => entry.id !== id),
      );
    });
  } catch {
    // Nothing stored, or the origin has no OPFS: there is nothing to delete.
  }
}

async function removeEntryIfPresent(
  directory: FileSystemDirectoryHandle,
  name: string,
): Promise<boolean> {
  try {
    await directory.removeEntry(name);
    return true;
  } catch (error) {
    return error instanceof DOMException && error.name === 'NotFoundError';
  }
}

/**
 * Removes documents nobody is reading.
 *
 * The reader page deletes its copy when the tab closes. A crash or a killed process can
 * leave a file behind, so the store also keeps an index of what it wrote and when, and the
 * background sweeps anything older than a day when it starts and before it stores a new document.
 */
export async function sweepStoredPdfs(maxAgeMs = 24 * 60 * 60 * 1000): Promise<void> {
  try {
    await withIndexLock(async () => {
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle(PDF_STORE_DIRECTORY, { create: false });
      const index = await readIndex(directory);
      const cutoff = Date.now() - maxAgeMs;
      const keep: IndexEntry[] = [];

      for (const entry of index) {
        if (entry.at < cutoff) {
          const pdfRemoved = await removeEntryIfPresent(directory, `${entry.id}.pdf`);
          const sidecarRemoved = await removeEntryIfPresent(directory, `${entry.id}.json`);
          if (pdfRemoved && sidecarRemoved) continue;
        }
        keep.push(entry);
      }

      if (keep.length !== index.length) await writeIndex(directory, keep);
    });
  } catch {
    // The sweep is best-effort when storage or the lock is unavailable.
  }
}

function dispositionParameter(disposition: string, extended: boolean): string | null {
  const name = extended ? 'filename\\*' : 'filename';
  const match = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;]*))`, 'iu').exec(
    disposition,
  );
  return (match?.[1] ?? match?.[2])?.trim() || null;
}

function decodeExtendedFileName(value: string): string | null {
  const match = /^([^']*)'[^']*'(.*)$/u.exec(value);
  if (!match) return null;
  const charset = (match[1] ?? '').toLowerCase();
  const encoded = match[2] ?? '';
  try {
    if (charset === 'utf-8') return decodeURIComponent(encoded);
    if (charset !== 'iso-8859-1') return null;

    let decoded = '';
    for (let index = 0; index < encoded.length; index += 1) {
      if (encoded.charAt(index) !== '%') {
        decoded += encoded.charAt(index);
        continue;
      }
      const hex = encoded.slice(index + 1, index + 3);
      if (!/^[\da-f]{2}$/iu.test(hex)) return null;
      decoded += String.fromCharCode(Number.parseInt(hex, 16));
      index += 2;
    }
    return decoded;
  } catch {
    return null;
  }
}

function safeFileName(value: string): string {
  const basename = value.replaceAll('\\', '/').split('/').pop() ?? '';
  return basename
    .split('')
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code > 0x1f && code !== 0x7f;
    })
    .join('')
    .slice(0, 200);
}

export function fileNameFrom(url: string, response: Response): string {
  const disposition = response.headers.get('content-disposition') ?? '';
  const extended = dispositionParameter(disposition, true);
  if (extended) {
    const decoded = decodeExtendedFileName(extended);
    const name = decoded === null ? '' : safeFileName(decoded);
    if (name) return name;
  }

  const fallback = dispositionParameter(disposition, false);
  if (fallback) {
    let decoded = fallback;
    try {
      decoded = decodeURIComponent(fallback);
    } catch {
      // A plain filename is not necessarily percent-encoded; keep its literal value.
    }
    const name = safeFileName(decoded);
    if (name) return name;
  }

  try {
    const parsed = new URL(url);
    const name = safeFileName(
      decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() ?? ''),
    );
    if (name.toLowerCase().endsWith('.pdf')) return name;
    if (name.length > 0) return `${name}.pdf`.slice(0, 200);
  } catch {
    // Fall through to the generic name.
  }
  return 'document.pdf';
}

/**
 * Reads the document at `url`, retrying a local file once the service worker is awake.
 *
 * A `file:` fetch from a just-started worker often throws on the first attempt and succeeds
 * a moment later. One retry with a short pause is the difference between "reload the page"
 * and opening the reader on the first click.
 */
async function fetchPdfBytes(url: string): Promise<Response | null> {
  const attempts = url.startsWith('file:') ? 3 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, { credentials: 'include' });
      if (response.ok) return response;
    } catch {
      // Try again: a cold worker or a viewer that has not finished opening the file.
    }
    if (attempt + 1 < attempts) await wait(120 * (attempt + 1));
  }
  return null;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
