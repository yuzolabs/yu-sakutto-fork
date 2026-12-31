import type { PdfjsModule } from '@/pdf/assets';
import type { PdfDocument } from '@/pdf/extract';
import type { PageGeometry } from '@/pdf/reader';

// A getPage round trip to the PDF.js worker for every sheet held up the first paint.
// Pipeline page-tree lookups, not rendering or text extraction. Keep a fixed bound even
// on a book with thousands of pages rather than sending the worker the entire book at once.
const PAGE_WINDOW = 8;

export async function prepareReaderDocument(
  task: ReturnType<PdfjsModule['getDocument']>,
  signal: AbortSignal,
): Promise<{ document: PdfDocument; geometries: PageGeometry[] }> {
  let stopped = false;
  const read = async () => {
    const document = await task.promise;
    const geometries: PageGeometry[] = [];
    let next = 0;
    const readPages = async () => {
      while (!stopped && next < document.numPages) {
        signal.throwIfAborted();
        const index = next++;
        const page = await document.getPage(index + 1);
        if (stopped || signal.aborted) return;
        const { width, height } = page.getViewport({ scale: 1 });
        geometries[index] = { index, width, height };
      }
    };
    await Promise.all(Array.from({ length: Math.min(PAGE_WINDOW, document.numPages) }, readPages));
    signal.throwIfAborted();
    return { document, geometries };
  };

  // Destroying a worker doesn't guarantee its outstanding getPage calls will settle.
  // Return promptly on replacement/close, and transfer ownership only on success.
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([read(), aborted]);
  } catch (error) {
    void task.destroy().catch(() => undefined);
    throw error;
  } finally {
    stopped = true;
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
