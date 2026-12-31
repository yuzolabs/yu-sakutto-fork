// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import {
  eachTranslatableBlock,
  isDataRowCell,
  isIndependentParagraph,
  listTranslatableBlocks,
  newRepeatedRowCache,
  repeatedCellTexts,
  resetRepeatedRowCache,
} from '@/dom/blocks';
import { buildSegment } from '@/dom/segment';

const ROW = 'display: grid; grid-template-columns: 3rem 1fr';
const LONG =
  'Evaluation suites that look convincing in a slide deck keep hiding weak baselines and lucky seeds behind a single tidy average score.';

const card = (index: number) =>
  `<article style="display: flex; flex-direction: column"><h2>Title ${index}</h2><p>${LONG} Variant ${index}.</p></article>`;
const shortRow = (rank: number, value: string) =>
  `<li style="${ROW}"><span style="display: block">${rank}</span><span style="display: block">${value}</span></li>`;
const texts = () =>
  listTranslatableBlocks(document).map((block) =>
    (block.textContent ?? '').replace(/\s+/gu, ' ').trim(),
  );
const cell = (selector: string) => {
  const found = document.querySelector(selector);
  if (!found) throw new Error(`missing ${selector}`);
  return found;
};
const lastCell = () => cell('li:last-of-type span:last-child');

function countStyleReads(run: () => void): number {
  const view = document.defaultView;
  if (!view) throw new Error('missing window');
  const original = view.getComputedStyle.bind(view);
  let calls = 0;
  view.getComputedStyle = ((element: Element) => {
    calls += 1;
    return original(element);
  }) as typeof view.getComputedStyle;
  try {
    run();
  } finally {
    view.getComputedStyle = original;
  }
  return calls;
}

describe('repeated-row scan', () => {
  it('only primes independent paragraphs from the ordinary flow, never a data row or hidden region', () => {
    document.body.innerHTML = `
      <main>
        <p id="story">${LONG}</p>
        <section translate="no"><p id="opt-out">${LONG}</p></section>
        <details><summary>More</summary><p id="hidden">${LONG}</p></details>
        <div contenteditable="true"><p id="editing">${LONG}</p></div>
        <ul>${shortRow(1, 'Common')}${shortRow(2, 'Common')}${shortRow(3, 'Common')}
          <li style="${ROW}"><span>4</span><div><p id="row">${LONG}</p></div></li>
        </ul>
      </main>`;
    expect(isIndependentParagraph(document, cell('#story'))).toBe(true);
    for (const selector of ['#row', '#hidden', '#editing', '#opt-out']) {
      expect(isIndependentParagraph(document, cell(selector)), selector).toBe(false);
    }
    expect(listTranslatableBlocks(document)).toContain(cell('#row'));
  });

  it('can prime past a form with a control named contains', () => {
    document.body.innerHTML = `<form><input name="contains"></form><p id="story">${LONG}</p>`;
    // Match the named property the browser exposes even if the test DOM does not.
    Object.defineProperty(cell('form'), 'contains', { value: cell('input'), configurable: true });
    expect(isIndependentParagraph(document, cell('#story'))).toBe(true);
  });

  it('reads styles once per card on a long card grid, not per sibling candidate', () => {
    const count = 48;
    document.body.innerHTML = `<section style="display: grid">${Array.from({ length: count }, (_, i) => card(i)).join('')}</section>`;
    const calls = countStyleReads(() => repeatedCellTexts(document));
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(count + 16);
    expect([...repeatedCellTexts(document)]).toEqual([]);
    expect(texts().filter((text) => text.startsWith('Evaluation suites'))).toHaveLength(count);
  });

  it('keeps extracted blocks and order on a mixed page', () => {
    document.body.innerHTML = `
      <section style="display: grid">${card(0)}${card(1)}</section>
      <ul>${shortRow(1, 'Common')}${shortRow(2, 'Common')}${shortRow(3, 'Common')}</ul>
      <p>Standalone closing sentence that readers definitely want translated.</p>`;
    expect([...repeatedCellTexts(document)]).toEqual(['Common']);
    expect(texts()).toEqual([
      'Title 0',
      `${LONG} Variant 0.`,
      'Title 1',
      `${LONG} Variant 1.`,
      'Standalone closing sentence that readers definitely want translated.',
    ]);
  });

  it('recomputes the group verdict on the next scan after the DOM changes', () => {
    document.body.innerHTML = `<ul>${shortRow(1, 'Common')}${shortRow(2, 'Common')}</ul>`;
    const list = cell('ul');
    const first = cell('li span');
    expect(isDataRowCell(first)).toBe(false);
    expect([...repeatedCellTexts(document)]).toEqual([]);

    list.insertAdjacentHTML('beforeend', shortRow(3, 'Common'));
    expect(isDataRowCell(first)).toBe(true);
    expect([...repeatedCellTexts(document)]).toEqual(['Common']);

    list.innerHTML = shortRow(1, 'Common');
    expect(isDataRowCell(cell('li span'))).toBe(false);
    expect([...repeatedCellTexts(document)]).toEqual([]);
  });

  it('settles mixed sibling tags independently', () => {
    const section = (rank: number) =>
      `<section style="${ROW}"><span style="display: block">${rank}</span><span style="display: block">BetaWord</span></section>`;
    document.body.innerHTML = `<div>${shortRow(1, 'AlphaWord')}${shortRow(2, 'AlphaWord')}${section(1)}${section(2)}${section(3)}</div>`;
    expect(isDataRowCell(cell('li span'))).toBe(false);
    expect(isDataRowCell(cell('section span'))).toBe(true);
    const repeated = repeatedCellTexts(document);
    expect([...repeated]).toContain('BetaWord');
    expect([...repeated]).not.toContain('AlphaWord');
  });

  it('keeps a long candidate in a qualifying group, and rejects it below the threshold', () => {
    const longRow = `<li style="${ROW}"><span style="display: block">4</span><span style="display: block">${LONG}</span></li>`;
    document.body.innerHTML = `<ul>${shortRow(1, 'antfu')}${shortRow(2, 'DayuanJiang')}${shortRow(3, 'yusukebe')}${longRow}</ul>`;
    expect(isDataRowCell(lastCell())).toBe(true);
    expect(texts()).toContain(LONG);

    document.body.innerHTML = `<ul>${shortRow(1, 'antfu')}${shortRow(2, 'DayuanJiang')}${longRow}</ul>`;
    expect(isDataRowCell(lastCell())).toBe(false);
    expect(texts()).toContain(LONG);
  });

  it('still rejects a prose-markup candidate in a qualifying group', () => {
    document.body.innerHTML = `<ul>${shortRow(1, 'antfu')}${shortRow(2, 'DayuanJiang')}${shortRow(3, 'yusukebe')}<li style="display: block">Loose words here<span>one</span><span>two</span></li></ul>`;
    expect(isDataRowCell(lastCell())).toBe(false);
  });

  it('shares one row cache across collection and segment building on a card grid', () => {
    const count = 64;
    document.body.innerHTML = `<section style="display: grid">${Array.from({ length: count }, (_, i) => card(i)).join('')}</section>`;
    const blocks = listTranslatableBlocks(document);
    expect(blocks).toHaveLength(count * 2);

    // Standalone segments rescan every sibling card for each heading and paragraph.
    const standalone = countStyleReads(() => {
      for (const block of blocks) buildSegment(block);
    });

    // One cache per scan root, as `scanRoot` passes it, settles each card once.
    const sources: string[] = [];
    const rowCache = newRepeatedRowCache();
    const shared = countStyleReads(() => {
      for (const block of eachTranslatableBlock(document, true, rowCache)) {
        sources.push(buildSegment(block, true, rowCache)?.source ?? '');
      }
    });
    expect(sources).toHaveLength(count * 2);
    expect(sources.filter((source) => source.startsWith('Evaluation suites'))).toHaveLength(count);
    expect(shared).toBeGreaterThan(0);
    expect(shared).toBeLessThanOrEqual(count * 32);
    expect(shared).toBeLessThan(standalone / 4);
  });

  it('uses a fresh row cache on the next scan after the DOM changes', () => {
    const wrapped = (version: string) =>
      `<li style="${ROW}"><span style="display: block">1</span><div><p>See <span>${version}</span> notes</p></div></li>`;
    document.body.innerHTML = `<ul>${wrapped('v1.2.3')}${wrapped('v2.0.0')}</ul>`;
    const list = cell('ul');
    const paragraph = cell('li div p');

    const firstCache = newRepeatedRowCache();
    expect([...eachTranslatableBlock(document, true, firstCache)]).toContain(paragraph);
    expect(isDataRowCell(paragraph, firstCache)).toBe(false);
    expect(buildSegment(paragraph, true, firstCache)?.source).toContain('v1.2.3');

    list.insertAdjacentHTML('beforeend', wrapped('v3.1.4'));
    const nextCache = newRepeatedRowCache();
    expect([...eachTranslatableBlock(document, true, nextCache)]).toContain(paragraph);
    expect(isDataRowCell(paragraph, nextCache)).toBe(true);
    expect(buildSegment(paragraph, true, nextCache)?.source).toBe('See <i1></i1> notes');
  });

  it('drops group and prose verdicts at the yield boundary, in place on the same cache', () => {
    const wrapped = (version: string) =>
      `<li style="${ROW}"><span style="display: block">1</span><div><p>See <span>${version}</span> notes</p></div></li>`;
    document.body.innerHTML = `<p>Opening sentence for the reader to read.</p><ul>${wrapped('v1.2.3')}${wrapped('v2.0.0')}</ul>`;
    const list = cell('ul');
    const paragraph = cell('li div p');

    // Drive the scan by hand, as `scanRoot` does across its slice yields: the same cache
    // object is handed to the generator and to every segment built from its blocks.
    const rowCache = newRepeatedRowCache();
    const blocks = eachTranslatableBlock(document, true, rowCache);
    const first = blocks.next();
    if (first.done) throw new Error('missing first block');
    const sources = [buildSegment(first.value, true, rowCache)?.source ?? ''];

    // While the walk is paused at the yield, a paint appends the third row. The verdicts
    // memoized before the yield still read the group as not repeated…
    list.insertAdjacentHTML('beforeend', wrapped('v3.1.4'));
    expect(isDataRowCell(paragraph, rowCache)).toBe(false);

    // …until the boundary reset replaces both memo maps on that same cache object.
    const groups = rowCache.groups;
    const prose = rowCache.prose;
    resetRepeatedRowCache(rowCache);
    expect(rowCache.groups).not.toBe(groups);
    expect(rowCache.prose).not.toBe(prose);
    expect(isDataRowCell(paragraph, rowCache)).toBe(true);
    expect(isDataRowCell(paragraph)).toBe(true);

    for (let step = blocks.next(); !step.done; step = blocks.next()) {
      sources.push(buildSegment(step.value, true, rowCache)?.source ?? '');
    }
    const uncached = listTranslatableBlocks(document).map(
      (block) => buildSegment(block)?.source ?? '',
    );
    expect(sources).toEqual(uncached);
  });
});
