import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createAnalyzer } from './arxiv/analyze.ts';
import { atomicWrite, PAPER_ID, pdfCache, sha256 } from './arxiv/cache.ts';
import { compareRuns } from './arxiv/compare.ts';
import { diffPlacedPageBoxes, exportAnalyzedPdf } from './arxiv/export-pdf.ts';
import {
  errorText,
  RULES,
  runFailed,
  type Paper,
  type PaperResult,
  type Run,
} from './arxiv/model.ts';
import { renderDiffGallery, renderReport } from './arxiv/report.ts';
import { serveDashboard } from './arxiv/server.ts';
import { createArxivTranslator, type TranslatorMode } from './arxiv/translate.ts';
import {
  buildExtension,
  checkoutRelease,
  lockfileHash,
  pnpmVersion,
  removeReproduction,
  revisionOf,
} from './arxiv/version.ts';

const root = resolve(import.meta.dirname, '..', '..');
const defaultOut = join(root, 'bench', 'results', 'arxiv');

function integer(value: string | undefined, flag: string): number | null {
  if (value === undefined) return null;
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error(`${flag} requires a positive integer.`);
  return Number(value);
}

function list(value: string | undefined, flag: string): string[] {
  if (value === undefined) return [];
  const parts = value.split(',').map((part) => part.trim());
  if (parts.some((part) => !part)) throw new Error(`${flag} contains an empty value.`);
  return [...new Set(parts)].sort();
}

async function readBaseline(path: string, required: boolean): Promise<Run | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const run = JSON.parse(raw) as Run;
  if (
    !run ||
    !run.schema ||
    !run.rules ||
    !run.environment ||
    !run.selection ||
    !run.sakutto ||
    !run.harness ||
    !Array.isArray(run.papers) ||
    !Number.isFinite(Date.parse(run.timestamp)) ||
    run.papers.some((paper) => !paper || !PAPER_ID.test(paper.id) || !Array.isArray(paper.pages))
  ) {
    throw new Error(`Invalid arXiv baseline: ${path}`);
  }
  return run;
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

async function writeVariantPngs(
  pdfDir: string,
  pdfName: string,
  pages: readonly { pageIndex: number }[],
  pngs: readonly Uint8Array[],
): Promise<{ first?: string; byPageIndex: Map<number, string> }> {
  const byPageIndex = new Map<number, string>();
  let first: string | undefined;
  const single = pngs.length === 1;
  for (let idx = 0; idx < pngs.length; idx++) {
    const pngBytes = pngs[idx];
    const pageInfo = pages[idx];
    if (!pngBytes || !pageInfo) continue;
    const pngName = single
      ? pdfName.replace(/\.pdf$/u, '.png')
      : pdfName.replace(/\.pdf$/u, `-page${pageInfo.pageIndex + 1}.png`);
    await writeFile(join(pdfDir, pngName), pngBytes);
    const rel = `./pdfs/${pngName}`;
    if (!first) first = rel;
    byPageIndex.set(pageInfo.pageIndex, rel);
  }
  return { ...(first ? { first } : {}), byPageIndex };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      offline: { type: 'boolean' },
      'fetch-only': { type: 'boolean' },
      'max-pages': { type: 'string' },
      page: { type: 'string' },
      ids: { type: 'string' },
      categories: { type: 'string' },
      limit: { type: 'string' },
      'cache-dir': { type: 'string' },
      'out-dir': { type: 'string' },
      baseline: { type: 'string' },
      'write-baseline': { type: 'string' },
      'fail-on-regression': { type: 'boolean' },
      'sakutto-version': { type: 'string' },
      'build-extension': { type: 'boolean' },
      'browser-repro': { type: 'boolean' },
      'expect-pdf-sha256': { type: 'string' },
      'cleanup-repro': { type: 'string' },
      serve: { type: 'boolean' },
      translator: { type: 'string' },
      'server-url': { type: 'string' },
      'server-model': { type: 'string' },
      'server-parallel': { type: 'string' },
      'allow-remote': { type: 'boolean' },
      'translation-cache': { type: 'string' },
      'export-pdf': { type: 'boolean' },
      'export-png': { type: 'boolean' },
      'export-changed-only': { type: 'boolean' },
      'before-dir': { type: 'string' },
      'after-dir': { type: 'string' },
    },
  });
  if (values.help) {
    console.log(`Usage: pnpm bench:pdf:arxiv [--offline | --fetch-only]
  [--ids ID[,ID...]] [--categories SUBJECT[,SUBJECT...]] [--limit N]
  [--max-pages N | --page N] [--cache-dir DIR] [--out-dir DIR]
  [--baseline FILE] [--write-baseline FILE] [--fail-on-regression]
  [--translator stub|local-server] [--server-url URL] [--server-model ID]
  [--server-parallel N] [--translation-cache FILE]
  [--export-pdf] [--export-png] [--export-changed-only]
  [--before-dir DIR] [--after-dir DIR]
  [--sakutto-version RELEASE-TAG [--build-extension | --browser-repro]]
  [--expect-pdf-sha256 HASH] [--serve | --cleanup-repro NAME]

Valid arXiv IDs are versioned IDs in bench/pdf/arxiv/corpus.json.`);
    return 0;
  }
  const raw = await readFile(join(root, 'bench', 'pdf', 'arxiv', 'corpus.json'), 'utf8');
  const corpus = JSON.parse(raw) as Paper[];
  const cache = resolve(values['cache-dir'] ?? join(root, 'bench', '.cache', 'arxiv'));
  if (values['cleanup-repro']) {
    if (Object.keys(values).some((value) => !['cleanup-repro', 'cache-dir'].includes(value)))
      throw new Error('--cleanup-repro accepts --cache-dir.');
    await removeReproduction(root, cache, values['cleanup-repro']);
    return 0;
  }
  if (values.serve) {
    if (Object.keys(values).some((value) => !['serve', 'cache-dir', 'out-dir'].includes(value)))
      throw new Error('--serve accepts --cache-dir and --out-dir.');
    await serveDashboard(root, cache, resolve(values['out-dir'] ?? defaultOut), corpus);
    return 0;
  }

  const rawIds = list(values.ids, '--ids');
  const pageById = new Map<string, number>();
  const ids: string[] = [];
  for (const token of rawIds) {
    const colon = token.indexOf(':');
    if (colon >= 0) {
      const idPart = token.slice(0, colon);
      const pagePart = integer(token.slice(colon + 1), '--ids');
      if (!pagePart) throw new Error(`Invalid page in --ids token "${token}".`);
      ids.push(idPart);
      pageById.set(idPart, pagePart);
    } else {
      ids.push(token);
    }
  }
  const categories = list(values.categories, '--categories');
  const maxPages = integer(values['max-pages'], '--max-pages') ?? 12;
  const page = integer(values.page, '--page');
  const limit = integer(values.limit, '--limit');
  const offline = values.offline === true;
  const version = values['sakutto-version'];
  const browser = values['browser-repro'] === true;
  const build = values['build-extension'] === true;
  const expectedHash = values['expect-pdf-sha256'];
  const fetchOnly = values['fetch-only'] === true;
  const translatorMode = (values.translator ?? 'stub') as TranslatorMode;
  if (translatorMode !== 'stub' && translatorMode !== 'local-server') {
    throw new Error('--translator must be "stub" or "local-server".');
  }
  const serverUrl = values['server-url'] ?? 'http://127.0.0.1:8080/v1';
  const serverModel = values['server-model'] ?? 'plamo-3-translate-0.8b';
  const serverParallel = integer(values['server-parallel'], '--server-parallel') ?? 4;
  const allowRemote = values['allow-remote'] === true;
  const translationCachePath =
    values['translation-cache'] ??
    (translatorMode === 'local-server'
      ? join(root, 'bench', '.cache', 'arxiv-translations.jsonl')
      : undefined);
  const exportPng = values['export-png'] === true;
  const exportPdf = values['export-pdf'] === true;
  const exportAny = exportPdf || exportPng;
  const exportChangedOnly = values['export-changed-only'] === true;
  const beforeDir = values['before-dir'] ? resolve(values['before-dir']) : null;
  const afterDir = values['after-dir'] ? resolve(values['after-dir']) : null;
  if (beforeDir && !exportAny) {
    throw new Error('--before-dir requires --export-pdf or --export-png.');
  }
  if (exportChangedOnly && !exportAny) {
    throw new Error('--export-changed-only requires --export-pdf or --export-png.');
  }
  if (afterDir && version) {
    throw new Error('Choose either --after-dir or --sakutto-version, not both.');
  }
  if (ids.some((id) => !corpus.some((paper) => paper.id === id)))
    throw new Error('--ids must be in the fixed corpus.');
  if (categories.some((category) => !corpus.some((paper) => paper.category === category)))
    throw new Error('Unknown subject in --categories.');
  if (page && (ids.length !== 1 || values['max-pages'] || pageById.size > 0))
    throw new Error('--page requires one --ids value without :PAGE and no --max-pages.');
  if ((build || browser) && (!version || (build && browser)))
    throw new Error('Choose one build mode with --sakutto-version.');
  if (build && offline)
    throw new Error(
      'Standard extension builds may fetch dependencies. Use the layout or cached browser reproduction in --offline mode.',
    );
  if (browser && !page) throw new Error('--browser-repro requires --ids and --page.');
  if (expectedHash && (ids.length !== 1 || !/^[a-f0-9]{64}$/u.test(expectedHash)))
    throw new Error('--expect-pdf-sha256 requires one --ids value and a SHA-256 hash.');
  if (
    fetchOnly &&
    [
      offline,
      version,
      page,
      values.baseline,
      values['write-baseline'],
      values['fail-on-regression'],
    ].some(Boolean)
  )
    throw new Error('Choose only corpus and directory options with --fetch-only.');
  const papers = corpus
    .filter(
      (paper) =>
        (!ids.length || ids.includes(paper.id)) &&
        (!categories.length || categories.includes(paper.category)),
    )
    .slice(0, limit ?? corpus.length);
  if (!papers.length) throw new Error('No papers match the selected IDs and subjects.');
  const getPdf = pdfCache(cache);
  if (fetchOnly) {
    let failures = 0;
    for (const [index, paper] of papers.entries()) {
      try {
        await getPdf(paper.id, false);
      } catch (error) {
        failures++;
        console.error(`${paper.id}: ${errorText(error)}`);
      }
      if ((index + 1) % 25 === 0 || index + 1 === papers.length)
        console.log(`${index + 1}/${papers.length} PDFs checked; ${failures} failed`);
    }
    return failures ? 1 : 0;
  }

  const selection = {
    corpusHash: sha256(raw),
    corpusSize: corpus.length,
    maxPages,
    page,
    ids,
    categories,
    limit,
    offline,
  };
  const sample =
    ids.length || categories.length || limit !== null || maxPages !== 12 || page !== null;
  const out = resolve(
    values['out-dir'] ??
      (version
        ? join(defaultOut, 'repro', randomUUID())
        : sample
          ? join(
              defaultOut,
              'samples',
              sha256(json({ ids, categories, limit, maxPages, page })).slice(0, 12),
            )
          : defaultOut),
  );
  const latest = join(out, 'last-success.json');
  const resultPath = join(out, 'result.json');
  const baselinePath = resolve(values.baseline ?? latest);
  const saveBaseline = values['write-baseline'] ? resolve(values['write-baseline']) : null;
  if (
    baselinePath === resultPath ||
    saveBaseline === resultPath ||
    (saveBaseline && saveBaseline === baselinePath && values.baseline)
  ) {
    throw new Error('Use distinct paths for result.json, --baseline and --write-baseline.');
  }
  let baseline: Run | null = null;
  let baselineError: string | null = null;
  try {
    baseline = await readBaseline(baselinePath, Boolean(values.baseline));
    if (!baseline && values['fail-on-regression'])
      throw new Error('--fail-on-regression requires a baseline.');
  } catch (error) {
    baselineError = errorText(error);
  }
  const release = version ? await checkoutRelease(root, cache, version, offline) : null;
  const source = release?.directory ?? afterDir ?? root;
  const translator = await createArxivTranslator(
    translatorMode === 'local-server'
      ? {
          mode: 'local-server',
          serverUrl,
          model: serverModel,
          parallel: serverParallel,
          allowRemote,
          ...(translationCachePath ? { cachePath: resolve(translationCachePath) } : {}),
        }
      : { mode: 'stub' },
  );
  let retainBuild = false;
  try {
    const analyzer = await createAnalyzer(source, { translator, collectPlaced: exportAny });
    const beforeAnalyzer = beforeDir
      ? await createAnalyzer(beforeDir, { translator, collectPlaced: true })
      : null;
    const exportFontBytes = exportAny
      ? new Uint8Array(await readFile(join(root, 'vendor', 'fonts', 'MPLUS1p-Regular.ttf')))
      : null;
    const pdfDir = exportAny ? join(out, 'pdfs') : null;
    const run: Run = {
      schema: 1,
      timestamp: new Date().toISOString(),
      sakutto: await revisionOf(source, release?.tag),
      harness: await revisionOf(root),
      selection,
      rules: { ...RULES, stub: translator.ruleTag },
      translator: translator.summary(),
      environment: {
        node: process.versions.node,
        pnpm: pnpmVersion(source),
        pdfjs: analyzer.version,
        os: `${process.platform}-${process.arch}`,
        lockfileHash: await lockfileHash(source),
      },
      papers: [],
    };
    if (baselineError) run.executionError = baselineError;
    if (build || browser) {
      try {
        run.build = await buildExtension(source, browser, run.sakutto.version);
        retainBuild = build;
      } catch (error) {
        run.executionError = [run.executionError, `Extension build: ${errorText(error)}`]
          .filter(Boolean)
          .join('\n');
      }
    }
    const baselineById = baseline ? new Map(baseline.papers.map((item) => [item.id, item])) : null;
    await mkdir(out, { recursive: true });
    if (pdfDir) await mkdir(pdfDir, { recursive: true });
    const checkpoint = join(out, `${randomUUID()}.partial.ndjson`);
    for (const [index, paper] of papers.entries()) {
      const entry: PaperResult = { ...paper, hash: null, numPages: null, pages: [] };
      try {
        const { bytes, hash } = await getPdf(paper.id, offline);
        entry.hash = hash;
        if (expectedHash && expectedHash !== hash)
          throw new Error('PDF checksum does not match the original report.');
        const paperPage = pageById.get(paper.id) ?? page;
        const analyzed = await analyzer.analyze(bytes, maxPages, paperPage);
        entry.pages = analyzed.pages;
        entry.numPages = analyzed.numPages;
        const changedPageSet =
          exportChangedOnly && baselineById
            ? (() => {
                const prevPaper = baselineById.get(paper.id);
                if (!prevPaper || prevPaper.hash !== hash) return null;
                const miniCompare = compareRuns(
                  { ...baseline!, papers: [prevPaper] },
                  { ...run, papers: [entry] },
                );
                const changed = new Set(miniCompare.changes.map((c) => c.page));
                return changed;
              })()
            : null;
        const shouldExport =
          exportAny &&
          pdfDir &&
          exportFontBytes &&
          analyzed.placedPages?.length &&
          (!exportChangedOnly || changedPageSet === null || changedPageSet.size > 0);
        if (shouldExport && analyzed.placedPages) {
          let afterPages =
            changedPageSet && changedPageSet.size > 0
              ? analyzed.placedPages.filter((p) => changedPageSet.has(p.pageIndex + 1))
              : analyzed.placedPages;
          let beforePages = null;
          if (beforeAnalyzer && afterPages.length > 0) {
            const beforeAnalyzed = await beforeAnalyzer.analyze(bytes, maxPages, paperPage);
            if (beforeAnalyzed.placedPages?.length) {
              const filteredBefore =
                changedPageSet && changedPageSet.size > 0
                  ? beforeAnalyzed.placedPages.filter((p) => changedPageSet.has(p.pageIndex + 1))
                  : beforeAnalyzed.placedPages;
              const beforeByIndex = new Map(filteredBefore.map((item) => [item.pageIndex, item]));
              const afterByIndex = new Map(afterPages.map((item) => [item.pageIndex, item]));
              const nextAfterPages = afterPages.map((item) => ({ ...item }));
              const nextBeforePages = filteredBefore.map((item) => ({ ...item }));
              for (const afterEntry of nextAfterPages) {
                const beforeEntry = nextBeforePages.find(
                  (item) => item.pageIndex === afterEntry.pageIndex,
                );
                if (!beforeEntry) continue;
                const { beforeHighlights, afterHighlights } = diffPlacedPageBoxes(
                  beforeByIndex.get(afterEntry.pageIndex)?.placed ?? [],
                  afterByIndex.get(afterEntry.pageIndex)?.placed ?? [],
                );
                beforeEntry.highlights = beforeHighlights;
                afterEntry.highlights = afterHighlights;
              }
              afterPages = nextAfterPages;
              beforePages = nextBeforePages;
            }
          }

          if (afterPages.length > 0) {
            const suffix = paperPage ? `-p${paperPage}` : '';
            const afterName = `${paper.id}${suffix}-after.pdf`;
            const afterPdf = await exportAnalyzedPdf({
              sourceBytes: bytes,
              pages: afterPages,
              fontBytes: exportFontBytes,
              coverOf: analyzer.coverPaintLayout,
              title: `${paper.id} (after)`,
            });
            entry.exportedPdf = {};
            if (exportPdf) {
              await writeFile(join(pdfDir, afterName), afterPdf);
              entry.exportedPdf.after = `./pdfs/${afterName}`;
            }

            let afterPngByPage = new Map<number, string>();
            if (exportPng) {
              const { renderPdfToPngs } = await import('./arxiv/render-pdf-png.ts');
              const afterPngs = await renderPdfToPngs({ root, pdfBytes: afterPdf });
              const written = await writeVariantPngs(pdfDir, afterName, afterPages, afterPngs);
              if (written.first) entry.exportedPdf.afterPng = written.first;
              afterPngByPage = written.byPageIndex;
            }

            let beforePngByPage = new Map<number, string>();
            if (beforeAnalyzer && beforePages?.length) {
              const beforeName = `${paper.id}${suffix}-before.pdf`;
              const beforePdf = await exportAnalyzedPdf({
                sourceBytes: bytes,
                pages: beforePages,
                fontBytes: exportFontBytes,
                coverOf: beforeAnalyzer.coverPaintLayout,
                title: `${paper.id} (before)`,
              });
              if (exportPdf) {
                await writeFile(join(pdfDir, beforeName), beforePdf);
                entry.exportedPdf.before = `./pdfs/${beforeName}`;
              }

              if (exportPng) {
                const { renderPdfToPngs } = await import('./arxiv/render-pdf-png.ts');
                const beforePngs = await renderPdfToPngs({ root, pdfBytes: beforePdf });
                const written = await writeVariantPngs(pdfDir, beforeName, beforePages, beforePngs);
                beforePngByPage = written.byPageIndex;
                const firstPaired = afterPages.find(
                  (item) =>
                    beforePngByPage.has(item.pageIndex) && afterPngByPage.has(item.pageIndex),
                );
                if (firstPaired) {
                  const beforeFirst = beforePngByPage.get(firstPaired.pageIndex);
                  const afterFirst = afterPngByPage.get(firstPaired.pageIndex);
                  if (beforeFirst && afterFirst) {
                    entry.exportedPdf.beforePng = beforeFirst;
                    entry.exportedPdf.afterPng = afterFirst;
                  }
                }
              }

              const beforePageByIndex = new Map(beforePages.map((item) => [item.pageIndex, item]));
              const diffPages = afterPages
                .map((afterPage) => {
                  const beforePage = beforePageByIndex.get(afterPage.pageIndex);
                  const beforeChanges = beforePage?.highlights?.length ?? 0;
                  const afterChanges = afterPage.highlights?.length ?? 0;
                  const beforePng = beforePngByPage.get(afterPage.pageIndex);
                  const afterPng = afterPngByPage.get(afterPage.pageIndex);
                  return {
                    page: afterPage.pageIndex + 1,
                    ...(exportPdf
                      ? { beforePdf: `./pdfs/${beforeName}`, afterPdf: `./pdfs/${afterName}` }
                      : {}),
                    ...(beforePng ? { beforePng } : {}),
                    ...(afterPng ? { afterPng } : {}),
                    beforeChanges,
                    afterChanges,
                  };
                })
                .filter((item) => item.beforeChanges > 0 || item.afterChanges > 0);
              if (diffPages.length > 0) {
                entry.exportedPdf.pages = diffPages;
              }
            }
          }
        }
        if (browser && run.build && page && !entry.pages.some((item) => 'error' in item)) {
          const { browserRepro } = await import('./arxiv/browser.ts');
          try {
            run.browser = await browserRepro(source, bytes, page, out);
          } catch (error) {
            run.executionError = [run.executionError, `Browser reproduction: ${errorText(error)}`]
              .filter(Boolean)
              .join('\n');
          }
        }
      } catch (error) {
        entry.error = errorText(error);
        console.error(`${paper.id}: ${entry.error}`);
      }
      run.papers.push(entry);
      await appendFile(checkpoint, `${JSON.stringify(entry)}\n`);
      if ((index + 1) % 25 === 0 || index + 1 === papers.length)
        console.log(`${index + 1}/${papers.length} papers inspected`);
    }
    run.translator = translator.summary();
    const comparison = baseline ? compareRuns(baseline, run) : null;
    const incompatible =
      (comparison?.status === 'incompatible' &&
        Boolean(values.baseline || values['fail-on-regression'])) ||
      Boolean(values['fail-on-regression'] && comparison?.common === 0);
    const failed = runFailed(run) || incompatible;
    await atomicWrite(resultPath, json(run));
    await atomicWrite(
      join(out, 'comparison.json'),
      json({ baseline: baseline ? { ...baseline, papers: [] } : null, comparison }),
    );
    await atomicWrite(join(out, 'index.html'), await renderReport(run));
    const hasDiffGallery = run.papers.some((paper) =>
      paper.exportedPdf?.pages?.some((item) => item.beforePng && item.afterPng),
    );
    if (hasDiffGallery) {
      await atomicWrite(join(out, 'diff.html'), renderDiffGallery(run));
      console.log(`Diff gallery: ${join(out, 'diff.html')}`);
    }
    await rm(checkpoint, { force: true });
    console.log(`Dashboard: ${join(out, 'index.html')}`);
    if (run.executionError) console.error(run.executionError);
    if (incompatible) console.error(comparison?.reason ?? 'No shared pages to compare.');
    if (failed) return 1;
    if (values['fail-on-regression'] && comparison?.changes.some((change) => change.worse))
      return 2;
    await atomicWrite(latest, json(run));
    if (saveBaseline && saveBaseline !== latest) await atomicWrite(saveBaseline, json(run));
    return 0;
  } finally {
    await translator.dispose();
    if (!retainBuild && release)
      await release
        .cleanup()
        .catch((error: unknown) => console.warn(`Worktree cleanup: ${errorText(error)}`));
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(errorText(error));
  process.exitCode = 1;
}
