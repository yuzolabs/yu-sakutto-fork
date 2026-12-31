import { describe, expect, it, vi } from 'vitest';
import { prepareReaderDocument } from '@/entrypoints/reader/geometries';
import type { PdfDocument, PdfPage } from '@/pdf/extract';

function page(number: number): PdfPage {
  return {
    getViewport: ({ scale }) => ({ width: (100 + number) * scale, height: (400 - number) * scale }),
    getTextContent: vi.fn(),
    getOperatorList: vi.fn(),
    commonObjs: { get: vi.fn() },
    render: vi.fn(),
  };
}

function taskWith(getPage: PdfDocument['getPage'], numPages = 32) {
  const destroy = vi.fn(async () => undefined);
  const document = { getPage, numPages, loadingTask: { destroy }, getMetadata: vi.fn() };
  return { promise: Promise.resolve(document), destroy };
}

describe('PDF reader opening', () => {
  it('bounds work in flight and keeps exact dimensions in page order even if page 1 is slow', async () => {
    const first = Promise.withResolvers<void>();
    const rest = Promise.withResolvers<void>();
    const requested: number[] = [];
    let active = 0;
    let peak = 0;
    const task = taskWith(async (number) => {
      requested.push(number);
      active += 1;
      peak = Math.max(peak, active);
      if (number === 1) await first.promise;
      else await Promise.resolve();
      if (number === 32) rest.resolve();
      active -= 1;
      return page(number);
    });
    const controller = new AbortController();
    const result = prepareReaderDocument(task, controller.signal);
    await task.promise;
    expect(requested.length).toBeGreaterThan(1);
    await rest.promise;
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
    first.resolve();
    const { document, geometries } = await result;
    expect(requested).toEqual(Array.from({ length: 32 }, (_, index) => index + 1));
    expect(geometries).toEqual(
      Array.from({ length: 32 }, (_, index) => ({
        index,
        width: 101 + index,
        height: 399 - index,
      })),
    );
    controller.abort();
    expect(document).toBe(await task.promise);
    expect(task.destroy).not.toHaveBeenCalled();
  });

  it('abandons a bad page without scheduling the rest of the book or leaking its worker', async () => {
    const pending = Promise.withResolvers<PdfPage>();
    const getPage = vi.fn(async (number: number) => {
      if (number === 2) throw new Error('bad page');
      return pending.promise;
    });
    const task = taskWith(getPage);
    await expect(prepareReaderDocument(task, new AbortController().signal)).rejects.toThrow(
      'bad page',
    );
    const called = getPage.mock.calls.length;
    expect(called).toBeLessThan(32);
    pending.resolve(page(1));
    await pending.promise;
    await Promise.resolve();
    expect(getPage).toHaveBeenCalledTimes(called);
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('closes the PDF.js loading task if opening fails before any page is available', async () => {
    const destroy = vi.fn(async () => undefined);
    const task = { promise: Promise.reject(new Error('invalid document')), destroy };
    await expect(prepareReaderDocument(task, new AbortController().signal)).rejects.toThrow(
      'invalid document',
    );
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('stops a pending page walk immediately on replacement, even if worker messages never arrive', async () => {
    const pending = Promise.withResolvers<PdfPage>();
    const getPage = vi.fn(() => pending.promise);
    const task = taskWith(getPage);
    const controller = new AbortController();
    const result = prepareReaderDocument(task, controller.signal);
    await task.promise;
    expect(getPage).toHaveBeenCalled();
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('closes an abandoned loading task before it can start looking up page sizes', async () => {
    const controller = new AbortController();
    const pending = Promise.withResolvers<PdfDocument>();
    const getPage = vi.fn(async () => page(1));
    const task = taskWith(getPage, 1);
    const result = prepareReaderDocument({ ...task, promise: pending.promise }, controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    pending.resolve(await task.promise);
    await pending.promise;
    expect(getPage).not.toHaveBeenCalled();
    expect(task.destroy).toHaveBeenCalledOnce();
  });
});
