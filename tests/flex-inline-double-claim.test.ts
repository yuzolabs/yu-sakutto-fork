// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { eachTranslatableBlock } from '@/dom/blocks';
import { PageSession, type PageEngine, type SessionPreferences } from '@/dom/session';

const labels = {
  original: 'Original',
  chromeNote: 'Chrome built-in',
  machine: 'PLaMo translation.',
  selectionPending: 'Translating...',
  selectionFailed: 'Failed.',
  selectionTitle: 'Selected',
  selectionIcon: 'Translate selection',
  selectionResize: 'Resize',
  selectionCopy: 'Copy',
  selectionCopied: 'Copied',
  selectionCopyFailed: 'Copy failed',
  close: 'Close',
  barHide: 'Hide the page translation bar',
  barHidden: 'Page translation bar hidden. You can turn it back on in Settings.',
  bilingualOn: 'Bilingual',
  replaceOn: 'Replace',
  barLabel: 'Progress',
  barProgress: (done: number, total: number) => `${String(done)} / ${String(total)}`,
  barRate: (tokens: string, segments: string) => `${tokens} tok/s · ${segments} seg/s`,
  barDone: 'Done.',
  barPartial: (blocks: number) => `${String(blocks)} left.`,
  modelMissing: 'Missing model.',
  barOriginal: 'Restore',
  barAlways: 'Always',
  barAlwaysOn: 'Always on.',
};

const prefs: SessionPreferences = {
  targetLanguage: 'ja',
  targetExplicit: true,
  form: 'polite',
  display: 'replace',
  auto: 'ask',
  host: 'example.com',
  context: false,
  tier: 'c8',
  pace: 'quality',
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('flex container with direct text, inline child, and block child', () => {
  it('does not yield the folded inline child alongside the parent and nested block', () => {
    const row = document.createElement('div');
    row.style.display = 'flex';
    row.append('Author: ');
    const inline = document.createElement('span');
    inline.textContent = 'Jane Doe';
    row.append(inline, ' ');
    const nested = document.createElement('div');
    nested.textContent = 'Senior researcher';
    row.append(nested);
    document.body.append(row);

    const blocks = [...eachTranslatableBlock(document)];
    expect(blocks).toContain(row);
    expect(blocks).toContain(nested);
    expect(blocks).not.toContain(inline);
  });

  it('still yields an independent block nested inside a folded inline child such as a card link', () => {
    const row = document.createElement('div');
    row.style.display = 'flex';
    row.append('Featured: ');
    const lead = document.createElement('div');
    lead.textContent = 'Main summary';
    row.append(lead);
    const link = document.createElement('a');
    link.href = '/card';
    link.append('Open ');
    const cardCopy = document.createElement('div');
    cardCopy.textContent = 'Nested copy';
    link.append(cardCopy);
    row.append(link);
    const hiddenLink = document.createElement('a');
    hiddenLink.href = '/hidden';
    hiddenLink.setAttribute('translate', 'no');
    const hiddenCopy = document.createElement('div');
    hiddenCopy.textContent = 'Skipped copy';
    hiddenLink.append(hiddenCopy);
    row.append(hiddenLink);
    document.body.append(row);

    const blocks = [...eachTranslatableBlock(document)];
    expect(blocks).toContain(row);
    expect(blocks).toContain(lead);
    expect(blocks).toContain(cardCopy);
    expect(blocks).not.toContain(link);
    expect(blocks).not.toContain(hiddenCopy);
  });

  it('yields a block-styled non-block child inside a text-free folded inline wrapper', () => {
    const row = document.createElement('div');
    row.style.display = 'flex';
    row.append('Label: ');
    const link = document.createElement('a');
    link.href = '/card';
    const blockSpan = document.createElement('span');
    blockSpan.style.display = 'block';
    blockSpan.textContent = 'Nested copy';
    link.append(blockSpan);
    row.append(link);
    const sibling = document.createElement('div');
    sibling.textContent = 'Sibling copy';
    row.append(sibling);
    document.body.append(row);

    const blocks = [...eachTranslatableBlock(document)];
    expect(blocks).toContain(row);
    expect(blocks).toContain(blockSpan);
    expect(blocks).toContain(sibling);
    expect(blocks).not.toContain(link);
  });

  it('restores a number-only inline span cleanly even after translation adds target-script letters and a rescan runs', async () => {
    document.documentElement.lang = 'en';
    const row = document.createElement('div');
    row.style.display = 'flex';
    row.append('Total reviews in all languages: ');
    const count = document.createElement('span');
    count.textContent = '393,664';
    row.append(count, ' ');
    const rating = document.createElement('div');
    rating.textContent = 'Overwhelmingly Positive';
    row.append(rating);
    document.body.append(row);

    const engine: PageEngine = {
      async *translate(segments) {
        for (const seg of segments) {
          if (seg.text.includes('393,664')) {
            yield {
              id: seg.id,
              final: seg.text
                .replace('Total reviews in all languages:', '全言語のレビュー総数：')
                .replace('393,664', '393,664件'),
              engine: 'plamo',
            };
          } else if (seg.text.includes('Overwhelmingly Positive')) {
            yield { id: seg.id, final: '圧倒的に高評価', engine: 'plamo' };
          } else {
            yield { id: seg.id, final: '追加のレビューメモ。', engine: 'plamo' };
          }
        }
      },
    };

    const session = new PageSession(document, {
      engine,
      labels,
      preferences: prefs,
      scheduleFrame: (cb) => cb(),
      debounceMs: 0,
    });

    await session.translate();
    await session.whenIdle();

    expect(count.textContent).toBe('393,664件');
    expect(rating.textContent).toBe('圧倒的に高評価');
    expect(row.hasAttribute('data-sakutto-id')).toBe(true);
    expect(count.hasAttribute('data-sakutto-id')).toBe(false);

    // Trigger a DOM rescan (as happens when a page mutates sibling content after translation)
    const extra = document.createElement('p');
    extra.textContent = 'Added review note.';
    document.body.append(extra);
    await new Promise((r) => setTimeout(r, 40));
    await session.whenIdle();

    expect(count.hasAttribute('data-sakutto-id')).toBe(false);

    session.restore();
    expect(count.textContent).toBe('393,664');
    expect(rating.textContent).toBe('Overwhelmingly Positive');
    expect(row.textContent).toContain('Total reviews in all languages:');
    session.dispose();
  });

  it('does not double-claim a block-styled span child whose text slot is already owned by a block ancestor', async () => {
    document.documentElement.lang = 'en';
    const row = document.createElement('div');
    row.style.display = 'block';
    row.append('Total reviews in all languages: ');
    const count = document.createElement('span');
    count.style.display = 'block';
    count.textContent = '393,681';
    row.append(count, ' ');
    const rating = document.createElement('div');
    rating.textContent = 'Overwhelmingly Positive';
    row.append(rating);
    document.body.append(row);

    const engine: PageEngine = {
      async *translate(segments) {
        for (const seg of segments) {
          if (seg.text.includes('393,681')) {
            yield {
              id: seg.id,
              final: seg.text
                .replace('Total reviews in all languages:', '全言語のレビュー合計：')
                .replace('393,681', '393,681件'),
              engine: 'plamo',
            };
          } else if (seg.text.includes('Overwhelmingly Positive')) {
            yield { id: seg.id, final: '圧倒的に高評価', engine: 'plamo' };
          } else {
            yield { id: seg.id, final: '追加メモ。', engine: 'plamo' };
          }
        }
      },
    };

    const session = new PageSession(document, {
      engine,
      labels,
      preferences: prefs,
      scheduleFrame: (cb) => cb(),
      debounceMs: 0,
    });

    await session.translate();
    await session.whenIdle();

    expect(count.textContent).toBe('393,681件');
    expect(count.hasAttribute('data-sakutto-id')).toBe(false);

    const extra = document.createElement('p');
    extra.textContent = 'Added note.';
    document.body.append(extra);
    await new Promise((r) => setTimeout(r, 40));
    await session.whenIdle();

    expect(count.hasAttribute('data-sakutto-id')).toBe(false);

    session.restore();
    expect(count.textContent).toBe('393,681');
    expect(rating.textContent).toBe('Overwhelmingly Positive');
    session.dispose();
  });
});
