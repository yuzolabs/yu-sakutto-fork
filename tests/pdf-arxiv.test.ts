import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import papers from '../bench/pdf/arxiv/corpus.json';
import { sourceLineExposed } from '../scripts/bench/arxiv/analyze';
import { PAPER_ID, PDF_LIMIT, pdfCache } from '../scripts/bench/arxiv/cache';
import { compareRuns } from '../scripts/bench/arxiv/compare';
import { RULES, runFailed, type Finding, type Run } from '../scripts/bench/arxiv/model';
import { findingsOf, renderReport } from '../scripts/bench/arxiv/report';
import { releaseTag } from '../scripts/bench/arxiv/version';
import type { PageMetrics } from '../src/pdf/metrics';

const paper = { id: '2611.23990v1', title: 'Test </script><img src=x>', category: 'cs.SE' };
const findings: Finding[] = [
  { kind: 'label-overflow', role: 'label', detail: 'Overflow', snippet: '</script>' },
];
const metrics = {
  overlapPairs: 0,
  overlapArea: 0,
  crossColumnCovers: 0,
  uncoveredSourceLines: 0,
  underCoveredProse: 0,
  prosePaintedOnly: 1,
  minFontSize: 8,
} as PageMetrics;
const revision = {
  version: '1.10.0',
  tag: 'v1.10.0',
  commit: 'b87f145590c06a7e81f38bd27adbb790c5e41e30',
  dirty: false,
};

function fixture(): Run {
  return {
    schema: 1,
    timestamp: '2026-11-28T09:00:00.000Z',
    sakutto: revision,
    harness: revision,
    environment: {
      node: '24.0.0',
      pnpm: '12.15.0',
      pdfjs: '4.10.38',
      os: 'test',
      lockfileHash: 'lock',
    },
    selection: {
      corpusHash: 'test',
      corpusSize: 1069,
      maxPages: 12,
      page: null,
      ids: [],
      categories: [],
      limit: null,
      offline: true,
    },
    rules: RULES,
    papers: [
      {
        ...paper,
        hash: 'pdf',
        numPages: 2,
        pages: [
          { page: 1, findings, metrics },
          { page: 2, findings: [], metrics },
        ],
      },
    ],
  };
}

describe('arXiv corpus', () => {
  it('has 1,069 distinct, versioned IDs across the 16 recorded categories', () => {
    expect(papers).toHaveLength(1069);
    expect(new Set(papers.map(({ id }) => id)).size).toBe(1069);
    expect(papers.every(({ id }) => PAPER_ID.test(id))).toBe(true);
    expect(new Set(papers.map(({ category }) => category)).size).toBe(16);
  });

  it('honors Retry-After and verifies bytes before reusing the PDF offline', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arxiv-cache-test-'));
    const body = '%PDF-1.7\nfixture';
    let time = 0;
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '7' } }))
      .mockResolvedValueOnce(new Response(body));
    const sleep = vi.fn(async (ms: number) => {
      time += ms;
    });
    const get = pdfCache(directory, { fetch, sleep, now: () => time });
    try {
      await expect(get(paper.id, true)).rejects.toThrow('cache unavailable');
      expect(fetch).not.toHaveBeenCalled();
      const first = await get(paper.id, false);
      expect(sleep).toHaveBeenCalledWith(7000);
      expect((await readFile(join(directory, `${paper.id}.pdf.sha256`), 'utf8')).trim()).toBe(
        first.hash,
      );
      await expect(get(paper.id, true)).resolves.toEqual(first);
      await writeFile(join(directory, `${paper.id}.pdf`), `${body}!`);
      await expect(get(paper.id, true)).rejects.toThrow('checksum');
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects non-PDF and oversized responses before creating a cache entry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arxiv-size-test-'));
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('<html>'))
      .mockResolvedValueOnce(
        new Response('%PDF-1.7', { headers: { 'Content-Length': String(PDF_LIMIT + 1) } }),
      );
    const get = pdfCache(directory, { fetch, sleep: async () => undefined, now: () => 0 });
    try {
      await expect(get(paper.id, false)).rejects.toThrow('Invalid PDF header');
      await expect(get(paper.id, false)).rejects.toThrow('exceeds 40 MiB');
      await expect(readFile(join(directory, `${paper.id}.pdf`))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('restarts a failed body stream before publishing the cache entry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arxiv-stream-test-'));
    const failedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('Interrupted download'));
      },
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(failedBody))
      .mockResolvedValueOnce(new Response('%PDF-1.7\nfixture'));
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    try {
      await expect(
        pdfCache(directory, { fetch, sleep, now: () => 0 })(paper.id, false),
      ).resolves.toMatchObject({ hash: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledWith(1000);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('arXiv baseline', () => {
  it('counts actual left or right exposure beyond half a point, allowing flush edges', () => {
    const line = { x: 10, width: 100 };
    expect(sourceLineExposed(line, line)).toBe(false);
    expect(sourceLineExposed(line, { x: 9.375, width: 101.25 })).toBe(false);
    expect(sourceLineExposed(line, { x: 10.5, width: 99 })).toBe(false);
    expect(sourceLineExposed(line, { x: 10.51, width: 100 })).toBe(true);
    expect(sourceLineExposed(line, { x: 10, width: 99.49 })).toBe(true);
  });
  it('normalizes version shorthand to a release tag and rejects branch names', () => {
    expect(releaseTag('v1.10.1')).toBe('v1.10.1');
    expect(releaseTag('1.10.1')).toBe('v1.10.1');
    expect(() => releaseTag('upstream/main')).toThrow('Invalid release tag');
  });

  it('keeps page regressions even if aggregate counts are flat', () => {
    const before = fixture();
    const after = fixture();
    after.papers[0]!.pages = [
      { page: 1, findings: [], metrics },
      { page: 2, findings, metrics: { ...metrics, overlapArea: 14 } },
    ];
    const result = compareRuns(before, after);
    expect(result.common).toBe(2);
    expect(result.counts['label-overflow']).toEqual({
      before: 1,
      after: 1,
      improved: 1,
      worsened: 1,
    });
    expect(result.changes.filter(({ worse }) => worse)).toMatchObject([
      { page: 2, metric: 'label-overflow' },
      { page: 2, metric: 'overlapArea' },
    ]);
  });

  it('excludes failed pages and changed PDFs from improvement counts', () => {
    const before = fixture();
    const after = fixture();
    after.papers[0]!.pages = [
      { page: 1, error: 'parse failed' },
      { page: 2, findings: [], metrics },
    ];
    expect(runFailed(after)).toBe(true);
    expect(compareRuns(before, after)).toMatchObject({
      common: 1,
      changes: [],
      excluded: [{ page: 1, reason: 'Page analysis failed' }],
    });
    after.papers[0]!.hash = 'different';
    expect(compareRuns(before, after)).toMatchObject({
      common: 0,
      changes: [],
      excluded: [{ reason: 'PDF checksum differs' }],
    });
  });

  it('refuses to compare runs with different rules', () => {
    const before = { ...fixture(), rules: { ...RULES, stub: 'old' } } as unknown as Run;
    expect(compareRuns(before, fixture())).toMatchObject({ status: 'incompatible', common: 0 });
  });

  it('keeps line, block and whole-page observations distinct on the same page', () => {
    const run = fixture();
    run.papers[0]!.pages = [
      {
        page: 1,
        metrics: { ...metrics, uncoveredSourceLines: 4, underCoveredProse: 2, minFontSize: 5 },
        findings: [
          { kind: 'uncovered-source', role: 'page', detail: 'lines=4, prose=2' },
          { kind: 'tiny-font-shrink', role: 'page', detail: 'min=5 pt' },
        ],
      },
    ];
    expect(findingsOf(run).map(({ kind, count }) => [kind, count])).toEqual([
      ['uncovered-source', 4],
      ['undercovered-prose', 2],
      ['tiny-font-shrink', 1],
    ]);
  });

  it('counts overlap pairs on a shared page and separates unread PDFs and page failures', async () => {
    const after = fixture();
    const overlap: Finding = { kind: 'overlap-pairs', role: 'page', detail: 'overlap' };
    after.papers[0]!.pages = [
      { page: 1, findings: [overlap], metrics: { ...metrics, overlapPairs: 5 } },
      { page: 2, error: 'page failed' },
    ];
    after.papers.push({
      ...paper,
      id: '2611.23991v1',
      hash: null,
      pages: [],
      numPages: null,
      error: 'unread',
    });
    const html = await renderReport(after);
    expect(html).toContain('読み込んだ論文 PDF<strong>1 本</strong>');
    expect(html).toContain('不具合らしい現象（延べ）<strong>5 件</strong>');
    expect(html).toContain(
      '描画の重なり候補</th><td>5 ペア</td><td>1 本</td><td>1 ページ</td></tr>',
    );
  });

  it('embeds paper text as data and identifies the inspected worktree and documents manual reproduction', async () => {
    const run = fixture();
    run.sakutto = { ...run.sakutto, tag: null, branch: 'feature/pdf', dirty: true };
    const html = await renderReport(run);
    expect(html).toContain('ブランチ feature/pdf · b87f145 · 未コミット変更あり');
    expect(html).toContain('.output/chrome-mv3');
    expect(html).not.toContain('比較元');
    run.sakutto = revision;
    const served = await renderReport(run, {
      token: 'test-token',
      versions: ['v1.10.1', 'v1.10.0'],
    });
    expect(served).toContain('<select id="version" required>');
    expect(served).toContain('<option value="v1.10.0" selected>v1.10.0</option>');
    expect(html).not.toContain('</script><img');
    expect(html).toContain('\\u003c/script>');
  });
});
