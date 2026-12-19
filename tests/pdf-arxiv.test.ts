import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import papers from '../bench/pdf/arxiv/corpus.json';
import { sourceLineExposed } from '../scripts/bench/arxiv/analyze';
import { PAPER_ID, PDF_LIMIT, pdfCache } from '../scripts/bench/arxiv/cache';
import { compareRuns } from '../scripts/bench/arxiv/compare';
import { diffPlacedPageBoxes, exportAnalyzedPdf } from '../scripts/bench/arxiv/export-pdf';
import { RULES, runFailed, type Finding, type Run } from '../scripts/bench/arxiv/model';
import { findingsOf, renderDiffGallery, renderReport } from '../scripts/bench/arxiv/report';
import {
  createArxivTranslator,
  TranslationCache,
  translationCacheKey,
} from '../scripts/bench/arxiv/translate';
import { releaseTag } from '../scripts/bench/arxiv/version';
import type { LayoutBlock } from '../src/pdf/layout';
import type { PageMetrics } from '../src/pdf/metrics';
import { coverPaintLayout, type PlacedBlock } from '../src/pdf/place';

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

  it('persists block translations in NDJSON and tolerates a truncated trailing line', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arxiv-tr-cache-'));
    const cachePath = join(directory, 'translations.jsonl');
    try {
      const key = translationCacheKey({
        model: 'plamo-3-translate-0.8b-q4_k_m',
        target: 'ja',
        form: 'polite',
        sourceText: 'Hello world.',
      });
      const first = new TranslationCache(cachePath);
      await first.load();
      await first.set(key, 'こんにちは世界。');
      const raw = await readFile(cachePath, 'utf8');
      await writeFile(cachePath, `${raw}{"key":"truncated`);

      const reloaded = new TranslationCache(cachePath);
      await reloaded.load();
      expect(reloaded.get(key)).toBe('こんにちは世界。');
      expect(reloaded.size).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('translates blocks via @sakutto/core/server and reuses cached translations across runs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arxiv-local-server-'));
    const cachePath = join(directory, 'cache.jsonl');
    const mockFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ text: 'テスト翻訳結果です。', finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const blockA = { text: 'First test sentence.' } as LayoutBlock;
    const blockB = { text: 'First test sentence.' } as LayoutBlock;
    try {
      const translator = await createArxivTranslator({
        mode: 'local-server',
        serverUrl: 'http://127.0.0.1:8080/v1',
        model: 'plamo-3-translate-0.8b-q4_k_m',
        parallel: 2,
        cachePath,
        fetch: mockFetch,
      });
      expect(translator.ruleTag).toBe('local-server:plamo-3-translate-0.8b-q4_k_m');
      const first = await translator.translateBlocks([blockA, blockB]);
      expect(first.get(blockA)).toBe('テスト翻訳結果です。');
      expect(first.get(blockB)).toBe('テスト翻訳結果です。');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await translator.dispose();

      // Second run with a fresh translator instance should hit the disk cache without calling fetch.
      const secondTranslator = await createArxivTranslator({
        mode: 'local-server',
        serverUrl: 'http://127.0.0.1:8080/v1',
        model: 'plamo-3-translate-0.8b-q4_k_m',
        parallel: 2,
        cachePath,
        fetch: mockFetch,
      });
      const second = await secondTranslator.translateBlocks([blockA]);
      expect(second.get(blockA)).toBe('テスト翻訳結果です。');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(secondTranslator.summary().hits).toBe(1);
      expect(secondTranslator.summary().misses).toBe(0);
      await secondTranslator.dispose();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('marks stub and local-server runs as incompatible in compareRuns', () => {
    const stubRun = fixture();
    const realRun = fixture();
    realRun.rules = { ...RULES, stub: 'local-server:plamo-3-translate-0.8b-q4_k_m' };
    const comparison = compareRuns(stubRun, realRun);
    expect(comparison.status).toBe('incompatible');
  });

  it('exports a valid vector-overlay translated PDF in Node.js and links it in the dashboard', async () => {
    const sourceBytes = new Uint8Array(await readFile(join(process.cwd(), 'bench/pdf/paper.pdf')));
    const fontBytes = new Uint8Array(
      await readFile(join(process.cwd(), 'vendor/fonts/MPLUS1p-Regular.ttf')),
    );
    const block = {
      box: { x: 48, y: 72, width: 220, height: 14 },
      room: { x: 48, y: 72, width: 220, height: 14 },
      lines: [],
      text: 'Sample heading',
      role: 'heading',
      column: 0,
      fontSize: 12,
      align: 'left',
      bold: true,
      italic: false,
      writing: 0,
    } as unknown as LayoutBlock;
    const placed: PlacedBlock[] = [
      {
        block,
        translation: 'サンプル見出し',
        paint: true,
        overflow: false,
        fit: {
          fontSize: 10,
          lineHeight: 13,
          width: 140,
          height: 13,
          lines: ['サンプル見出し'],
          fits: true,
          grown: false,
        },
        drawn: { x: 48, y: 72, width: 140, height: 13 },
      },
    ];
    const exported = await exportAnalyzedPdf({
      sourceBytes,
      pages: [{ pageIndex: 0, pageWidth: 612, pageHeight: 792, placed }],
      fontBytes,
      coverOf: coverPaintLayout,
      title: 'paper-after',
    });
    const parsed = await PDFDocument.load(exported);
    expect(parsed.getPageCount()).toBe(1);
    expect(parsed.getTitle()).toBe('paper-after');

    const run = fixture();
    run.translator = {
      mode: 'local-server',
      model: 'plamo-3-translate-0.8b',
      serverUrl: 'http://127.0.0.1:8080',
      hits: 10,
      misses: 2,
      failed: 0,
    };
    run.papers[0]!.exportedPdf = {
      before: './pdfs/2611.23990v1-before.pdf',
      after: './pdfs/2611.23990v1-after.pdf',
      beforePng: './pdfs/2611.23990v1-before.png',
      afterPng: './pdfs/2611.23990v1-after.png',
      pages: [
        {
          page: 1,
          beforePdf: './pdfs/2611.23990v1-before.pdf',
          afterPdf: './pdfs/2611.23990v1-after.pdf',
          beforePng: './pdfs/2611.23990v1-before.png',
          afterPng: './pdfs/2611.23990v1-after.png',
          beforeChanges: 3,
          afterChanges: 4,
        },
      ],
    };
    const html = await renderReport(run);
    expect(html).toContain('実モデル翻訳（plamo-3-translate-0.8b）によるレイアウト検査');
    expect(html).toContain('./pdfs/2611.23990v1-before.pdf');
    expect(html).toContain('./pdfs/2611.23990v1-after.pdf');
    expect(html).toContain('./diff.html');
    expect(html).toContain('id="exports"');

    const diffHtml = renderDiffGallery(run);
    expect(diffHtml).toContain('Before（修正前・赤枠）');
    expect(diffHtml).toContain('After（修正後・緑枠）');
    expect(diffHtml).toContain('./pdfs/2611.23990v1-before.png');
    expect(diffHtml).toContain('./pdfs/2611.23990v1-after.png');
    expect(diffHtml).toContain('./index.html');

    // PNG-only mode (without --export-pdf): omit PDF links in both report and diff gallery.
    const pngOnlyRun = fixture();
    pngOnlyRun.papers[0]!.exportedPdf = {
      beforePng: './pdfs/2611.23990v1-before.png',
      afterPng: './pdfs/2611.23990v1-after.png',
      pages: [
        {
          page: 1,
          beforePng: './pdfs/2611.23990v1-before.png',
          afterPng: './pdfs/2611.23990v1-after.png',
          beforeChanges: 2,
          afterChanges: 2,
        },
      ],
    };
    const pngOnlyHtml = await renderReport(pngOnlyRun);
    expect(pngOnlyHtml).toContain('出力した比較画像（PNG）');
    expect(pngOnlyHtml).not.toContain('修正前 PDF');
    expect(pngOnlyHtml).not.toContain('修正後 PDF');
    const pngOnlyDiff = renderDiffGallery(pngOnlyRun);
    expect(pngOnlyDiff).toContain('./pdfs/2611.23990v1-before.png');
    expect(pngOnlyDiff).not.toContain('修正前 PDF');
    expect(pngOnlyDiff).not.toContain('修正後 PDF');
  });

  it('highlights only blocks that changed between before and after', () => {
    const unchanged: PlacedBlock = {
      block: {
        box: { x: 40, y: 80, width: 200, height: 14 },
        room: { x: 40, y: 80, width: 200, height: 14 },
        lines: [],
        text: 'Same paragraph',
        role: 'prose',
        column: 0,
        fontSize: 10,
        align: 'left',
        bold: false,
        italic: false,
        writing: 0,
      } as unknown as LayoutBlock,
      translation: '同じ段落',
      paint: true,
      overflow: false,
      fit: null,
      drawn: { x: 40, y: 80, width: 180, height: 14 },
    };
    const mergedBefore: PlacedBlock = {
      ...unchanged,
      block: {
        ...unchanged.block,
        box: { x: 40, y: 120, width: 500, height: 24 },
        text: '[1] Ref A and Appendix B',
      } as unknown as LayoutBlock,
      drawn: { x: 40, y: 120, width: 500, height: 24 },
    };
    const splitLeftAfter: PlacedBlock = {
      ...unchanged,
      block: {
        ...unchanged.block,
        box: { x: 40, y: 120, width: 240, height: 24 },
        text: '[1] Ref A',
      } as unknown as LayoutBlock,
      drawn: { x: 40, y: 120, width: 240, height: 24 },
    };
    const splitRightAfter: PlacedBlock = {
      ...unchanged,
      block: {
        ...unchanged.block,
        box: { x: 310, y: 120, width: 230, height: 24 },
        text: 'Appendix B',
      } as unknown as LayoutBlock,
      drawn: { x: 310, y: 120, width: 230, height: 24 },
    };

    const { beforeHighlights, afterHighlights } = diffPlacedPageBoxes(
      [unchanged, mergedBefore],
      [unchanged, splitLeftAfter, splitRightAfter],
    );
    expect(beforeHighlights).toHaveLength(1);
    expect(beforeHighlights[0]?.box.width).toBe(500);
    expect(afterHighlights).toHaveLength(2);
    expect(afterHighlights.map((entry) => entry.box.x)).toEqual([40, 310]);
  });
});
