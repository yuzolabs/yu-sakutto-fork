import { describe, expect, it } from 'vitest';
import { DEFAULT_PLAN_CONFIG, planWork } from '@sakutto/core/engine/text/plan';
import { completionTokenBudget, estimateTokens } from '@sakutto/core/engine/text/tokens';
import type { TranslateSegment } from '@sakutto/core/engine/types';

function segments(...texts: string[]): TranslateSegment[] {
  return texts.map((text, index) => ({ id: `s${String(index)}`, text }));
}

describe('translation planning', () => {
  it('keeps a lone short segment as its own streaming request', () => {
    expect(planWork(segments('Sign in'))).toEqual([
      { kind: 'single', segment: { id: 's0', text: 'Sign in' } },
    ]);
  });

  it('streams the first short segment before batching the rest', () => {
    const items = planWork(
      segments('Sign in', 'Settings', 'Learn more'),
      DEFAULT_PLAN_CONFIG,
      true,
    );

    expect(items.map((item) => item.kind)).toEqual(['single', 'batch']);
    expect(items[0]).toMatchObject({ segment: { id: 's0', text: 'Sign in' } });
    expect(items[1]).toMatchObject({ text: 'Settings\nLearn more' });
  });

  it('caps a newline batch at eight segments', () => {
    const items = planWork(
      segments(...Array.from({ length: 9 }, (_, index) => `Label ${String(index)}`)),
    );

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'batch' });
    if (items[0]?.kind === 'batch') expect(items[0].segments).toHaveLength(8);
  });

  it('groups short neighbouring segments into one newline request', () => {
    const items = planWork(segments('Sign in', 'Settings', 'Learn more'));

    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe('batch');
    expect(items[0]).toMatchObject({ text: 'Sign in\nSettings\nLearn more' });
  });

  it('does not pack a piece the caller split deliberately', () => {
    const pieces = [
      { id: 'pdf-block#0', text: 'First piece.', noBatch: true },
      { id: 'other-block', text: 'Between blocks.' },
      { id: 'pdf-block#1', text: 'Second piece.', noBatch: true },
    ];

    const items = planWork(pieces);

    expect(items.map((item) => item.kind)).toEqual(['single', 'single', 'single']);
    expect(items[0]).toMatchObject({ segment: { id: 'pdf-block#0' } });
    expect(items[1]).toMatchObject({ segment: { id: 'other-block' } });
    expect(items[2]).toMatchObject({ segment: { id: 'pdf-block#1' } });
  });

  it('gives each paragraph-sized segment a prompt of its own', () => {
    // Packing two paragraphs makes the model read them as one text and holds the first
    // paragraph's first token behind the second paragraph's prefill.
    const sentence = 'The harbor market opens early and the baker sets out bread. '.repeat(5);
    const items = planWork(segments(sentence, sentence));

    expect(items.map((item) => item.kind)).toEqual(['single', 'single']);
  });

  it('keeps a packed request of labels small', () => {
    const items = planWork(
      segments(...Array.from({ length: 20 }, (_, index) => `Menu entry number ${String(index)}`)),
    );

    expect(items.length).toBeGreaterThan(1);
    for (const item of items) {
      if (item.kind !== 'batch') continue;
      expect(estimateTokens(item.text)).toBeLessThanOrEqual(DEFAULT_PLAN_CONFIG.maxBatchTokens);
    }
  });

  it('keeps long segments alone', () => {
    const long = 'A sentence. '.repeat(40);
    const items = planWork(segments('Sign in', long, 'Learn more'));

    expect(items.map((item) => item.kind)).toEqual(['single', 'single', 'single']);
  });

  it('flushes a batch when the token budget is reached', () => {
    const short = 'label '.repeat(20);
    const items = planWork(segments(short, short, short), {
      ...DEFAULT_PLAN_CONFIG,
      maxSegmentTokens: 40,
      maxBatchTokens: 60,
    });

    expect(items.length).toBeGreaterThan(1);
    expect(items[0]?.kind).toBe('batch');
    for (const item of items) {
      if (item.kind === 'batch') {
        expect(estimateTokens(item.text)).toBeLessThanOrEqual(60);
      }
    }
  });

  it('does not join a segment that already contains a line break', () => {
    const items = planWork(segments('Open\nSettings', 'Save'));
    expect(items.map((item) => item.kind)).toEqual(['single', 'single']);
    expect(items[0]).toMatchObject({ segment: { text: 'Open\nSettings' } });
  });

  it('gives empty segments their own no-op request', () => {
    const items = planWork(segments('Sign in', '   ', 'Learn more'));
    expect(items.map((item) => item.kind)).toEqual(['single', 'single', 'single']);
    expect(items[1]).toMatchObject({ segment: { id: 's1', text: '   ' } });
  });

  it('estimates CJK tokens and completion budgets conservatively', () => {
    expect(estimateTokens('こんにちは')).toBe(3);
    expect(estimateTokens('hello world')).toBe(3);
    expect(completionTokenBudget('hello')).toBe(32);
    expect(completionTokenBudget('こんにちは世界')).toBe(32);
    expect(completionTokenBudget('a'.repeat(200))).toBe(2 * estimateTokens('a'.repeat(200)) + 16);
  });

  it('leaves room to write every placeholder tag back', () => {
    // A row of links: the tags are most of the text, and the model spells each one out.
    const links = '<i1>new</i1> | <i2>past</i2> | <i3>comments</i3> | <i10>submit</i10>';
    const tags = '<i1></i1><i2></i2><i3></i3><i10></i10>'.length;
    expect(completionTokenBudget(links, 20)).toBe(20 * 2 + 16 + tags);
    expect(completionTokenBudget(links)).toBeGreaterThanOrEqual(
      Math.max(32, 2 * estimateTokens(links) + 16) + tags,
    );
    // Text that only looks like markup is not a placeholder and gets no extra room.
    expect(completionTokenBudget('a < b, <b>bold</b>, <i>x</i>', 10)).toBe(10 * 2 + 16);
  });

  it('counts a token for every digit, which the model writes back one by one', () => {
    // Seven lines like this one are the submission history of an arXiv page. The model keeps
    // every number, and at a quarter token per character the budget was half of what it wrote.
    const line = 'Mon, 12 Jun 2017 17:57:34 UTC (1,102 KB)';
    const digits = [...line].filter((character) => /[0-9]/u.test(character)).length;
    expect(digits).toBe(16);
    expect(completionTokenBudget(line.repeat(7))).toBeGreaterThanOrEqual(7 * 2 * digits);
    // Letters keep their weight: prose without numbers gets the budget it had.
    expect(completionTokenBudget('a'.repeat(200))).toBe(2 * estimateTokens('a'.repeat(200)) + 16);
    expect(completionTokenBudget('1'.repeat(200))).toBe(2 * 200 + 16);
    expect(completionTokenBudget('.'.repeat(200))).toBe(2 * 100 + 16);
  });

  it('budgets byte-fallback-heavy flags and emoji so completions can finish', () => {
    const england = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    const scotland = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
    const family = '👨\u200D👩\u200D👧\u200D👦';
    const fromEngland = `I am from England ${england} and I love tea.`;
    const goEngland = `Go England! ${england}`;
    const fromScotland = `I am from Scotland ${scotland}.`;
    const familySentence = `The ${family} waved.`;
    const mixed = `I am from England ${england} with my ${family}.`;
    const bmpSymbols = '©®™♥☀✈⚠★';

    expect(estimateTokens(england)).toBe(2);
    expect(estimateTokens(scotland)).toBe(2);
    expect(estimateTokens(family)).toBe(2);
    expect(estimateTokens(bmpSymbols)).toBe(2);
    expect(completionTokenBudget(fromEngland)).toBeGreaterThanOrEqual(80);
    expect(completionTokenBudget(goEngland)).toBeGreaterThan(32);
    expect(completionTokenBudget(fromScotland)).toBeGreaterThanOrEqual(80);
    expect(completionTokenBudget(familySentence)).toBeGreaterThan(32);
    expect(completionTokenBudget(mixed)).toBeGreaterThanOrEqual(80);
    expect(completionTokenBudget(bmpSymbols)).toBeLessThan(completionTokenBudget(england));
    expect(completionTokenBudget('★'.repeat(40))).toBeLessThan(200);
  });
});
