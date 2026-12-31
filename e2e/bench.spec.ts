import { expect, test } from '@playwright/test';

import { BENCH_PAGES } from '../scripts/bench/pages';
import { isBenchRecord, type BenchRecord } from '../scripts/bench/history';
import type { MockPace } from '../scripts/bench/page-metrics';
import { workingTree } from '../scripts/bench/pages-runner';

const largePage = 'huge-1200-blocks';
const otherPages = BENCH_PAGES.map((page) => page.name).filter((page) => page !== largePage);
// The 1,200-block CI smoke test checks completion and schema, not historical mock timings,
// so avoid ~50s of synthetic setTimeout sleep while keeping async streaming deltas intact.
const largePageSmokePace: MockPace = { ttfbMs: 2, msPerChar: 0.02, deltas: 3 };

async function measurePages(only: readonly string[], mockPace?: MockPace) {
  const { runPageBench } = await import('../scripts/bench/pages-runner');
  const result = await runPageBench({
    mode: 'mock',
    only,
    samples: 1,
    // Start visible prose in the decode turn, even in sentence mode.
    reveal: 'sentence',
    captureTrace: true,
    writeHistory: false,
    writeSummary: false,
    ...(mockPace ? { mockPace } : {}),
  });
  expect(result.records.map((record) => record.page)).toEqual(only);
  for (const record of result.records) expectTranslated(record);
  return result;
}

function expectTranslated(record: BenchRecord): void {
  expect(isBenchRecord(record), `${record.page} does not match the schema`).toBe(true);
  expect(record.mode).toBe('mock');
  expect(record.engine.label).toBe('mock');
  expect(record.commit).toMatch(/^[0-9a-f]{7,40}$/u);

  // The recorder saw the extension translate the page: a null here means the harness
  // never reached a translation and the numbers would be meaningless.
  expect(record.metrics.firstTextMs, `${record.page} never painted`).not.toBeNull();
  expect(record.metrics.fullPageMs, `${record.page} never finished`).not.toBeNull();
  expect(record.metrics.outputChars).toBeGreaterThan(0);
  expect(record.metrics.commitsPerSecond).not.toBeNull();
  expect(record.metrics.timedOut).toBe(false);
  expect(record.metrics.state, `${record.page} settled in the wrong state`).toBe('translated');
  expect(record.metrics.blocks.finished).toBe(
    record.metrics.blocks.total - record.metrics.blocks.code,
  );
}

let tree: { commit: string; dirty: boolean };

test.beforeAll(() => {
  tree = workingTree();
});

test.skip(
  process.env.SAKUTTO_E2E_REAL === '1',
  'The mock bench needs the fake-engine build; run "pnpm bench:live" for real model numbers.',
);

/**
 * The default PR job runs the mock bench, so the fixtures, the unpacked extension and the
 * command path cannot rot. It downloads no model: the fake in-page translator answers
 * instead, and the numbers describe scheduling and harness overhead rather than model
 * speed. Live numbers come from `pnpm bench:live` on a machine that has the model.
 */
test.describe('page bench', () => {
  test.setTimeout(4 * 60 * 1000);

  // A live build has no fake engine, so the mock bench cannot run against it. The live
  // numbers come from `pnpm bench:live`, not from this suite.
  test.skip(
    process.env.SAKUTTO_E2E_REAL === '1',
    'The mock bench needs the fake-engine build; use "pnpm bench:live" for real model numbers.',
  );

  test('measures the 1,200-block fixture in Chromium with the unpacked extension', async () => {
    const result = await measurePages([largePage], largePageSmokePace);
    expect(result.records.filter((record) => record.headline)).toHaveLength(0);
  });

  test('measures the remaining fixtures in Chromium with the unpacked extension', async () => {
    const result = await measurePages(otherPages);

    const article = result.records.find((record) => record.page === 'long-article');
    expect(article?.metrics.blocks.prose).toBeGreaterThanOrEqual(20);

    // Short cards and labels must not go to the engine one block at a time. The mock
    // bench keeps the request shape deterministic; the first-visible assertions below
    // keep the immediate first-heading / first-paragraph path intact.
    const cards = result.records.find((record) => record.page === 'many-cards');
    expect(cards?.metrics.engineWork.batches).toBeLessThanOrEqual(12);
    expect(cards?.metrics.engineWork.batches).toBeGreaterThan(0);
    const cardTrace = cards?.trace?.perf ?? [];
    const lede = cardTrace.find((block) => block.benchId === 'lede');
    const firstCardHeading = cardTrace.find((block) => block.benchId === 'c1-h');
    const firstCardBody = cardTrace.find((block) => block.benchId === 'c1-p');
    // The lede is the first visible prose block and must start outside the card-heading
    // pack. Once it has started, the card heading and body share one packed request.
    expect(firstCardHeading?.requestMs).not.toBe(lede?.requestMs);
    expect(firstCardBody?.requestMs).toBe(firstCardHeading?.requestMs);
    const mixed = result.records.find((record) => record.page === 'mixed-ui');
    expect(mixed?.metrics.engineWork.batches).toBeLessThanOrEqual(12);
    expect(mixed?.metrics.engineWork.batches).toBeGreaterThan(0);

    // The headline fixture must be identifiable and carry the two summary numbers.
    expect(article?.headline).toBe(true);
    expect(result.records.filter((record) => record.headline)).toHaveLength(1);
    expect(article?.engine.accelerator).toBe('mock');
    expect(article?.engine.accelerateLabel).toBe('mock translator');
    const headline = result.headline;
    expect(headline.fixture).toBe('long-article');
    expect(headline.timeToFirstParagraphMs).not.toBeNull();
    expect(headline.fullPageMs).not.toBeNull();

    // The lead-then-tail page must show a real gap: the first paragraph lands well
    // before the page finishes, which is the split the lead-then-tail page exists for.
    const tail = result.records.find((record) => record.page === 'first-paragraph-then-long-tail');
    expect(tail?.metrics.firstVisibleTextMs).not.toBeNull();
    expect(tail?.metrics.fullPageMs).not.toBeNull();
    expect(tail?.metrics.fullPageMs ?? 0).toBeGreaterThan(tail?.metrics.firstVisibleTextMs ?? 0);

    // A page that mounts content after first paint must be captured too, otherwise the
    // late-mount fixture would silently measure only the first screen.
    const spa = result.records.find((record) => record.page === 'late-mount-spa');
    expect(spa?.metrics.lateBlocks).toBeGreaterThan(0);

    // The first decoded chunk of an on-screen block paints in the decode turn on all
    // three first-paint fixtures. A heading that held its chunk until a sentence ended
    // made the engine's paint stage bimodal even while the first paragraph was on time.
    for (const page of ['long-article', 'single-long-paragraph', 'late-mount-spa']) {
      const target = result.records.find((record) => record.page === page);
      expect(target?.trace, `${page} has no per-block trace`).toBeDefined();
      const visible = (target?.trace?.perf ?? []).filter(
        (block) => block.band === 'visible' && block.tokenMs !== null && block.writeMs !== null,
      );
      const first = [...visible].sort((a, b) => (a.tokenMs ?? 0) - (b.tokenMs ?? 0))[0];
      expect(first, `${page} painted nothing visible`).toBeDefined();
      if (first?.tokenMs === undefined || first.tokenMs === null || first.writeMs === null)
        continue;
      expect(
        first.writeMs - first.tokenMs,
        `${page} held the first token before its first write`,
      ).toBeLessThanOrEqual(5);
      const paint = target?.metrics.engineWork.paintMs;
      expect(
        paint === null || paint === undefined ? Infinity : paint,
        `${page} has a paint tail`,
      ).toBeLessThanOrEqual(5);
    }

    expect(result.summary).toContain('Mock mode replaces the model');
    expect(result.summary).toContain('## Headline numbers (long-article)');
  });

  test('stamps records with the build commit', () => {
    expect(tree.commit).toMatch(/^[0-9a-f]{7,40}$/u);
    expect(typeof tree.dirty).toBe('boolean');
  });
});
