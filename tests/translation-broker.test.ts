import { describe, expect, it, vi } from 'vitest';
import { browser } from 'wxt/browser';
import type { EngineClient } from '@/background/engine-client';
import { TranslationBroker } from '@/background/translation-broker';
import type { TranslateOptions, TranslationChunk } from '@sakutto/core/engine/types';
import { TRANSLATION_PORT, serializeTranslateOptions } from '@/engine/offscreen/protocol';
import { FakePort, deferred, flushTasks } from './support/ports';

vi.mock('wxt/browser', () => ({
  browser: {
    runtime: {
      id: 'test-extension',
      onConnect: { addListener: vi.fn() },
    },
  },
}));

function options(signal = new AbortController().signal): TranslateOptions {
  return { tgt: 'ja', form: 'polite', priority: 10, signal };
}

function connect(): FakePort {
  const port = new FakePort({
    name: TRANSLATION_PORT,
    sender: { id: 'test-extension' },
  });
  const listener = vi.mocked(browser.runtime.onConnect.addListener).mock.calls.at(-1)?.[0];
  if (!listener) throw new Error('The broker did not register a connect listener.');
  listener(port.port);
  return port;
}

function start(port: FakePort, requestId = 'r1'): void {
  port.emit({
    type: 'start',
    requestId,
    segments: [{ id: 'a', text: 'Hello.' }],
    options: serializeTranslateOptions(options()),
  });
}

describe('TranslationBroker', () => {
  it('streams chunks with their provenance and a done event', async () => {
    const translate = vi.fn(async function* (): AsyncIterable<TranslationChunk> {
      yield { id: 'a', final: '簡易訳', engine: 'chrome' };
    });
    const broker = new TranslationBroker({ translate } as unknown as EngineClient);
    broker.start();

    const port = connect();
    start(port);
    await flushTasks();

    expect(port.messagesOfType('chunk')).toEqual([
      { type: 'chunk', requestId: 'r1', chunk: { id: 'a', final: '簡易訳', engine: 'chrome' } },
    ]);
    expect(port.messagesOfType('done')).toEqual([{ type: 'done', requestId: 'r1' }]);
  });

  it('does not send done after the caller cancels', async () => {
    const release = deferred<void>();
    let signal: AbortSignal | undefined;
    const translate = vi.fn(async function* (
      _segments: unknown,
      translateOptions: TranslateOptions,
    ): AsyncIterable<TranslationChunk> {
      signal = translateOptions.signal;
      await release.promise;
      yield { id: 'a', final: 'x', engine: 'plamo' };
    });
    const broker = new TranslationBroker({ translate } as unknown as EngineClient);
    broker.start();

    const port = connect();
    start(port);
    await flushTasks();
    port.emit({ type: 'cancel', requestId: 'r1' });
    release.resolve();
    await flushTasks();

    expect(signal?.aborted).toBe(true);
    expect(port.messagesOfType('done')).toHaveLength(0);
  });

  it('aborts translations when the caller disconnects', async () => {
    let signal: AbortSignal | undefined;
    const translate = vi.fn(async function* (
      _segments: unknown,
      translateOptions: TranslateOptions,
    ): AsyncIterable<TranslationChunk> {
      signal = translateOptions.signal;
      await new Promise((resolve) => {
        translateOptions.signal.addEventListener('abort', resolve, { once: true });
      });
      yield { id: 'a', final: 'x', engine: 'plamo' };
    });
    const broker = new TranslationBroker({ translate } as unknown as EngineClient);
    broker.start();

    const port = connect();
    start(port);
    await flushTasks();
    port.disconnect();
    await flushTasks();

    expect(signal?.aborted).toBe(true);
  });

  it('cancels every tab when the active model is removed', async () => {
    const signals: AbortSignal[] = [];
    const translate = vi.fn(async function* (
      _segments: unknown,
      translateOptions: TranslateOptions,
    ): AsyncIterable<TranslationChunk> {
      signals.push(translateOptions.signal);
      await new Promise((resolve) => {
        translateOptions.signal.addEventListener('abort', resolve, { once: true });
      });
      if (translateOptions.signal.aborted) return;
      yield { id: 'a', final: 'x', engine: 'plamo' };
    });
    const broker = new TranslationBroker({ translate } as unknown as EngineClient);
    broker.start();
    const listener = vi.mocked(browser.runtime.onConnect.addListener).mock.calls.at(-1)?.[0];
    if (!listener) throw new Error('The broker did not register a connect listener.');

    const first = new FakePort({
      name: TRANSLATION_PORT,
      sender: { id: 'test-extension', tab: { id: 7 } },
    });
    const second = new FakePort({
      name: TRANSLATION_PORT,
      sender: { id: 'test-extension', tab: { id: 8 } },
    });
    listener(first.port);
    listener(second.port);
    start(first, 'r1');
    start(second, 'r2');
    await flushTasks();

    broker.cancelAll();
    await flushTasks();

    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    broker.cancelAll();
  });

  it('aborts the tab port when navigation cancels that tab', async () => {
    let signal: AbortSignal | undefined;
    const translate = vi.fn(async function* (
      _segments: unknown,
      translateOptions: TranslateOptions,
    ): AsyncIterable<TranslationChunk> {
      signal = translateOptions.signal;
      await new Promise((resolve) => {
        translateOptions.signal.addEventListener('abort', resolve, { once: true });
      });
      if (translateOptions.signal.aborted) return;
      yield { id: 'a', final: 'x', engine: 'plamo' };
    });
    const broker = new TranslationBroker({ translate } as unknown as EngineClient);
    broker.start();

    const port = new FakePort({
      name: TRANSLATION_PORT,
      sender: { id: 'test-extension', tab: { id: 7 } },
    });
    const listener = vi.mocked(browser.runtime.onConnect.addListener).mock.calls.at(-1)?.[0];
    if (!listener) throw new Error('The broker did not register a connect listener.');
    listener(port.port);
    start(port);
    await flushTasks();

    broker.cancelTab(7);
    await flushTasks();

    expect(signal?.aborted).toBe(true);
    broker.cancelTab(99);
  });

  it('replies pong to a ping while the request is still in flight and ignores finished requests', async () => {
    const release = deferred<void>();
    const translate = vi.fn(async function* (): AsyncIterable<TranslationChunk> {
      await release.promise;
      yield { id: 'a', final: 'こんにちは', engine: 'plamo' };
    });
    const broker = new TranslationBroker({ translate } as unknown as EngineClient);
    broker.start();

    const port = connect();
    start(port, 'r1');
    await flushTasks();

    port.emit({ type: 'ping', requestId: 'r1' });
    port.emit({ type: 'ping', requestId: 'unknown' });
    expect(port.messagesOfType('pong')).toEqual([{ type: 'pong', requestId: 'r1' }]);

    release.resolve();
    await flushTasks();

    port.emit({ type: 'ping', requestId: 'r1' });
    expect(port.messagesOfType('pong')).toHaveLength(1);
  });

  it('routes concurrent requestIds on one port and cancels only the requested stream', async () => {
    const gates = { one: deferred<void>(), two: deferred<void>() };
    const signals: Record<string, AbortSignal | undefined> = {};
    const translate = vi.fn(async function* (
      segments: readonly { id: string; text: string }[],
      translateOptions: TranslateOptions,
    ): AsyncIterable<TranslationChunk> {
      const key = segments[0]?.text ?? '';
      signals[key] = translateOptions.signal;
      await gates[key as keyof typeof gates].promise;
      if (translateOptions.signal.aborted) return;
      yield { id: segments[0]?.id ?? '', final: `done:${key}`, engine: 'plamo' };
    });
    const broker = new TranslationBroker({ translate } as unknown as EngineClient);
    broker.start();

    const port = connect();
    for (const [requestId, id, text] of [
      ['r1', 'a', 'one'],
      ['r2', 'b', 'two'],
    ] as const) {
      port.emit({
        type: 'start',
        requestId,
        segments: [{ id, text }],
        options: serializeTranslateOptions(options()),
      });
    }
    await flushTasks();
    expect(translate).toHaveBeenCalledTimes(2);

    port.emit({ type: 'cancel', requestId: 'r1' });
    gates.one.resolve();
    gates.two.resolve();
    await flushTasks();

    expect(signals.one?.aborted).toBe(true);
    expect(signals.two?.aborted).toBe(false);
    expect(port.messagesOfType('chunk')).toEqual([
      {
        type: 'chunk',
        requestId: 'r2',
        chunk: { id: 'b', final: 'done:two', engine: 'plamo' },
      },
    ]);
    expect(port.messagesOfType('done')).toEqual([{ type: 'done', requestId: 'r2' }]);
  });

  it('aborts every multiplexed request when the shared port disconnects', async () => {
    const signals: AbortSignal[] = [];
    const translate = vi.fn(async function* (
      _segments: unknown,
      translateOptions: TranslateOptions,
    ): AsyncIterable<TranslationChunk> {
      signals.push(translateOptions.signal);
      await new Promise((resolve) => {
        translateOptions.signal.addEventListener('abort', resolve, { once: true });
      });
      yield { id: 'unused', final: '', engine: 'plamo' };
    });
    const broker = new TranslationBroker({ translate } as unknown as EngineClient);
    broker.start();

    const port = connect();
    start(port, 'r1');
    start(port, 'r2');
    await flushTasks();
    expect(signals).toHaveLength(2);

    port.disconnect();
    await flushTasks();

    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
});
