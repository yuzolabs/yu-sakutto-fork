import { describe, expect, it } from 'vitest';
import { AsrChunkStream, rollingCaptionDelta } from '@/captions/asr-stream';
import { isCjkTarget } from '@/shared/languages';

describe('rollingCaptionDelta', () => {
  it('returns only the new words of a growing window', () => {
    expect(rollingCaptionDelta('I had', 'I had some technical difficulties')).toEqual({
      delta: ' some technical difficulties',
      continued: true,
    });
  });

  it('keeps coverage when a window drops its leading words', () => {
    expect(
      rollingCaptionDelta(
        'I had some technical difficulties during my talk this morning',
        'during my talk this morning, so I ran back home',
      ),
    ).toEqual({ delta: ', so I ran back home', continued: true });
  });

  it('treats an unrelated window as a new sentence', () => {
    expect(rollingCaptionDelta('old speech', 'So, hi everyone.')).toEqual({
      delta: 'So, hi everyone.',
      continued: false,
    });
  });

  it('rejects a mid-word overlap instead of merging the next caption', () => {
    expect(rollingCaptionDelta('have a seat', 'eat your lunch')).toEqual({
      delta: 'eat your lunch',
      continued: false,
    });
  });

  it('keeps character overlaps in scripts without spaces', () => {
    expect(rollingCaptionDelta('駅は夜明けに', '夜明けに開きます')).toEqual({
      delta: '開きます',
      continued: true,
    });
  });
});

describe('AsrChunkStream', () => {
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  function harness() {
    const lines: string[] = [];
    const cancelled: string[] = [];
    const translated: string[] = [];
    let playhead = 0;
    const resolvers = new Map<number, (value: string) => void>();
    const stream = new AsrChunkStream({
      spaceDelimited: () => true,
      now: () => 0,
      playheadMs: () => playhead,
      translate: (delta, _context, sequence) => {
        translated.push(delta);
        return new Promise<string>((resolve) => resolvers.set(sequence, resolve));
      },
      cancel: (delta) => cancelled.push(delta),
      onLine: (_source, translation) => lines.push(translation),
    });
    return {
      stream,
      lines,
      cancelled,
      translated,
      finish(sequence: number, text: string): void {
        resolvers.get(sequence)?.(text);
      },
      seek(ms: number): void {
        playhead = ms;
      },
    };
  }

  it('appends each stable delta in original order', async () => {
    const h = harness();
    h.stream.observe('I had');
    h.stream.observe('I had some technical difficulties');
    h.finish(0, 'I had');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.lines).toEqual(['I had']);
    h.finish(1, 'some technical difficulties');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.lines).toEqual(['I had', 'I had some technical difficulties']);
    expect(h.cancelled).toEqual([]);
  });

  it('drops work whose playhead deadline has passed', async () => {
    const h = harness();
    h.stream.observe('I had');
    h.seek(3_000);
    h.stream.tick(3_000);
    expect(h.cancelled).toEqual(['I had']);
    h.finish(0, 'I had');
    await Promise.resolve();
    expect(h.lines).toEqual([]);
  });

  it('forgets the raw window on reset so a repeated caption is translated again', () => {
    const h = harness();
    h.stream.observe('Alpha beta');
    h.stream.reset();
    h.stream.observe('Alpha beta');
    expect(h.cancelled).toEqual(['Alpha beta']);
  });

  it('defers an unrelated window without punctuation instead of retiring in-flight work', async () => {
    const h = harness();
    h.stream.observe('Alpha beta');
    h.finish(0, 'Alpha beta');
    await flush();
    expect(h.lines).toEqual(['Alpha beta']);

    h.stream.observe('Alpha beta gamma'); // seq 1, in flight
    h.stream.observe('Delta epsilon'); // unrelated window, no terminal punctuation
    expect(h.cancelled).toEqual([]);

    h.finish(1, 'gamma');
    await flush();
    expect(h.lines).toEqual(['Alpha beta', 'Alpha beta gamma']);

    h.finish(2, 'Delta epsilon'); // fresh, monotonic sequence after the deferred window
    await flush();
    expect(h.lines).toEqual(['Alpha beta', 'Alpha beta gamma', 'Delta epsilon']);

    h.stream.observe('Delta epsilon zeta'); // seq 3
    h.finish(3, 'zeta');
    await flush();
    expect(h.lines).toEqual([
      'Alpha beta',
      'Alpha beta gamma',
      'Delta epsilon',
      'Delta epsilon zeta',
    ]);
  });

  it('accumulates every roll of a deferred window instead of keeping only its tail', async () => {
    const h = harness();
    h.stream.observe('Alpha beta'); // seq 0, in flight
    h.stream.observe('Gamma delta'); // unrelated window, deferred
    h.stream.observe('delta epsilon'); // rolled: Gamma has scrolled out
    h.stream.observe('epsilon zeta'); // rolled again before the first translation resolves
    expect(h.cancelled).toEqual([]);

    h.finish(0, 'Alpha beta');
    await flush();
    expect(h.lines).toEqual(['Alpha beta']);
    expect(h.translated).toEqual(['Alpha beta', 'Gamma delta epsilon zeta']);

    h.finish(1, 'Gamma delta epsilon zeta');
    await flush();
    expect(h.lines).toEqual(['Alpha beta', 'Gamma delta epsilon zeta']);
  });

  it('does not merge a deferred mid-word roll into the previous caption', async () => {
    const h = harness();
    h.stream.observe('Hello everyone'); // seq 0, in flight
    h.stream.observe('have a seat'); // deferred while the first line translates
    h.stream.observe('eat your lunch'); // mid-word overlap: a new utterance, not a roll

    h.finish(0, 'Hello everyone');
    await flush();
    expect(h.translated).toEqual(['Hello everyone', 'eat your lunch']);

    h.finish(1, 'eat your lunch');
    await flush();
    expect(h.lines).toEqual(['Hello everyone', 'eat your lunch']);
  });

  it('compares the next utterance with the last visible deferred window', async () => {
    const h = harness();
    h.stream.observe('Hello everyone'); // seq 0, in flight
    h.stream.observe('I think this will work'); // deferred head
    h.stream.observe('this will work for us'); // rolled; the head is off screen

    h.finish(0, 'Hello everyone');
    await flush();
    expect(h.translated).toEqual(['Hello everyone', 'I think this will work for us']);

    h.finish(1, 'I think this will work for us');
    await flush();
    expect(h.lines).toEqual(['Hello everyone', 'I think this will work for us']);

    h.stream.observe('I think'); // a new utterance, not the merged-but-hidden head
    expect(h.translated).toEqual(['Hello everyone', 'I think this will work for us', 'I think']);
    h.stream.observe('I think we should try it');

    h.finish(2, 'I think');
    await flush();
    expect(h.translated).toEqual([
      'Hello everyone',
      'I think this will work for us',
      'I think',
      ' we should try it',
    ]);
    h.finish(3, 'we should try it');
    await flush();
    expect(h.lines).toEqual([
      'Hello everyone',
      'I think this will work for us',
      'I think',
      'I think we should try it',
    ]);
  });

  it('finishes an ended sentence before starting the next one', async () => {
    const h = harness();
    h.stream.observe('Alpha beta.');
    h.stream.observe('Gamma delta.'); // arrived while the ended sentence is in flight
    expect(h.cancelled).toEqual([]);

    h.finish(0, 'Alpha beta.');
    await flush();
    expect(h.lines).toEqual(['Alpha beta.']);

    h.finish(1, 'Gamma delta.');
    await flush();
    expect(h.lines).toEqual(['Alpha beta.', 'Gamma delta.']);
  });

  it('finishes queued old-window deltas before replaying an unrelated window', async () => {
    const h = harness();
    h.stream.observe('I had'); // seq 0, in flight
    h.stream.observe('I had some'); // seq 1, queued behind seq 0
    h.stream.observe('A new sentence'); // no punctuation, but still deferred
    expect(h.cancelled).toEqual([]);

    h.finish(0, 'I had');
    await flush();
    expect(h.lines).toEqual(['I had']);
    h.finish(1, 'some');
    await flush();
    expect(h.lines).toEqual(['I had', 'I had some']);
    h.finish(2, 'A new sentence');
    await flush();
    expect(h.lines).toEqual(['I had', 'I had some', 'A new sentence']);
  });

  it('keeps a translated window visible while an unrelated pending window resolves', async () => {
    const h = harness();
    h.stream.observe('First window without punctuation');
    h.stream.observe('Second window without punctuation');
    expect(h.cancelled).toEqual([]);

    h.finish(0, 'First translated');
    await flush();
    expect(h.lines).toEqual(['First translated']);

    h.finish(1, 'Second translated');
    await flush();
    expect(h.lines).toEqual(['First translated', 'Second translated']);
  });

  function targetHarness(target: string, outputs: readonly string[]) {
    const lines: string[] = [];
    let index = 0;
    const stream = new AsrChunkStream({
      spaceDelimited: () => !isCjkTarget(target),
      now: () => 0,
      playheadMs: () => 0,
      translate: async () => outputs[index++] ?? '',
      cancel: () => undefined,
      onLine: (_source, translation) => lines.push(translation),
    });
    return { stream, lines };
  }

  it('joins deltas in the target language, not the source language', async () => {
    expect(isCjkTarget('ja')).toBe(true);
    expect(isCjkTarget('zh-Hant')).toBe(true);
    expect(isCjkTarget('ja-easy')).toBe(true);
    expect(isCjkTarget('th')).toBe(true);
    expect(isCjkTarget('ko')).toBe(false);
    expect(isCjkTarget('en')).toBe(false);

    const toJa = targetHarness('ja', ['駅は夜明けに開きます。', '赤い列車が待っています。']);
    toJa.stream.observe('The station opens at dawn.');
    await flush();
    toJa.stream.observe('The station opens at dawn. A red train waits.');
    await flush();
    expect(toJa.lines).toEqual([
      '駅は夜明けに開きます。',
      '駅は夜明けに開きます。赤い列車が待っています。',
    ]);

    const toKo = targetHarness('ko', ['역은 새벽에 열립니다.', '빨간 열차가 기다립니다.']);
    toKo.stream.observe('The station opens at dawn.');
    await flush();
    toKo.stream.observe('The station opens at dawn. A red train waits.');
    await flush();
    expect(toKo.lines).toEqual([
      '역은 새벽에 열립니다.',
      '역은 새벽에 열립니다. 빨간 열차가 기다립니다.',
    ]);

    const toEn = targetHarness('en', ['The station opens at dawn.', 'A red train waits.']);
    toEn.stream.observe('駅は夜明けに開きます。');
    await flush();
    toEn.stream.observe('駅は夜明けに開きます。赤い列車が待っています。');
    await flush();
    expect(toEn.lines).toEqual([
      'The station opens at dawn.',
      'The station opens at dawn. A red train waits.',
    ]);
  });

  it('keeps word boundaries for Latin fallback text under a CJK target', async () => {
    const h = targetHarness('ja', ['I had', 'technical difficulties']);
    h.stream.observe('I had');
    await flush();
    h.stream.observe('I had technical difficulties');
    await flush();
    expect(h.lines[1]).toBe('I had technical difficulties');
  });

  it('separates marked Latin output even when the target is CJK', async () => {
    const h = targetHarness('ja', ['§ja§I had', '§ja§technical difficulties']);
    h.stream.observe('I had');
    await flush();
    h.stream.observe('I had technical difficulties');
    await flush();
    expect(h.lines[1]).toBe('§ja§I had §ja§technical difficulties');
  });
});
