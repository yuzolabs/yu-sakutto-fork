import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PdfDocument } from '../../../src/pdf/extract';
import { verticalWriting, type PageLayout } from '../../../src/pdf/layout.ts';
import type { PageMetrics } from '../../../src/pdf/metrics';
import type { PlacedBlock, coverPaintLayout } from '../../../src/pdf/place';
import { protectInlineMath } from '../../../src/pdf/protect.ts';
import { stubExpand } from '../../../src/pdf/stub.ts';
import { measure } from '../../../tests/support/pdf-pieces.ts';
import { errorText, RULES, type Finding, type PageResult } from './model.ts';
import type { AnalyzedPdfPage } from './export-pdf.ts';
import type { ArxivTranslator } from './translate.ts';

type Pdfjs = {
  version: string;
  OPS: Record<string, number>;
  getDocument: (options: object) => { promise: Promise<PdfDocument>; destroy: () => Promise<void> };
};

// The dashboard counts exposed source text. A cover flush with a line has
// zero exposed width, even when the renderer's preferred padding is missing.
export function sourceLineExposed(
  line: { x: number; width: number },
  cover: { x: number; width: number },
): boolean {
  return (
    cover.x - line.x > RULES.sourceEdgeTolerancePt ||
    line.x + line.width - (cover.x + cover.width) > RULES.sourceEdgeTolerancePt
  );
}

function exposedSourceLines(
  placed: PlacedBlock[],
  pageWidth: number,
  coverOf: typeof coverPaintLayout,
): number {
  let count = 0;
  for (const { block, paint, fit, drawn } of placed) {
    if (!paint || !fit || !drawn || verticalWriting(block)) continue;
    const cover = coverOf(block, fit.width, drawn, undefined, pageWidth);
    for (const line of block.lines) {
      if (sourceLineExposed(line.box, cover)) count++;
    }
  }
  return count;
}

export interface AnalyzerOptions {
  translator?: ArxivTranslator;
  collectPlaced?: boolean;
}

export async function createAnalyzer(root: string, options: AnalyzerOptions = {}) {
  const require = createRequire(join(root, 'package.json'));
  const pdfjsPath = require.resolve('pdfjs-dist/legacy/build/pdf.mjs');
  const assets = join(dirname(pdfjsPath), '..', '..');
  const pdfjs = (await import(pathToFileURL(pdfjsPath).href)) as Pdfjs;
  const source = (name: string): string =>
    pathToFileURL(join(root, 'src', 'pdf', `${name}.ts`)).href;
  const [{ extractPage }, { layoutPage }, { placePage, coverPaintLayout }, { pageMetrics }] =
    await Promise.all([
      import(source('extract')) as Promise<typeof import('../../../src/pdf/extract')>,
      import(source('layout')) as Promise<typeof import('../../../src/pdf/layout')>,
      import(source('place')) as Promise<typeof import('../../../src/pdf/place')>,
      import(source('metrics')) as Promise<typeof import('../../../src/pdf/metrics')>,
    ]);
  if (
    [extractPage, layoutPage, placePage, coverPaintLayout, pageMetrics].some(
      (api) => typeof api !== 'function',
    )
  ) {
    throw new Error('The selected Sakutto version does not expose the required PDF APIs');
  }

  return {
    version: pdfjs.version,
    coverPaintLayout,
    async analyze(bytes: Uint8Array, maxPages: number, requestedPage: number | null) {
      const task = pdfjs.getDocument({
        data: new Uint8Array(bytes),
        isEvalSupported: false,
        useSystemFonts: false,
        // PDF.js's Node factories pass these strings straight to fs.readFile.
        standardFontDataUrl: join(assets, 'standard_fonts') + sep,
        cMapUrl: join(assets, 'cmaps') + sep,
        cMapPacked: true,
      });
      try {
        const document = await task.promise;
        const pages: PageResult[] = [];
        const placedPages: AnalyzedPdfPage[] = [];
        for (
          let page = requestedPage ?? 1;
          page <= (requestedPage ?? Math.min(document.numPages, maxPages));
          page++
        ) {
          try {
            const extracted = await extractPage(await document.getPage(page), page - 1, pdfjs.OPS);
            const { width, height, lines, figures } = extracted;
            const layout = layoutPage(lines, figures, { width, height, index: page - 1 });
            const translations = options.translator
              ? await options.translator.translateBlocks(layout.blocks)
              : null;
            const placed = placePage({
              layout,
              translationOf: (block) =>
                translations
                  ? (translations.get(block) ?? '')
                  : stubExpand(block.text, RULES.expansion),
              target: RULES.target,
              measure: (_block, text, size) => measure(text, size),
              pageWidth: width,
              pageHeight: height,
            });
            const metrics = pageMetrics(layout, placed, { x: 0, y: 0, width, height });
            metrics.uncoveredSourceLines = exposedSourceLines(placed, width, coverPaintLayout);
            pages.push({ page, metrics, findings: inspectPage(layout, placed, metrics) });
            if (options.collectPlaced) {
              placedPages.push({
                pageIndex: page - 1,
                pageWidth: width,
                pageHeight: height,
                placed,
              });
            }
          } catch (error) {
            pages.push({ page, error: errorText(error) });
          }
        }
        return {
          pages,
          numPages: document.numPages,
          ...(options.collectPlaced ? { placedPages } : {}),
        };
      } finally {
        await task.destroy();
      }
    },
  };
}

export function inspectPage(
  layout: PageLayout,
  placed: PlacedBlock[],
  metrics: PageMetrics,
): Finding[] {
  const findings: Finding[] = [];
  const { blocks, pageWidth } = layout;
  const equations = layout.skipped.filter((block) => block.role === 'equation');
  const twoColumns =
    blocks.filter(
      ({ box }) =>
        box.width > RULES.minColumnWidth && box.width < pageWidth * RULES.maxColumnWidthShare,
    ).length >= RULES.minColumnBlocks;
  for (const entry of placed) {
    const { role, text, box, lines } = entry.block;
    const snippet = text.slice(0, 100);
    const size = `${Math.round(box.width)}×${Math.round(box.height)} pt`;
    const slots = protectInlineMath(entry.block).slots.length;
    const length = `chars=${text.length}, slots=${slots}, lines=${lines.length}`;
    if (
      twoColumns &&
      role === 'prose' &&
      /^\[\d+\]\s/u.test(text.trim()) &&
      box.width > pageWidth * RULES.referenceWidthShare
    ) {
      findings.push({ kind: 'ref-cross-column', role, detail: size, snippet });
    }
    if (entry.overflow && !entry.paint) {
      const kind = role === 'label' || role === 'cell' ? 'label-overflow' : 'prose-overflow';
      findings.push({ kind, role, detail: `${size}, ${length}`, snippet });
    }
    if (role === 'caption' && text.length > RULES.maxCaptionLength) {
      findings.push({ kind: 'caption-misclassified-long', role, detail: length, snippet });
    }
    if (text.length > RULES.maxBlockLength || slots >= RULES.maxSlotsExclusive) {
      findings.push({ kind: 'failure-risk-heavy-block', role, detail: length, snippet });
    }
    if (
      role === 'prose' &&
      text.trim().length <= RULES.equationFragmentLength &&
      box.width < RULES.equationFragmentWidth &&
      equations.some(
        ({ box: equation }) =>
          Math.abs(equation.y + equation.height / 2 - (box.y + box.height / 2)) <=
            RULES.equationYDistance && Math.abs(equation.x - box.x) < RULES.equationXDistance,
      )
    ) {
      findings.push({
        kind: 'equation-prose-leak',
        role,
        detail: `x=${Math.round(box.x)}, y=${Math.round(box.y)}, ${size}`,
        snippet,
      });
    }
  }
  if (metrics.overlapPairs > 0)
    findings.push({
      kind: 'overlap-pairs',
      role: 'page',
      detail: `pairs=${metrics.overlapPairs}, area=${metrics.overlapArea.toFixed(2)} pt²`,
    });
  if (metrics.crossColumnCovers > 0)
    findings.push({
      kind: 'cross-column-cover',
      role: 'page',
      detail: `covers=${metrics.crossColumnCovers}`,
    });
  if (metrics.uncoveredSourceLines > 0 || metrics.underCoveredProse > 0) {
    findings.push({
      kind: 'uncovered-source',
      role: 'page',
      detail: `lines=${metrics.uncoveredSourceLines}, prose=${metrics.underCoveredProse}`,
    });
  }
  if (
    blocks.length >= RULES.minCoverageBlocks &&
    metrics.prosePaintedOnly < RULES.minPaintedShare
  ) {
    findings.push({
      kind: 'low-prose-coverage',
      role: 'page',
      detail: `painted=${(metrics.prosePaintedOnly * 100).toFixed(1)}%`,
    });
  }
  if (metrics.minFontSize !== null && metrics.minFontSize < RULES.minFontSize) {
    findings.push({
      kind: 'tiny-font-shrink',
      role: 'page',
      detail: `min=${metrics.minFontSize.toFixed(2)} pt`,
    });
  }
  return findings;
}
