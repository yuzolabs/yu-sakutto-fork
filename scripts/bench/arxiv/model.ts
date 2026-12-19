import type { PageMetrics } from '../../../src/pdf/metrics';

export const FINDING_KINDS = [
  'parse-error',
  'cross-column-cover',
  'uncovered-source',
  'overlap-pairs',
  'prose-overflow',
  'label-overflow',
  'equation-prose-leak',
  'ref-cross-column',
  'caption-misclassified-long',
  'low-prose-coverage',
  'failure-risk-heavy-block',
  'tiny-font-shrink',
] as const;

export type Kind = (typeof FINDING_KINDS)[number];
export type Paper = { id: string; title: string; category: string };
export type Finding = { kind: Kind; role: string; detail: string; snippet?: string };
export type PageResult =
  { page: number; metrics: PageMetrics; findings: Finding[] } | { page: number; error: string };
export type ExportedPageDiff = {
  page: number;
  beforePdf?: string;
  afterPdf?: string;
  beforePng?: string;
  afterPng?: string;
  beforeChanges?: number;
  afterChanges?: number;
};
export type ExportedPdfLinks = {
  after?: string;
  before?: string;
  afterPng?: string;
  beforePng?: string;
  pages?: ExportedPageDiff[];
};
export type PaperResult = Paper & {
  hash: string | null;
  numPages: number | null;
  pages: PageResult[];
  exportedPdf?: ExportedPdfLinks;
  error?: string;
};

export type Revision = {
  version: string;
  branch?: string | null;
  tag: string | null;
  commit: string;
  dirty: boolean;
};

export const RULES = {
  version: 2,
  sourceEdgeTolerancePt: 0.5,
  stub: 'stubExpand-1',
  expansion: 1.15,
  measure: 'pdf-pieces-1',
  target: 'ja',
  maxCaptionLength: 600,
  maxBlockLength: 800,
  maxSlotsExclusive: 10,
  minColumnWidth: 80,
  maxColumnWidthShare: 0.48,
  minColumnBlocks: 6,
  referenceWidthShare: 0.62,
  equationFragmentLength: 15,
  equationFragmentWidth: 90,
  equationYDistance: 14,
  equationXDistance: 220,
  minCoverageBlocks: 3,
  minPaintedShare: 0.9,
  minFontSize: 6,
  areaTolerance: 0.01,
  shareTolerance: 0.0001,
  fontTolerance: 0.01,
} as const;

export type RunRules = Omit<typeof RULES, 'stub'> & { stub: string };

export type TranslatorSummary = {
  mode: 'stub' | 'local-server';
  model?: string;
  serverUrl?: string;
  cachePath?: string;
  hits?: number;
  misses?: number;
  failed?: number;
};

export type Run = {
  schema: 1;
  timestamp: string;
  sakutto: Revision;
  harness: Revision;
  environment: { node: string; pnpm: string; pdfjs: string; os: string; lockfileHash: string };
  selection: {
    corpusHash: string;
    corpusSize: number;
    maxPages: number;
    page: number | null;
    ids: string[];
    categories: string[];
    limit: number | null;
    offline: boolean;
  };
  rules: RunRules;
  translator?: TranslatorSummary;
  build?: {
    mode: 'standard' | 'fake';
    version: string;
    wllamaHash: string | null;
    directory?: string;
  };
  browser?: {
    version: string;
    headless: true;
    viewport: string;
    outcome: string;
    screenshot?: string;
  };
  executionError?: string;
  papers: PaperResult[];
};

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function runFailed(run: Run): boolean {
  return (
    Boolean(run.executionError) ||
    run.papers.some((paper) => paper.error || paper.pages.some((page) => 'error' in page))
  );
}
