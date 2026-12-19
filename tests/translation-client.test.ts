import { afterEach, describe, expect, it, vi } from 'vitest';
import { browser } from 'wxt/browser';
import { resetTranslationPortForTests, translateViaBackground } from '@/shared/translation-client';
import type { TranslateOptions, TranslationChunk } from '@sakutto/core/engine/types';
import { FakePort, flushTasks } from './support/ports';

vi.mock('wxt/browser', () => ({
  browser: { runtime: { connect: vi.fn() } },
}));

const connect = vi.mocked(browser.runtime.connect);

afterEach(() => {
  resetTranslationPortForTests();
  connect.mockReset();
});

function options(signal = new AbortController().signal): TranslateOptions {
  return { tgt: 'ja', form: 'polite', priority: 10, signal };
}

async function collect(iterable: AsyncIterable<TranslationChunk>): Promise<TranslationChunk[]> {
  const chunks: TranslationChunk[] = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

describe('translateViaBackground', () => {
  it('streams chunks from the background broker', async () => {
    const port = new FakePort({ name: 'sakutto:translate' });
    connect.mockReturnValue(port.port);

    const pending = collect(translateViaBackground([{ id: 'a', text: 'Hello.' }], options()));
    await flushTasks();

    const start = port.messagesOfType('start')[0] as { requestId: string };
    port.emit({
      type: 'chunk',
      requestId: start.requestId,
      chunk: { id: 'a', final: 'こんにちは' },
    });
    port.emit({ type: 'done', requestId: start.requestId });

    await expect(pending).resolves.toEqual([{ id: 'a', final: 'こんにちは' }]);
  });

  it('fails with offscreen-unavailable when the broker disconnects', async () => {
    const port = new FakePort({ name: 'sakutto:translate' });
    connect.mockReturnValue(port.port);

    const iterator = translateViaBackground([{ id: 'a', text: 'Hello.' }], options())[
      Symbol.asyncIterator
    ]();
    const first = iterator.next();
    await flushTasks();

    port.disconnect();

    await expect(first).rejects.toMatchObject({ code: 'offscreen-unavailable' });
  });

  it('rethrows an abort the engine sent without the caller cancelling', async () => {
    const port = new FakePort({ name: 'sakutto:translate' });
    connect.mockReturnValue(port.port);

    const pending = collect(translateViaBackground([{ id: 'a', text: 'Hello.' }], options()));
    await flushTasks();

    const start = port.messagesOfType('start')[0] as { requestId: string };
    port.emit({
      type: 'error',
      requestId: start.requestId,
      error: { code: 'aborted', message: 'The operation was aborted.' },
    });

    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
  });

  it('cancels the request when the caller aborts', async () => {
    const port = new FakePort({ name: 'sakutto:translate' });
    connect.mockReturnValue(port.port);
    const controller = new AbortController();

    const pending = collect(
      translateViaBackground([{ id: 'a', text: 'Hello.' }], options(controller.signal)),
    );
    await flushTasks();

    controller.abort();
    await expect(pending).resolves.toEqual([]);
    expect(port.messagesOfType('cancel')).toHaveLength(1);
  });

  it('multiplexes concurrent requests over one persistent port and routes chunks by requestId', async () => {
    const port = new FakePort({ name: 'sakutto:translate' });
    connect.mockReturnValue(port.port);

    const first = collect(translateViaBackground([{ id: 'a', text: 'One.' }], options()));
    const second = collect(translateViaBackground([{ id: 'b', text: 'Two.' }], options()));
    await flushTasks();

    expect(connect).toHaveBeenCalledTimes(1);
    const starts = port.messagesOfType('start') as Array<{ requestId: string }>;
    expect(starts).toHaveLength(2);
    const [firstId, secondId] = starts.map((message) => message.requestId);

    port.emit({
      type: 'chunk',
      requestId: secondId,
      chunk: { id: 'b', textDelta: '二', engine: 'plamo' },
    });
    port.emit({
      type: 'chunk',
      requestId: firstId,
      chunk: { id: 'a', textDelta: '一', engine: 'plamo' },
    });
    port.emit({
      type: 'chunk',
      requestId: secondId,
      chunk: { id: 'b', final: '二', engine: 'plamo' },
    });
    port.emit({ type: 'done', requestId: secondId });
    port.emit({
      type: 'chunk',
      requestId: firstId,
      chunk: { id: 'a', final: '一', engine: 'plamo' },
    });
    port.emit({ type: 'done', requestId: firstId });

    await expect(first).resolves.toEqual([
      { id: 'a', textDelta: '一', engine: 'plamo' },
      { id: 'a', final: '一', engine: 'plamo' },
    ]);
    await expect(second).resolves.toEqual([
      { id: 'b', textDelta: '二', engine: 'plamo' },
      { id: 'b', final: '二', engine: 'plamo' },
    ]);

    const third = collect(translateViaBackground([{ id: 'c', text: 'Three.' }], options()));
    await flushTasks();
    expect(connect).toHaveBeenCalledTimes(1);
    const thirdStart = port.messagesOfType('start').at(-1) as { requestId: string };
    port.emit({
      type: 'chunk',
      requestId: thirdStart.requestId,
      chunk: { id: 'c', final: '三', engine: 'plamo' },
    });
    port.emit({ type: 'done', requestId: thirdStart.requestId });
    await expect(third).resolves.toEqual([{ id: 'c', final: '三', engine: 'plamo' }]);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('cancels one multiplexed request without cancelling another on the same port', async () => {
    const port = new FakePort({ name: 'sakutto:translate' });
    connect.mockReturnValue(port.port);
    const firstController = new AbortController();

    const first = collect(
      translateViaBackground([{ id: 'a', text: 'One.' }], options(firstController.signal)),
    );
    const second = collect(translateViaBackground([{ id: 'b', text: 'Two.' }], options()));
    await flushTasks();

    const starts = port.messagesOfType('start') as Array<{ requestId: string }>;
    const [firstId, secondId] = starts.map((message) => message.requestId);
    firstController.abort();

    await expect(first).resolves.toEqual([]);
    expect(port.messagesOfType('cancel')).toEqual([{ type: 'cancel', requestId: firstId }]);

    port.emit({
      type: 'chunk',
      requestId: secondId,
      chunk: { id: 'b', final: '二', engine: 'plamo' },
    });
    port.emit({ type: 'done', requestId: secondId });
    await expect(second).resolves.toEqual([{ id: 'b', final: '二', engine: 'plamo' }]);
  });

  it('reconnects lazily after the persistent port disconnects', async () => {
    const firstPort = new FakePort({ name: 'sakutto:translate' });
    const secondPort = new FakePort({ name: 'sakutto:translate' });
    connect.mockReturnValueOnce(firstPort.port).mockReturnValueOnce(secondPort.port);

    const failed = collect(translateViaBackground([{ id: 'a', text: 'One.' }], options()));
    await flushTasks();
    firstPort.disconnect();
    await expect(failed).rejects.toMatchObject({ code: 'offscreen-unavailable' });

    const recovered = collect(translateViaBackground([{ id: 'b', text: 'Two.' }], options()));
    await flushTasks();
    expect(connect).toHaveBeenCalledTimes(2);
    const start = secondPort.messagesOfType('start')[0] as { requestId: string };
    secondPort.emit({
      type: 'chunk',
      requestId: start.requestId,
      chunk: { id: 'b', final: '二', engine: 'plamo' },
    });
    secondPort.emit({ type: 'done', requestId: start.requestId });
    await expect(recovered).resolves.toEqual([{ id: 'b', final: '二', engine: 'plamo' }]);
  });
});
