// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { abortError } from '@sakutto/core/engine/errors';
import { isBrokenTranslation } from '@sakutto/core/engine/text/degenerate';
import type { PageEngine } from '@/dom/session';
import type {
  TranslateOptions,
  TranslateSegment,
  TranslationChunk,
} from '@sakutto/core/engine/types';
import {
  CAPTION_LIVE_PRIORITY,
  CAPTION_PLAYHEAD_PRIORITY,
  CAPTION_PREFETCH_MAX_CUES,
  CAPTION_PREFETCH_PRIORITY,
  CaptionTranslator,
  captionPrefetchWindowMs,
} from '@/captions/engine';
import type { CaptionCue } from '@/captions/cues';
import { cleanCaptionSource } from '@/captions/text-cleanup';

function cue(text: string, startMs = 0): CaptionCue {
  return { id: text, startMs, endMs: startMs + 2000, text };
}

function engineOf(
  handler: (
    segments: readonly TranslateSegment[],
    options: TranslateOptions,
  ) => AsyncIterable<TranslationChunk> | TranslationChunk[],
): PageEngine {
  return {
    async *translate(segments, options) {
      const result = handler(segments, options);
      if (Symbol.asyncIterator in result) {
        yield* result;
        return;
      }
      for (const chunk of result) yield chunk;
    },
  };
}

describe('caption translator', () => {
  it('caches a finished line and skips a second request', async () => {
    let calls = 0;
    const translator = new CaptionTranslator(
      engineOf((segments) => {
        calls += 1;
        return segments.map((segment) => ({
          id: segment.id,
          final: `訳:${segment.text}`,
          engine: 'plamo' as const,
        }));
      }),
    );
    const options = { tgt: 'ja', form: 'polite' as const };
    const first = await translator.translateCue(cue('The station opens at dawn.'), options, 2);
    const second = await translator.translateCue(cue('The station opens at dawn.'), options, 2);
    expect(first).toBe('訳:The station opens at dawn.');
    expect(second).toBe(first);
    expect(calls).toBe(1);
  });

  it('uses one normalised source for keys, prompts and cached entries', async () => {
    const raw = '♪ E T Shirts are on sale. ♪';
    const sources: string[] = [];
    let calls = 0;
    const translator = new CaptionTranslator(
      engineOf((segments) => {
        calls += 1;
        sources.push(segments[0]?.text ?? '');
        return segments.map((segment) => ({
          id: segment.id,
          final: `訳:${segment.text}`,
          engine: 'plamo' as const,
        }));
      }),
    );
    const options = { tgt: 'ja', form: 'polite' as const, asr: true };
    expect(translator.cacheKey(raw, options)).toBe(
      translator.cacheKey(cleanCaptionSource(raw, true), options),
    );

    const first = await translator.translateCue(cue(raw), options, 2);
    expect(first).toBe('訳:T Shirts are on sale.');
    expect(sources).toEqual(['T Shirts are on sale.']);
    expect(calls).toBe(1);

    expect(translator.getCached(raw, options)).toBe(first);
    expect(translator.getCached('T Shirts are on sale.', options)).toBe(first);
    const second = await translator.translateCue(cue('T Shirts are on sale.'), options, 2);
    expect(second).toBe(first);
    expect(calls).toBe(1);
    expect(sources).toEqual(['T Shirts are on sale.']);
  });

  it('keeps pipe-delimited context and text in separate cache entries', async () => {
    let calls = 0;
    const translator = new CaptionTranslator(
      engineOf((segments, options) => {
        calls += 1;
        return segments.map((segment) => ({
          id: segment.id,
          final: `訳:${options.context ?? ''}:${segment.text}`,
          engine: 'plamo' as const,
        }));
      }),
    );
    const firstOptions = { tgt: 'ja', form: 'polite' as const, src: 'en', context: 'a|b' };
    const secondOptions = { ...firstOptions, context: 'a' };

    const first = await translator.translateCue(cue('c'), firstOptions, CAPTION_LIVE_PRIORITY);
    const second = await translator.translateCue(cue('b|c'), secondOptions, CAPTION_LIVE_PRIORITY);

    expect(first).toBe('訳:a|b:c');
    expect(second).toBe('訳:a:b|c');
    expect(calls).toBe(2);
    expect(translator.getCached('c', firstOptions)).toBe(first);
    expect(translator.getCached('b|c', secondOptions)).toBe(second);

    await expect(
      translator.translateCue(cue('c'), firstOptions, CAPTION_LIVE_PRIORITY),
    ).resolves.toBe(first);
    await expect(
      translator.translateCue(cue('b|c'), secondOptions, CAPTION_LIVE_PRIORITY),
    ).resolves.toBe(second);
    expect(calls).toBe(2);
  });

  it('returns null for degenerate output so the overlay can keep the original', async () => {
    const collapsed = 'あ'.repeat(200);
    expect(isBrokenTranslation('The station opens at dawn.', collapsed)).toBe(true);
    const translator = new CaptionTranslator(
      engineOf((segments) =>
        segments.map((segment) => ({
          id: segment.id,
          final: collapsed,
          engine: 'plamo' as const,
        })),
      ),
    );
    const result = await translator.translateCue(
      cue('The station opens at dawn.'),
      { tgt: 'ja', form: 'polite' },
      CAPTION_LIVE_PRIORITY,
    );
    expect(result).toBeNull();
    expect(
      translator.getCached('The station opens at dawn.', { tgt: 'ja', form: 'polite' }),
    ).toBeUndefined();
  });

  it('returns null when the engine marks the chunk as an error', async () => {
    const translator = new CaptionTranslator(
      engineOf((segments) =>
        segments.map((segment) => ({
          id: segment.id,
          final: segment.text,
          error: true,
          engine: 'plamo' as const,
        })),
      ),
    );
    await expect(
      translator.translateCue(cue('Tickets please.'), { tgt: 'ja', form: 'polite' }, 2),
    ).resolves.toBeNull();
  });

  it('aborts in-flight work on seek', async () => {
    const translator = new CaptionTranslator(
      engineOf(async function* (segments, options) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 50);
          options.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
        yield { id: segments[0]?.id ?? 'x', final: 'too late', engine: 'plamo' as const };
      }),
    );
    const pending = translator.translateCue(
      cue('A red train waits.'),
      { tgt: 'ja', form: 'polite' },
      2,
    );
    const generation = translator.translateGeneration();
    translator.seek();
    await expect(pending).resolves.toBeNull();
    expect(translator.abortedSince(generation)).toBe(true);
  });

  it('does not cache a translation that finished after clear', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const translator = new CaptionTranslator(
      engineOf(async function* (segments) {
        await gate;
        yield { id: segments[0]?.id ?? 'x', final: 'too late', engine: 'plamo' as const };
      }),
    );
    const options = { tgt: 'ja', form: 'polite' as const };
    const pending = translator.translateCue(cue('The station opens at dawn.'), options, 2);
    translator.clear();
    release();
    await expect(pending).resolves.toBeNull();
    expect(translator.getCached('The station opens at dawn.', options)).toBeUndefined();
  });

  it('reports engine preemption as aborted so the cue can be retried', async () => {
    let calls = 0;
    const translator = new CaptionTranslator({
      async *translate(segments) {
        calls += 1;
        if (calls === 1) throw abortError();
        for (const segment of segments) {
          yield {
            id: segment.id,
            final: `訳:${segment.text}`,
            engine: 'plamo' as const,
          };
        }
      },
    });
    const options = { tgt: 'ja', form: 'polite' as const };
    await expect(
      translator.translateCueResult(cue('Tickets please.'), options, 1),
    ).resolves.toEqual({ aborted: true });
    expect(translator.getCached('Tickets please.', options)).toBeUndefined();
    await expect(translator.translateCue(cue('Tickets please.'), options, 1)).resolves.toBe(
      '訳:Tickets please.',
    );
    expect(calls).toBe(2);
  });

  it('prefetches a longer window on the GPU tier than on CPU', () => {
    expect(captionPrefetchWindowMs('g')).toBeGreaterThan(captionPrefetchWindowMs('c4'));
    expect(captionPrefetchWindowMs('c8')).toBeGreaterThan(captionPrefetchWindowMs(null));
    expect(captionPrefetchWindowMs('g', 2)).toBeGreaterThan(captionPrefetchWindowMs('g', 1));
  });

  it('drops stale live jobs so only the newest line is in flight', async () => {
    let started = 0;
    let finished = 0;
    const translator = new CaptionTranslator(
      engineOf(async function* (segments, options) {
        started += 1;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 40);
          options.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
        finished += 1;
        yield {
          id: segments[0]?.id ?? 'x',
          final: `訳:${segments[0]?.text}`,
          engine: 'plamo' as const,
        };
      }),
    );
    const options = { tgt: 'ja', form: 'polite' as const };
    const first = translator.translateCue(cue('The station opens at dawn.'), options, 2);
    translator.keepOnly('A red train waits.', options);
    const second = translator.translateCue(cue('A red train waits.'), options, 2);
    await expect(first).resolves.toBeNull();
    await expect(second).resolves.toBe('訳:A red train waits.');
    expect(finished).toBe(1);
    expect(started).toBeGreaterThanOrEqual(2);
  });

  it('asks the playhead cue to preempt a page batch', async () => {
    let seenPriority: number | undefined;
    let seenPreempt: boolean | undefined;
    let seenEager: boolean | undefined;
    const translator = new CaptionTranslator(
      engineOf((segments, options) => {
        seenPriority = options.priority;
        seenPreempt = options.preempt;
        seenEager = options.eager;
        return segments.map((segment) => ({
          id: segment.id,
          final: `訳:${segment.text}`,
          engine: 'plamo' as const,
        }));
      }),
    );
    await translator.translateCue(
      cue('The station opens at dawn.'),
      { tgt: 'ja', form: 'polite' },
      CAPTION_PLAYHEAD_PRIORITY,
    );
    expect(seenPriority).toBe(CAPTION_PLAYHEAD_PRIORITY);
    expect(seenPreempt).toBe(true);
    expect(seenEager).toBe(true);
  });

  it('promotes a pending warmer to an eager preempting playhead request', async () => {
    let releaseWarmer: () => void = () => undefined;
    const warmerGate = new Promise<void>((resolve) => {
      releaseWarmer = resolve;
    });
    const seen: TranslateOptions[] = [];
    const translator = new CaptionTranslator(
      engineOf(async function* (segments, options) {
        seen.push(options);
        if (options.priority === CAPTION_LIVE_PRIORITY) {
          // Deliberately finish despite abort: stale warmer output must not win.
          await warmerGate;
          yield {
            id: segments[0]?.id ?? 'x',
            final: '訳:stale warmer',
            engine: 'plamo' as const,
          };
          return;
        }
        yield {
          id: segments[0]?.id ?? 'x',
          final: '訳:playhead',
          engine: 'plamo' as const,
        };
      }),
    );
    const options = { tgt: 'ja', form: 'polite' as const };
    const line = cue('The station opens at dawn.');

    const warmer = translator.translateCue(line, options, CAPTION_LIVE_PRIORITY);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const playhead = translator.translateCue(line, options, CAPTION_PLAYHEAD_PRIORITY);

    expect(seen).toHaveLength(2);
    expect(seen[0]?.priority).toBe(CAPTION_LIVE_PRIORITY);
    expect(seen[0]?.eager).toBe(true);
    expect(seen[0]?.preempt).toBe(false);
    expect(seen[0]?.signal.aborted).toBe(true);
    expect(seen[1]?.priority).toBe(CAPTION_PLAYHEAD_PRIORITY);
    expect(seen[1]?.eager).toBe(true);
    expect(seen[1]?.preempt).toBe(true);
    await expect(playhead).resolves.toBe('訳:playhead');

    releaseWarmer();
    await expect(warmer).resolves.toBeNull();
    expect(translator.getCached(line.text, options)).toBe('訳:playhead');
  });

  it('prefetches later cues at prefetch priority, never live', async () => {
    const seen: number[] = [];
    const translator = new CaptionTranslator(
      engineOf((segments, options) => {
        seen.push(options.priority);
        return segments.map((segment) => ({
          id: segment.id,
          final: `訳:${segment.text}`,
          engine: 'plamo' as const,
        }));
      }),
    );
    translator.prefetch(
      [
        cue('The station opens at dawn.', 0),
        cue('A red train waits at platform two.', 2000),
        cue('Tickets are sold at the north window.', 4000),
      ],
      400,
      { tgt: 'ja', form: 'polite' },
      'g',
      1,
      new Set(),
    );
    await vi.waitFor(() => {
      expect(seen.length).toBe(3);
    });
    expect(seen.every((priority) => priority === CAPTION_PREFETCH_PRIORITY)).toBe(true);
  });

  it('caps far prefetch so a long track cannot fill the engine queue', async () => {
    const seen: string[] = [];
    const translator = new CaptionTranslator(
      engineOf((segments) => {
        seen.push(segments[0]?.text ?? '');
        return segments.map((segment) => ({
          id: segment.id,
          final: `訳:${segment.text}`,
          engine: 'plamo' as const,
        }));
      }),
    );
    const cues = Array.from({ length: 20 }, (_, index) =>
      cue(`line ${String(index)}`, index * 2_000),
    );
    translator.prefetch(cues, 0, { tgt: 'ja', form: 'polite' }, 'g');
    await vi.waitFor(() => {
      expect(seen).toHaveLength(CAPTION_PREFETCH_MAX_CUES);
    });
    expect(seen[0]).toBe('line 0');
    expect(seen).not.toContain('line 8');
  });

  it('round-trips exact numeric lexemes through opaque placeholders', async () => {
    const sources: string[] = [];
    const translator = new CaptionTranslator(
      engineOf((segments) => {
        sources.push(segments[0]?.text ?? '');
        return segments.map((segment) => ({
          id: segment.id,
          final: '訳:' + segment.text,
          engine: 'plamo' as const,
        }));
      }),
    );
    const source = 'Opus 5.5, Fable 5.2, then Opus 4.5.';
    const options = { tgt: 'ja', form: 'polite' as const, preserveNumbers: true };
    await expect(translator.translateCue(cue(source), options, 2)).resolves.toBe(
      '訳:Opus 5.5, Fable 5.2, then Opus 4.5.',
    );
    expect(sources).toEqual(['Opus ⟦N:A⟧, Fable ⟦N:B⟧, then Opus ⟦N:C⟧.']);
    expect(translator.getCached(source, options)).toBe('訳:Opus 5.5, Fable 5.2, then Opus 4.5.');
  });

  it.each(['Opus 55.', 'Opus.', 'Opus ⟦N:B⟧.', 'Opus ⟦N:A⟧ ⟦N:A⟧.'])(
    'falls back to the exact source for hostile numeric output %s without caching it',
    async (output) => {
      let calls = 0;
      const translator = new CaptionTranslator(
        engineOf((segments) => {
          calls += 1;
          return segments.map((segment) => ({
            id: segment.id,
            final: output,
            engine: 'plamo' as const,
          }));
        }),
      );
      const options = { tgt: 'ja', form: 'polite' as const, preserveNumbers: true };
      await expect(translator.translateCue(cue('Opus 5.5.'), options, 2)).resolves.toBe(
        'Opus 5.5.',
      );
      expect(translator.getCached('Opus 5.5.', options)).toBeUndefined();
      expect(translator.getFallback('Opus 5.5.', options)).toBe('Opus 5.5.');
      await expect(translator.translateCue(cue('Opus 5.5.'), options, 2)).resolves.toBe(
        'Opus 5.5.',
      );
      expect(translator.getCached('Opus 5.5.', options)).toBeUndefined();
      expect(translator.getFallback('Opus 5.5.', options)).toBe('Opus 5.5.');
      expect(calls).toBe(2);
    },
  );

  it('preserves upstream integer ASR text without inventing decimals', async () => {
    const translator = new CaptionTranslator(
      engineOf((segments) =>
        segments.map((segment) => ({
          id: segment.id,
          final: segment.text,
          engine: 'plamo' as const,
        })),
      ),
    );
    await expect(
      translator.translateCue(
        cue('Opus 55.'),
        { tgt: 'ja', form: 'polite', preserveNumbers: true },
        2,
      ),
    ).resolves.toBe('Opus 55.');
  });

  it('finishes the playhead line first when later cues would otherwise share the first batch', async () => {
    const delayMs = 25;
    const lines = Array.from({ length: 12 }, (_, index) => `line ${String(index)}`);
    const pack = async (submit: (translator: CaptionTranslator) => Promise<string | null>) => {
      let batch: Array<() => void> = [];
      let timer: ReturnType<typeof setTimeout> | null = null;
      const engine = engineOf(async function* (segments) {
        await new Promise<void>((resolve) => {
          batch.push(resolve);
          if (timer !== null) return;
          timer = setTimeout(() => {
            const size = batch.length;
            const waiting = batch;
            batch = [];
            timer = null;
            const wait = delayMs * Math.max(1, size);
            setTimeout(() => {
              for (const resume of waiting) resume();
            }, wait);
          }, 0);
        });
        yield {
          id: segments[0]?.id ?? 'x',
          final: `訳:${segments[0]?.text ?? ''}`,
          engine: 'plamo' as const,
        };
      });
      const translator = new CaptionTranslator(engine);
      const started = Date.now();
      const result = await submit(translator);
      return { result, elapsed: Date.now() - started };
    };

    const cues = lines.map((text, index) => cue(text, index * 2000));
    const packed = await pack(async (translator) => {
      translator.prefetch(cues, 400, { tgt: 'ja', form: 'polite' }, 'g');
      return translator.translateCue(
        cues[0]!,
        { tgt: 'ja', form: 'polite' },
        CAPTION_LIVE_PRIORITY,
      );
    });
    const playhead = await pack(async (translator) =>
      translator.translateCue(cues[0]!, { tgt: 'ja', form: 'polite' }, CAPTION_PLAYHEAD_PRIORITY),
    );
    expect(packed.result).toContain('line 0');
    expect(playhead.result).toContain('line 0');
    expect(playhead.elapsed).toBeLessThan(packed.elapsed);
    expect(playhead.elapsed).toBeLessThan(delayMs * 3);
    expect(packed.elapsed).toBeGreaterThan(delayMs * 8);
    // Packed 12-line window vs playhead-only, 25ms/job fake engine (see TTF report).
    expect(playhead.elapsed).toBeGreaterThan(0);
  });

  it('keeps contextual in-flight entries in retainEntries and aborts others', async () => {
    const aborted: string[] = [];
    const gates = new Map<string, () => void>();
    const translator = new CaptionTranslator(
      engineOf(async function* (segments, options) {
        const text = segments[0]?.text ?? '';
        const key = `${options.context ?? ''}=>${text}`;
        await new Promise<void>((resolve, reject) => {
          gates.set(key, resolve);
          options.signal.addEventListener(
            'abort',
            () => {
              aborted.push(key);
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
        yield {
          id: segments[0]?.id ?? 'x',
          final: `訳:${key}`,
          engine: 'plamo' as const,
        };
      }),
    );
    const keepOptions = { tgt: 'ja', form: 'polite' as const, context: 'Prev line.' };
    const dropOptions = { tgt: 'ja', form: 'polite' as const, context: 'Other line.' };
    const kept = translator.translateCue(cue('It was light.'), keepOptions, CAPTION_LIVE_PRIORITY);
    const dropped = translator.translateCue(
      cue('It was light.'),
      dropOptions,
      CAPTION_LIVE_PRIORITY,
    );

    translator.retainEntries([{ text: 'It was light.', options: keepOptions }]);
    gates.get('Prev line.=>It was light.')?.();

    await expect(dropped).resolves.toBeNull();
    await expect(kept).resolves.toBe('訳:Prev line.=>It was light.');
    expect(aborted).toEqual(['Other line.=>It was light.']);
  });

  it('prefetches cues with per-cue contextual options', async () => {
    const seen: Array<{ text: string; context?: string | undefined }> = [];
    const translator = new CaptionTranslator(
      engineOf((segments, options) => {
        seen.push({ text: segments[0]?.text ?? '', context: options.context });
        return segments.map((segment) => ({
          id: segment.id,
          final: `訳:${options.context ?? 'none'}:${segment.text}`,
          engine: 'plamo' as const,
        }));
      }),
    );
    const cues = [
      cue('The box weighed almost nothing.', 0),
      cue('It was light.', 2000),
      cue('Carry it gently.', 4000),
    ];
    const optionsFor = (target: CaptionCue) => {
      const index = cues.findIndex((candidate) => candidate.id === target.id);
      const previous = index > 0 ? cues[index - 1]?.text : undefined;
      return {
        tgt: 'ja',
        form: 'polite' as const,
        ...(previous ? { context: previous } : {}),
      };
    };

    translator.prefetch(cues, 0, optionsFor, 'g', 1, new Set([cues[0]!.id]));
    await vi.waitFor(() => {
      expect(translator.getCached('It was light.', optionsFor(cues[1]!))).toBe(
        '訳:The box weighed almost nothing.:It was light.',
      );
      expect(translator.getCached('Carry it gently.', optionsFor(cues[2]!))).toBe(
        '訳:It was light.:Carry it gently.',
      );
    });
    expect(seen).toEqual([
      { text: 'It was light.', context: 'The box weighed almost nothing.' },
      { text: 'Carry it gently.', context: 'It was light.' },
    ]);
  });
});
