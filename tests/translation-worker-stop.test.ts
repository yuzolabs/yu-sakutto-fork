// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browser } from 'wxt/browser';
import { PageSession } from '@/dom/session';
import {
  TRANSLATION_PORT,
  type TranslationClientMessage,
  type TranslationServerMessage,
} from '@/engine/offscreen/protocol';
import type { TranslateOptions, TranslationChunk } from '@sakutto/core/engine/types';
import {
  TRANSLATION_PORT_PONG_TIMEOUT_MS,
  TRANSLATION_PORT_SILENCE_MS,
  resetTranslationPortForTests,
  translateViaBackground,
} from '@/shared/translation-client';
import { FakePort } from './support/ports';

vi.mock('wxt/browser', () => ({
  browser: {
    runtime: {
      connect: vi.fn(),
    },
  },
}));

const connect = vi.mocked(browser.runtime.connect);

function makeRng(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    bool: (probability = 0.5) => next() < probability,
  };
}

function options(signal = new AbortController().signal): TranslateOptions {
  return { tgt: 'ja', form: 'polite', priority: 10, signal };
}

async function collect(iterable: AsyncIterable<TranslationChunk>): Promise<TranslationChunk[]> {
  const chunks: TranslationChunk[] = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

class WatchablePort extends FakePort {
  disconnectedByClient = false;
  onClientMessage: ((message: TranslationClientMessage) => void) | null = null;

  override postMessage(message: unknown): void {
    super.postMessage(message);
    this.onClientMessage?.(message as TranslationClientMessage);
  }

  override disconnect(): void {
    this.disconnectedByClient = true;
    super.disconnect();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  connect.mockReset();
});

afterEach(() => {
  resetTranslationPortForTests();
  vi.useRealTimers();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

describe('translateViaBackground liveness watchdog (F-028)', () => {
  it('fails with offscreen-unavailable and closes the port when a stopped worker sends no disconnect and no pong', async () => {
    const port = new WatchablePort({ name: TRANSLATION_PORT });
    connect.mockReturnValue(port.port);

    const pending = collect(translateViaBackground([{ id: 'a', text: 'Hello.' }], options()));
    const settled = pending.then(
      () => 'resolved',
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(TRANSLATION_PORT_SILENCE_MS - 1);
    expect(port.messagesOfType('ping')).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(port.messagesOfType('ping')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(TRANSLATION_PORT_PONG_TIMEOUT_MS - 1);
    expect(port.disconnectedByClient).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const outcome = await settled;
    expect(outcome).toMatchObject({ code: 'offscreen-unavailable' });
    expect(port.disconnectedByClient).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a slow healthy translation alive across 90s of prefill/model-load when the worker replies pong', async () => {
    const port = new WatchablePort({ name: TRANSLATION_PORT });
    port.onClientMessage = (message) => {
      if (message.type === 'ping') {
        port.emit({
          type: 'pong',
          requestId: message.requestId,
        } satisfies TranslationServerMessage);
      }
    };
    connect.mockReturnValue(port.port);

    const pending = collect(
      translateViaBackground([{ id: 'a', text: 'Long CPU prefill.' }], options()),
    );
    const start = port.messagesOfType('start')[0] as { requestId: string };

    // 90 seconds of silence while the live worker replies pong to each probe.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(port.messagesOfType('ping').length).toBeGreaterThanOrEqual(10);
    expect(port.disconnectedByClient).toBe(false);

    port.emit({
      type: 'chunk',
      requestId: start.requestId,
      chunk: { id: 'a', final: '長いCPU処理の訳', engine: 'plamo' },
    });
    port.emit({ type: 'done', requestId: start.requestId });

    await expect(pending).resolves.toEqual([
      { id: 'a', final: '長いCPU処理の訳', engine: 'plamo' },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends zero pings while chunks stream regularly and leaves zero timers when idle', async () => {
    const port = new WatchablePort({ name: TRANSLATION_PORT });
    connect.mockReturnValue(port.port);

    const pending = collect(
      translateViaBackground([{ id: 'a', text: 'Streamed text.' }], options()),
    );
    const start = port.messagesOfType('start')[0] as { requestId: string };

    for (let step = 0; step < 8; step += 1) {
      await vi.advanceTimersByTimeAsync(TRANSLATION_PORT_SILENCE_MS - 1_000);
      port.emit({
        type: 'chunk',
        requestId: start.requestId,
        chunk: { id: 'a', textDelta: 'あ', engine: 'plamo' },
      });
    }
    expect(port.messagesOfType('ping')).toHaveLength(0);

    port.emit({
      type: 'chunk',
      requestId: start.requestId,
      chunk: { id: 'a', final: 'ああああああああ', engine: 'plamo' },
    });
    port.emit({ type: 'done', requestId: start.requestId });

    await pending;
    expect(port.messagesOfType('ping')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    // Idle page must never wake the worker even after 10 minutes.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('recovers a PageSession automatically when the worker stops silently mid-page', async () => {
    document.body.innerHTML = Array.from(
      { length: 6 },
      (_, i) =>
        `<p>Paragraph number ${String(i)} written in English for worker recovery testing.</p>`,
    ).join('');

    let workerGeneration = 1;
    const deadGenerations = new Set<number>();

    connect.mockImplementation(() => {
      const generation = workerGeneration;
      const port = new WatchablePort({ name: TRANSLATION_PORT });
      port.onClientMessage = (message) => {
        if (deadGenerations.has(generation)) return; // Silent stop: no pong, no disconnect.
        if (message.type === 'ping') {
          port.emit({ type: 'pong', requestId: message.requestId });
          return;
        }
        if (message.type === 'start') {
          setTimeout(() => {
            if (deadGenerations.has(generation)) return;
            for (const segment of message.segments) {
              port.emit({
                type: 'chunk',
                requestId: message.requestId,
                chunk: { id: segment.id, final: `訳:${segment.id}`, engine: 'plamo' },
              });
            }
            port.emit({ type: 'done', requestId: message.requestId });
          }, 1_500);
        }
      };
      return port.port;
    });

    const session = new PageSession(document, {
      engine: {
        translate: (segments, opts) => translateViaBackground(segments, opts),
      },
      labels: {
        original: 'Original',
        chromeNote: 'Chrome',
        machine: 'Machine',
        selectionPending: '...',
        selectionFailed: 'Failed',
        selectionTitle: 'Selection',
        selectionIcon: 'Translate',
        selectionResize: 'Resize',
        selectionCopy: 'Copy',
        selectionCopied: 'Copied',
        selectionCopyFailed: 'Copy failed',
        close: 'Close',
        barHide: 'Hide the page translation bar',
        barHidden: 'Page translation bar hidden. You can turn it back on in Settings.',
        bilingualOn: 'Bilingual',
        replaceOn: 'Replace',
        barLabel: 'Bar',
        barProgress: (d, n) => `${d}/${n}`,
        barRate: () => '',
        barDone: 'Done',
        barPartial: (b) => `${b}`,
        barOriginal: 'Original',
        barAlways: 'Always',
        barAlwaysOn: 'Always on',
      },
      preferences: {
        targetLanguage: 'ja',
        targetExplicit: true,
        form: 'polite',
        display: 'replace',
        reveal: 'stream',
        auto: 'ask',
        host: 'example.com',
        context: false,
        tier: 'g',
        pace: 'fast',
      },
      scheduleFrame: (cb) => cb(),
    });

    const startTask = session.translate();
    await vi.advanceTimersByTimeAsync(100);

    // Stop worker generation 1 silently BEFORE its 1.5s reply fires; future connects hit generation 2.
    deadGenerations.add(1);
    workerGeneration = 2;

    // Advance past silence + pong timeout + retry completion.
    await vi.advanceTimersByTimeAsync(
      TRANSLATION_PORT_SILENCE_MS + TRANSLATION_PORT_PONG_TIMEOUT_MS + 5_000,
    );
    await startTask;

    expect(document.documentElement.dataset.sakuttoState).toBe('translated');
    expect(document.querySelectorAll('[data-sakutto-pending]')).toHaveLength(0);
    expect([...document.querySelectorAll('p')].every((p) => p.textContent?.startsWith('訳:'))).toBe(
      true,
    );
    session.dispose();
  });

  it('property: across randomized request counts, slow healthy work, and silent worker stops, healthy work never false-fails and stopped workers always settle and recover on retry', async () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      vi.clearAllTimers();
      connect.mockReset();
      const rng = makeRng(seed);

      const requestCount = rng.int(1, 12);
      const silenceMs = rng.int(400, 2_000);
      const pongTimeoutMs = rng.int(200, 1_000);
      const workerStops = rng.bool(0.65);
      const stopAtMs = workerStops ? rng.int(50, 8_000) : Number.POSITIVE_INFINITY;
      const workerRecoversOnRetry = rng.bool(0.8);

      let now = 0;
      let stopped = false;

      const scheduleStop = (): void => {
        if (!workerStops) return;
        setTimeout(() => {
          stopped = true;
        }, stopAtMs);
      };

      const runWithSimulatedWorker = (
        id: string,
        durationMs: number,
        chunkEveryMs: number,
        attempt: number,
      ): Promise<TranslationChunk[]> => {
        const port = new WatchablePort({ name: TRANSLATION_PORT });
        const alive = attempt === 0 ? () => !stopped : () => workerRecoversOnRetry;

        port.onClientMessage = (message) => {
          if (!alive()) return; // Silent death: never replies pong or chunks, never fires onDisconnect.
          if (message.type === 'ping') {
            const replyDelay = rng.int(0, Math.floor(pongTimeoutMs * 0.6));
            setTimeout(() => {
              if (!alive()) return;
              port.emit({ type: 'pong', requestId: message.requestId });
            }, replyDelay);
            return;
          }
          if (message.type === 'start') {
            let elapsed = 0;
            const tick = (): void => {
              if (!alive()) return;
              if (elapsed >= durationMs) {
                port.emit({
                  type: 'chunk',
                  requestId: message.requestId,
                  chunk: { id, final: `ok:${id}`, engine: 'plamo' },
                });
                port.emit({ type: 'done', requestId: message.requestId });
                return;
              }
              const step = Math.min(chunkEveryMs, durationMs - elapsed);
              elapsed += step;
              setTimeout(() => {
                if (!alive()) return;
                if (elapsed < durationMs) {
                  port.emit({
                    type: 'chunk',
                    requestId: message.requestId,
                    chunk: { id, textDelta: '.', engine: 'plamo' },
                  });
                }
                tick();
              }, step);
            };
            tick();
          }
        };

        connect.mockReturnValueOnce(port.port);
        return collect(
          translateViaBackground([{ id, text: `Text ${id}` }], options(), {
            silenceMs,
            pongTimeoutMs,
          }),
        );
      };

      scheduleStop();

      const tasks = Array.from({ length: requestCount }, (_, index) => {
        const id = `seg-${String(seed)}-${String(index)}`;
        // Include slow healthy requests (up to 15x silenceMs) to verify zero false timeouts.
        const durationMs = rng.bool(0.35)
          ? rng.int(silenceMs * 3, silenceMs * 10)
          : rng.int(100, silenceMs * 2);
        const chunkEveryMs = rng.bool(0.5)
          ? durationMs + 100 // Silent until final (prefill/model-load pattern)
          : rng.int(100, silenceMs * 2);
        return runWithSimulatedWorker(id, durationMs, chunkEveryMs, 0)
          .then((chunks) => ({ id, status: 'ok' as const, retried: false, chunks }))
          .catch(async (error: unknown) => {
            expect(error).toMatchObject({ code: 'offscreen-unavailable' });
            try {
              const retryChunks = await runWithSimulatedWorker(
                id,
                Math.min(durationMs, 1_000),
                500,
                1,
              );
              return { id, status: 'ok' as const, retried: true, chunks: retryChunks };
            } catch (retryError: unknown) {
              return { id, status: 'failed' as const, retried: true, error: retryError };
            }
          });
      });

      // Advance clock enough for every slow request, watchdog timeout, and retry to settle.
      const maxTime = silenceMs * 12 + pongTimeoutMs * 4 + 12_000;
      await vi.advanceTimersByTimeAsync(maxTime);
      now += maxTime;
      expect(now).toBeGreaterThan(0);

      const results = await Promise.all(tasks);
      try {
        for (const result of results) {
          if (!workerStops) {
            // Healthy worker (even very slow) must NEVER falsely fail or retry.
            expect(result.status).toBe('ok');
            expect(result.retried).toBe(false);
          } else if (workerRecoversOnRetry) {
            expect(result.status).toBe('ok');
          } else if (result.status === 'failed') {
            expect(result.error).toMatchObject({ code: 'offscreen-unavailable' });
          }
        }
        // No leaked watchdog timers after all requests settle.
        expect(vi.getTimerCount()).toBe(0);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `seed ${String(seed)} (requests=${String(requestCount)}, stops=${String(workerStops)}, stopAt=${String(stopAtMs)}): ${message}`,
          { cause: error },
        );
      }
    }
  });
});
