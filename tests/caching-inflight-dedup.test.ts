import { describe, expect, it } from 'vitest';
import { CachingEngine } from '@sakutto/core/engine/cache/caching-engine';
import { TranslationCache } from '@sakutto/core/engine/cache/cache';
import { MemoryTranslationCacheStore } from '@sakutto/core/engine/cache/store';
import type {
  IdentifiedEngine,
  TranslateOptions,
  TranslateSegment,
  TranslationChunk,
} from '@sakutto/core/engine/types';

function makeOptions(overrides: Partial<TranslateOptions> = {}): TranslateOptions {
  return {
    tgt: 'ja',
    form: 'polite',
    priority: 50,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collect(stream: AsyncIterable<TranslationChunk>): Promise<TranslationChunk[]> {
  const out: TranslationChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

describe('CachingEngine in-flight deduplication', () => {
  it('coalesces identical concurrent requests across separate translate() calls', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const inner: IdentifiedEngine = {
      kind: 'plamo',
      async *translate(segments: readonly TranslateSegment[], options: TranslateOptions) {
        calls += 1;
        await gate;
        if (options.signal.aborted) return;
        for (const seg of segments) {
          yield { id: seg.id, final: `訳:${seg.text}`, engine: 'plamo' };
        }
      },
    };

    const engine = new CachingEngine(
      inner,
      new TranslationCache(new MemoryTranslationCacheStore()),
      'plamo-0.8b',
    );

    const p1 = collect(engine.translate([{ id: 'b1', text: 'Add Comment' }], makeOptions()));
    const p2 = collect(
      engine.translate(
        [
          { id: 'b2', text: 'Add Comment' },
          { id: 'b3', text: 'Add Comment' },
        ],
        makeOptions(),
      ),
    );
    const p3 = collect(engine.translate([{ id: 'b4', text: 'Add Comment' }], makeOptions()));

    await Promise.resolve();
    releaseFirst();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(calls).toBe(1);
    expect(r1).toEqual([{ id: 'b1', final: '訳:Add Comment', engine: 'plamo' }]);
    expect(r2).toEqual([
      { id: 'b2', final: '訳:Add Comment', engine: 'plamo' },
      { id: 'b3', final: '訳:Add Comment', engine: 'plamo' },
    ]);
    expect(r3).toEqual([{ id: 'b4', final: '訳:Add Comment', engine: 'plamo' }]);
  });

  it('falls back cleanly when the in-flight leader is aborted', async () => {
    const leaderCtrl = new AbortController();
    let startedLeader!: () => void;
    const leaderStarted = new Promise<void>((resolve) => {
      startedLeader = resolve;
    });
    let calls = 0;
    const inner: IdentifiedEngine = {
      kind: 'plamo',
      async *translate(segments: readonly TranslateSegment[], options: TranslateOptions) {
        calls += 1;
        if (calls === 1) {
          startedLeader();
          await new Promise<void>((resolve) => {
            options.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return;
        }
        for (const seg of segments) {
          yield { id: seg.id, final: `訳:${seg.text}`, engine: 'plamo' };
        }
      },
    };

    const engine = new CachingEngine(
      inner,
      new TranslationCache(new MemoryTranslationCacheStore()),
      'plamo-0.8b',
    );

    const p1 = collect(
      engine.translate([{ id: 'a', text: 'Reply' }], makeOptions({ signal: leaderCtrl.signal })),
    );
    await leaderStarted;

    const p2 = collect(engine.translate([{ id: 'b', text: 'Reply' }], makeOptions()));
    await Promise.resolve();
    leaderCtrl.abort();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual([]);
    expect(r2).toEqual([{ id: 'b', final: '訳:Reply', engine: 'plamo' }]);
    expect(calls).toBe(2);
  });

  it('does not block a higher-priority request behind a lower-priority in-flight request', async () => {
    let releaseLow!: () => void;
    const lowGate = new Promise<void>((resolve) => {
      releaseLow = resolve;
    });
    let lowStarted!: () => void;
    const waitLow = new Promise<void>((resolve) => {
      lowStarted = resolve;
    });
    const prioritiesSeen: number[] = [];

    const inner: IdentifiedEngine = {
      kind: 'plamo',
      async *translate(segments: readonly TranslateSegment[], options: TranslateOptions) {
        prioritiesSeen.push(options.priority);
        if (options.priority === 70) {
          lowStarted();
          await lowGate;
        }
        for (const seg of segments) {
          yield { id: seg.id, final: `訳:${seg.text}`, engine: 'plamo' };
        }
      },
    };

    const engine = new CachingEngine(
      inner,
      new TranslationCache(new MemoryTranslationCacheStore()),
      'plamo-0.8b',
    );

    const low = collect(
      engine.translate([{ id: 'far', text: 'Share' }], makeOptions({ priority: 70 })),
    );
    await waitLow;

    const high = await collect(
      engine.translate([{ id: 'sel', text: 'Share' }], makeOptions({ priority: 0 })),
    );
    expect(high).toEqual([{ id: 'sel', final: '訳:Share', engine: 'plamo' }]);

    releaseLow();
    await low;
    expect(prioritiesSeen).toEqual([70, 0]);
  });

  it('does not coalesce requests with different contexts', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const inner: IdentifiedEngine = {
      kind: 'plamo',
      async *translate(segments: readonly TranslateSegment[], options: TranslateOptions) {
        calls += 1;
        if (calls === 1) await gate;
        for (const seg of segments) {
          yield { id: seg.id, final: `${options.context ?? 'none'}:${seg.text}`, engine: 'plamo' };
        }
      },
    };

    const engine = new CachingEngine(
      inner,
      new TranslationCache(new MemoryTranslationCacheStore()),
      'plamo-0.8b',
    );

    const p1 = collect(
      engine.translate(
        [{ id: 'c1', text: 'It was light.' }],
        makeOptions({ context: 'heavy box' }),
      ),
    );
    const p2 = collect(
      engine.translate(
        [{ id: 'c2', text: 'It was light.' }],
        makeOptions({ context: 'bright room' }),
      ),
    );
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(2);
    expect(r1[0]?.final).toBe('heavy box:It was light.');
    expect(r2[0]?.final).toBe('bright room:It was light.');
  });
});
