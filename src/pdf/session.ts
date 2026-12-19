import { PriorityQueue } from '@sakutto/core/engine/queue/priority-queue';
import { isAbortError } from '@sakutto/core/engine/errors';
import { chunkForTranslation, sentenceSeparator } from '@sakutto/core/engine/text/sentences';
import { estimateTokens } from '@sakutto/core/engine/text/tokens';
import type {
  EngineKind,
  GlossaryEntry,
  TranslateOptions,
  TranslationChunk,
} from '@sakutto/core/engine/types';
import { MAX_PRIORITY } from '@/engine/offscreen/protocol';
import { glossaryEquals } from '@sakutto/core/shared/glossary';
import { canonicalLanguage, isTargetLanguage } from '@/shared/languages';
import type { Formality } from '@/shared/settings';
import { pageRates, type ThroughputSample } from '@/dom/throughput';
import { translationConcurrencyFor } from '@/dom/priority';
import type { FitResult } from './fit';
import { verticalWriting, type AnyBlockRole, type LayoutBlock, type PageLayout } from './layout';
import {
  drawnBox,
  exceedsPage,
  fitTranslation,
  lineOverflows,
  resolveOverlaps,
  wrapWidth,
  type PlacementObstacle,
} from './place';
import {
  hasTranslatableProse,
  isSameLanguage,
  pdfPageLanguage,
  splitQuotedReferenceTitle,
  splitUnquotedReferenceTitle,
  translationEchoesSource,
  translationRepeatsSource,
  unwrapReferenceTitle,
} from './language';
import { protectInlineMath, restoreInlineMathWithScripts, shouldSkipInlineMath } from './protect';
import { inlineScriptAtoms, RTL_SCRIPT_TARGETS, type InlineScriptRange } from './inline-script';
import { isNoiseBlockText } from './prose-detect';
import type { PageReferencePart } from './reference-page-break';

/** What the reader shows about how fast the document is being translated. */
export interface PdfRates {
  tokensPerSecond: number | null;
  segmentsPerSecond: number | null;
}

/** What the reader knows about one block: where it is, and what it became. */
export interface BlockState {
  block: LayoutBlock;
  pageReference?: PageReferencePart;
  state: 'idle' | 'queued' | 'running' | 'done' | 'failed';
  translation: string;
  scripts?: InlineScriptRange[];
  engine: EngineKind | null;
  /** The layout the renderer draws, once a translation exists. */
  fit: FitResult | null;
  /**
   * False when a fitted translation must not be drawn: it did not fit, it would cover
   * another block, or restoring an inline formula failed. The original stays visible.
   */
  paint: boolean;
  /**
   * True when a translation exists but is not painted in place. The reader shows a marker
   * that opens the full text rather than leaving the source silently untranslated.
   */
  overflow: boolean;
  /** Same-language or mostly-formula blocks the reader deliberately left as the page drew them. */
  intentionallyKept?: boolean;
  /**
   * Automatic retries already spent by this block. Kept on the state (not only on the queued
   * job) so a focus change or a coverage sweep cannot reset the MAX_PDF_ATTEMPTS budget.
   */
  attempts?: number;
}

export function isTranslated(state: BlockState): boolean {
  return state.paint && state.translation.trim().length > 0 && state.fit !== null;
}

/** Painted, marked, or deliberately kept — independent of queue state. */
export function hasDeliverableTranslation(state: BlockState): boolean {
  if (state.intentionallyKept === true) return true;
  if (isTranslated(state)) return true;
  return state.overflow && state.translation.trim().length > 0;
}

/**
 * A block the progress bar may count as finished once its queue state is `done`.
 *
 * A delivered overflow marker counts here so the toolbar can reach the block total while
 * still reporting how many translations did not fit in place (`overflowed`).
 */
export function countsTowardProgress(state: BlockState): boolean {
  if (state.state !== 'done') return false;
  if (state.intentionallyKept === true) return true;
  if (isTranslated(state)) return true;
  return state.overflow && state.translation.trim().length > 0;
}

/** Roles whose source text is typesetting the reader can safely keep as drawn. */
const KEEP_ORIGINAL_ROLES: ReadonlySet<string> = new Set([
  'label',
  'cell',
  'figure-label',
  'furniture',
]);
/** True when an unchanged output may be kept in place instead of retried as an echo. */
function mayKeepOriginal(block: LayoutBlock, source: string): boolean {
  return KEEP_ORIGINAL_ROLES.has(block.role) || !hasTranslatableProse(source);
}

/**
 * True when a block will not change again: translated, deliberately left as drawn, or failed.
 *
 * Same-language and math-heavy blocks finish as `done` with empty text. A harness that only
 * counts non-empty translations waits forever on those.
 */
export function isPdfBlockSettled(entry: { state: string }): boolean {
  return entry.state === 'done' || entry.state === 'failed';
}

const PDF_PRIORITY_KIND = {
  heading: 10,
  prose: 10,
  caption: 30,
  cell: 50,
  label: 50,
  equation: 50,
  'figure-label': 50,
  code: 50,
  furniture: 50,
  identity: 50,
} as const satisfies Record<AnyBlockRole, number>;

/** Roles a PDF request can carry; used to pin every generated priority inside the protocol. */
export const PDF_PRIORITY_ROLES: readonly AnyBlockRole[] = Object.keys(
  PDF_PRIORITY_KIND,
) as AnyBlockRole[];

/**
 * Queue priority for one PDF block. Lower runs first — the same rule as the engine
 * scheduler (`0` is the page on screen, `100` is farthest). Distance to the focused page
 * dominates; kind only orders work on the same page. The value must stay inside
 * `0..MAX_PRIORITY` or the offscreen host silently drops the request.
 */
export function pdfRequestPriority(distance: number, role: AnyBlockRole): number {
  const kind = PDF_PRIORITY_KIND[role] ?? 50;
  const steps = Number.isFinite(distance)
    ? Math.min(9, Math.max(0, Math.abs(Math.trunc(distance))))
    : 0;
  const rank = Math.min(9, Math.floor(kind / 10));
  return Math.min(MAX_PRIORITY, steps * 10 + rank);
}

/**
 * Page index is the primary key so earlier pages always finish before later ones, even in a
 * document with hundreds of pages. The band is deliberately unbounded here: the queue can
 * order a page 40 job below a page 3 job, and only the protocol boundary is clamped to
 * `MAX_PRIORITY`. Saturation inside this function was what made page order meaningless past
 * page 9 and left eligible work sitting behind a far-page head.
 *
 * Distance to the focused page only orders work inside a page. Kind breaks the remaining tie,
 * and the queue's sequence (preserved when `focusPage` re-enqueues) keeps that stable.
 */
export function pdfPageOrderedPriority(page: number, focus: number, role: AnyBlockRole): number {
  const normalizedPage = Number.isFinite(page) ? Math.max(0, Math.trunc(page)) : 0;
  const normalizedFocus = Number.isFinite(focus) ? Math.max(0, Math.trunc(focus)) : 0;
  const local = pdfRequestPriority(normalizedPage - normalizedFocus, role);
  return normalizedPage * (MAX_PRIORITY + 1) + local;
}

/** The value the offscreen host accepts: the internal queue priority clamped to its range. */
export function pdfEnginePriority(priority: number): number {
  if (!Number.isFinite(priority)) return 0;
  return Math.min(MAX_PRIORITY, Math.max(0, priority));
}

export interface PdfEngine {
  translate(
    segments: readonly { id: string; text: string }[],
    options: TranslateOptions,
  ): AsyncIterable<TranslationChunk>;
}

/** What the renderer needs to know about a block's type to measure and draw it. */
export interface BlockTraits {
  family: 'serif' | 'sans-serif' | 'monospace';
  bold: boolean;
  italic: boolean;
  /** Always false for a block the reader draws: an equation is never translated. */
  math?: boolean | undefined;
}

export interface PdfSessionOptions {
  engine: PdfEngine;
  targetLanguage: string;
  form: Formality;
  glossary?: readonly GlossaryEntry[] | undefined;
  /** Called with the pages whose painted blocks changed, at most once per frame. */
  onChange: (pages: readonly number[]) => void;
  /** Measures a string's width at a font size, in points. */
  measure: (text: string, fontSize: number, traits: BlockTraits) => number;
  /**
   * Blocks allowed in flight at once.
   *
   * The engine batches a request's segments into one packed prompt, so a block per request
   * means the model decodes a batch of one. The page translator sends whole groups of blocks
   * and reaches 32 in flight on the GPU; a PDF that sent two was measured at roughly a sixth
   * of that throughput, and a long document could take many minutes and still not finish.
   */
  concurrency?: number;
  /**
   * Following pages that may join the oldest unfinished page in flight. Zero keeps strict
   * page-at-a-time scheduling; the parallel GPU reader opts into a small bounded window.
   */
  pageLookahead?: number;
}

/**
 * Characters in one PDF translation prompt.
 *
 * The layout already cuts a paragraph at a sentence boundary near 600 characters, but an
 * inline formula expands when it becomes a placeholder. Keeping the session's piece a little
 * above the layout's cap means such a block is still sent whole; otherwise the session split
 * it again and a stream that answered the first piece only looked like a failed block.
 */
const PDF_PIECE_CHARS = 1200;

/**
 * Placeholder-bearing notation in one model piece. This is a conservative ceiling: the
 * small model sometimes drops `<iN>` tags in dense proof text, and one dropped tag discards
 * the whole block, so such text is sent in smaller sentence runs instead.
 */
const PDF_PIECE_SLOT_LIMIT = 10;
const PDF_DENSE_PIECE_CHAR_STEPS = [600, 420, 300, 210, 150, 100, 70] as const;
const INLINE_MATH_TAG = /<i\d+>/g;

function inlineMathTagCount(text: string): number {
  return text.match(INLINE_MATH_TAG)?.length ?? 0;
}

/**
 * Masks point placeholders as empty tag pairs before the generic sentence splitter sees them.
 * That splitter treats `<i0>` as an unclosed HTML inline element and merges the whole
 * paragraph; the PDF placeholder is a single atomic token, not a tag pair.
 */
function maskInlineMathTags(text: string): string {
  return text.replace(/<i(\d+)>/g, '<i$1></i$1>');
}

function unmaskInlineMathTags(text: string): string {
  return text.replace(/<i(\d+)><\/i\1>/g, '<i$1>');
}

function chunkMaskedPdfTranslation(masked: string, maxChars: number): string[] {
  return chunkForTranslation(masked, maxChars).map((piece) => unmaskInlineMathTags(piece));
}

/** Splits dense inline-math text finely enough that the model can keep every placeholder. */
export function chunkPdfTranslation(text: string): string[] {
  const masked = maskInlineMathTags(text);
  const pieces = chunkMaskedPdfTranslation(masked, PDF_PIECE_CHARS);
  if (pieces.every((piece) => inlineMathTagCount(piece) < PDF_PIECE_SLOT_LIMIT)) return pieces;
  for (const maxChars of PDF_DENSE_PIECE_CHAR_STEPS) {
    const densePieces = chunkMaskedPdfTranslation(masked, maxChars);
    if (densePieces.every((piece) => inlineMathTagCount(piece) < PDF_PIECE_SLOT_LIMIT)) {
      return densePieces;
    }
  }
  return chunkMaskedPdfTranslation(
    masked,
    PDF_DENSE_PIECE_CHAR_STEPS[PDF_DENSE_PIECE_CHAR_STEPS.length - 1] ?? 70,
  );
}

/**
 * Blocks this session keeps in flight when nobody says otherwise.
 *
 * The engine packs every segment of one request into a single prompt and decodes the batch
 * together, so the number of requests in flight *is* the batch size. Two was chosen when the
 * engine had two sequences; it now runs many more, and a document measured at two requests was
 * about six times slower than the same work sent as the page translator sends it. Eight is
 * still well under the page translator's GPU ceiling of 32, because a PDF block is a whole
 * paragraph and each request has to finish before its box can be drawn.
 */
export const DEFAULT_PDF_CONCURRENCY = 8;

/** Following pages the in-browser GPU reader may use to fill otherwise idle model slots. */
export const PDF_READER_GPU_PAGE_LOOKAHEAD = 2;

/** Streaming layouts are coalesced to about two frames; final chunks still fit synchronously. */
const PDF_STREAM_LAYOUT_MS = 32;

/** Later pages join only when the visible page is down to this many running blocks. */
const PDF_GATE_TAIL_RUNNING = 1;
/** Lookahead jobs in flight at once, so their prompts cannot crowd out the visible tail. */
const PDF_LOOKAHEAD_MAX_RUNNING = 4;

/** How many times a prose block is retried before the page gives up on it. */
const MAX_PDF_ATTEMPTS = 2;

/**
 * Blocks in flight for the engine this reader is talking to.
 *
 * The page translator already answers this question — 32 on the GPU, two on the CPU, sixteen
 * for a local server — and a PDF should not answer it differently. A CPU run keeps two
 * because the runtime has two sequences there and more requests only queue inside it; a GPU
 * run takes the page translator's own ceiling.
 */
export function pdfConcurrencyFor(
  tier: 'g' | 'c8' | 'c4' | 'c1' | null,
  engineSource: 'in-browser' | 'local-server' | undefined,
  parallel?: number,
): number {
  return translationConcurrencyFor(tier, engineSource, parallel);
}

/**
 * The reader's concurrency, or undefined when a cold in-browser engine has not chosen a tier
 * yet. Falling back to the generic null-tier answer there would silently pin a GPU reader at
 * the CPU serial limit for the whole document.
 */
export function pdfReaderConcurrencyFor(
  tier: 'g' | 'c8' | 'c4' | 'c1' | null,
  engineSource: 'in-browser' | 'local-server' | undefined,
  parallel?: number,
): number | undefined {
  if (engineSource === 'local-server') return pdfConcurrencyFor(tier, engineSource, parallel);
  if (tier === null) return undefined;
  return pdfConcurrencyFor(tier, engineSource, parallel);
}

/** Page lookahead is a parallel in-browser GPU scheduling policy, not a server or CPU one. */
export function pdfReaderPageLookaheadFor(
  tier: 'g' | 'c8' | 'c4' | 'c1' | null,
  engineSource: 'in-browser' | 'local-server' | undefined,
): number {
  return engineSource !== 'local-server' && tier === 'g' ? PDF_READER_GPU_PAGE_LOOKAHEAD : 0;
}

/**
 * Translates one document page by page and keeps the result for the renderer.
 *
 * The extension's page session translates DOM blocks and paints into them; a PDF has no DOM
 * to paint into, so this keeps each block's translation and its fitted layout and the reader
 * draws it. What the two share is the engine and the priority rule: the page a reader is
 * looking at is translated first, and a block that finished is never translated again.
 */
export class PdfSession {
  private readonly engine: PdfEngine;
  private readonly measure: PdfSessionOptions['measure'];
  private readonly onChange: PdfSessionOptions['onChange'];
  private readonly concurrency: number;
  private readonly pageLookahead: number;
  private readonly pages = new Map<number, BlockState[]>();
  /** Unsettled blocks on each page, so scheduling does not rescan the document per pump. */
  private readonly openBlocks = new Map<number, number>();
  private readonly queuedBlocks = new Map<number, number>();
  private readonly runningBlocks = new Map<number, number>();
  /** Blocks per page that the reader leaves in the page's own typesetting. */
  private readonly skipped = new Map<number, readonly LayoutBlock[]>();
  /** Page height in points, used as the floor a last paragraph must not grow past. */
  private readonly pageHeights = new Map<number, number>();
  /** Page width in points, used when a paragraph may wrap into unused space on its right. */
  private readonly pageWidths = new Map<number, number>();
  /** Drawn areas that occupy space even when they hold no text: figure images. */
  private readonly obstacles = new Map<number, readonly PlacementObstacle[]>();
  private readonly queue = new PriorityQueue<Job>();
  private running = 0;
  /**
   * Bumped on every `stop()` / `retranslateAll()`. An aborted run's `finally` must not
   * decrement `running` or mark blocks idle after a newer round has already started.
   */
  private generation = 0;
  private controller = new AbortController();
  /** Pages whose painted boxes still need an overlap pass, coalesced to one run per frame. */
  private overlapDirty = new Set<number>();
  /** Pages the reader must repaint after the next notification. */
  private readonly paintDirty = new Set<number>();
  /** Streaming block layouts waiting for the bounded coalesced flush, keyed to their page. */
  private readonly layoutDirty = new Map<BlockState, number>();
  private layoutTimer: ReturnType<typeof setTimeout> | null = null;
  private target: string;
  private form: Formality;
  private glossary: readonly GlossaryEntry[];
  private nextJob = 0;
  /** Page the reader is looking at, which decides the priority of everything else. */
  private focus = 0;
  private notifyQueued = false;
  /**
   * Output counted as it arrives, so the reader can show the same tok/s and seg/s the page
   * translator shows. A reader deciding whether to wait for a 40-page paper is asking how
   * fast it is going, and the page feature already answers that for a web page.
   */
  private readonly throughputSamples: ThroughputSample[] = [];
  private tokensSoFar = 0;
  private segmentsSoFar = 0;
  private rates: PdfRates = { tokensPerSecond: null, segmentsPerSecond: null };
  /** Detected language of each page's prose, used to skip same-language rewriting. */
  private readonly pageLanguages = new Map<number, string | null>();

  constructor(options: PdfSessionOptions) {
    this.engine = options.engine;
    this.measure = options.measure;
    this.onChange = options.onChange;
    this.concurrency = options.concurrency ?? DEFAULT_PDF_CONCURRENCY;
    this.pageLookahead = Math.max(0, Math.trunc(options.pageLookahead ?? 0));
    this.target = options.targetLanguage;
    this.form = options.form;
    this.glossary = options.glossary ?? [];
  }

  private static blocksScheduling(state: BlockState['state']): boolean {
    return state === 'idle' || state === 'queued' || state === 'running';
  }

  private static adjustCount(map: Map<number, number>, page: number, delta: number): void {
    const next = (map.get(page) ?? 0) + delta;
    if (next > 0) map.set(page, next);
    else map.delete(page);
  }

  private static countOf(map: ReadonlyMap<number, number>, page: number): number {
    return map.get(page) ?? 0;
  }

  /** Moves queue state while keeping the per-page scheduling counts exact. */
  private transitionState(state: BlockState, page: number, next: BlockState['state']): void {
    const previous = state.state;
    const before = PdfSession.blocksScheduling(previous);
    state.state = next;
    const after = PdfSession.blocksScheduling(next);
    // A replaced page's old in-flight jobs may still finish. They were removed from the
    // scheduling counts with that layout, so their late transition must not move the new one.
    if (this.pages.get(page)?.includes(state) !== true) return;
    if (before !== after) {
      PdfSession.adjustCount(this.openBlocks, page, after ? 1 : -1);
    }
    if (previous === 'queued') PdfSession.adjustCount(this.queuedBlocks, page, -1);
    if (next === 'queued') PdfSession.adjustCount(this.queuedBlocks, page, 1);
    if (previous === 'running') PdfSession.adjustCount(this.runningBlocks, page, -1);
    if (next === 'running') PdfSession.adjustCount(this.runningBlocks, page, 1);
  }

  private markPaintDirty(page: number): void {
    this.paintDirty.add(page);
  }

  private dropStreamingLayout(state: BlockState): void {
    this.layoutDirty.delete(state);
    if (this.layoutDirty.size === 0 && this.layoutTimer !== null) {
      clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
  }

  private layoutNow(state: BlockState, page: number): void {
    this.dropStreamingLayout(state);
    this.layout(state, page);
  }

  /**
   * Coalesce token-by-token fitting. The first partial paint is at most one small interval
   * behind the stream, while a final chunk still gets its fit before completion logic runs.
   */
  private queueStreamingLayout(state: BlockState, page: number): void {
    this.layoutDirty.set(state, page);
    if (this.layoutTimer !== null) return;
    this.layoutTimer = setTimeout(() => {
      this.layoutTimer = null;
      this.flushStreamingLayouts();
      this.scheduleNotify();
    }, PDF_STREAM_LAYOUT_MS);
  }

  private flushStreamingLayouts(): void {
    if (this.layoutTimer !== null) {
      clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    if (this.layoutDirty.size === 0) return;
    const pending = [...this.layoutDirty.entries()];
    this.layoutDirty.clear();
    for (const [state, page] of pending) this.layout(state, page);
  }

  private clearStreamingLayouts(): void {
    if (this.layoutTimer !== null) {
      clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    this.layoutDirty.clear();
  }

  /** Clears a visible translation and tells the reader exactly which page changed. */
  private clearVisualState(state: BlockState, page: number): void {
    state.translation = '';
    delete state.scripts;
    state.fit = null;
    state.paint = false;
    state.overflow = false;
    this.dropStreamingLayout(state);
    this.markPaintDirty(page);
  }

  /**
   * Registers one page's layout. Called as pages are parsed, which may be before or after the
   * reader has scrolled to them.
   */
  addPage(
    index: number,
    layout: PageLayout,
    pageHeight = 0,
    references?: ReadonlyMap<LayoutBlock, PageReferencePart>,
  ): void {
    if (this.pages.has(index)) return;
    this.skipped.set(index, layout.skipped);
    const height = pageHeight > 0 ? pageHeight : layout.pageHeight;
    if (height > 0) this.pageHeights.set(index, height);
    if ((layout.pageWidth ?? 0) > 0) this.pageWidths.set(index, layout.pageWidth);
    this.obstacles.set(
      index,
      (layout.obstacles ?? []).map((box) => ({ ...box, artwork: true })),
    );
    this.pageLanguages.set(index, pdfPageLanguage(layout.blocks));
    const states: BlockState[] = layout.blocks.map((block) => {
      const pageReference = references?.get(block);
      return {
        block,
        ...(pageReference ? { pageReference } : {}),
        state: 'idle',
        translation: '',
        engine: null,
        fit: null,
        paint: false,
        overflow: false,
        intentionallyKept: false,
      };
    });
    this.pages.set(index, states);
    this.openBlocks.set(index, states.length);
    this.markPaintDirty(index);
    for (const state of states) this.enqueue(state, index);
    this.pump();
  }

  /** Replaces a provisional native/empty page when a delayed OCR retry succeeds. */
  replacePage(
    index: number,
    layout: PageLayout,
    pageHeight = 0,
    references?: ReadonlyMap<LayoutBlock, PageReferencePart>,
  ): void {
    if (!this.pages.has(index)) {
      this.addPage(index, layout, pageHeight, references);
      return;
    }
    this.queue.remove((job) => {
      if (job.page !== index) return false;
      if (job.state.state === 'queued') this.transitionState(job.state, index, 'idle');
      return true;
    });
    this.pages.delete(index);
    this.openBlocks.delete(index);
    this.queuedBlocks.delete(index);
    this.runningBlocks.delete(index);
    for (const [state, page] of [...this.layoutDirty.entries()]) {
      if (page === index) this.layoutDirty.delete(state);
    }
    if (this.layoutDirty.size === 0) this.clearStreamingLayouts();
    this.markPaintDirty(index);
    this.addPage(index, layout, pageHeight, references);
  }

  /**
   * Raises the priority of the page the reader can see.
   *
   * Everything is queued when its page is parsed, so this only re-ranks. Re-ranking matters
   * on a long document: without it the whole paper is translated in page order, and a reader
   * who opens a report at page 30 waits for 29 pages of work before seeing a word.
   */
  focusPage(index: number): void {
    if (this.focus === index) return;
    this.focus = index;
    // Re-queue everything still waiting so the new distance is applied. The queue is a heap
    // with no decrease-key, and the number of waiting blocks is small enough that rebuilding
    // it is cheaper than reasoning about which entries to move.
    const waiting: {
      state: BlockState;
      page: number;
      id: number;
      bypassCache: boolean;
      attempts: number;
      conciseTableLabel: boolean;
    }[] = [];
    this.queue.remove((job) => {
      if (job.state.state !== 'queued') return false;
      this.transitionState(job.state, job.page, 'idle');
      waiting.push({
        state: job.state,
        page: job.page,
        id: job.id,
        bypassCache: job.bypassCache === true,
        attempts: job.attempts,
        conciseTableLabel: job.conciseTableLabel === true,
      });
      return true;
    });
    // The heap has no decrease-key, so every waiting job is re-inserted. Re-inserting in the
    // order the jobs were first created keeps the queue's sequence tie-break stable instead
    // of reshuffling equal-priority blocks every time the reader scrolls.
    waiting.sort((left, right) => left.id - right.id);
    for (const entry of waiting) {
      this.enqueue(
        entry.state,
        entry.page,
        entry.bypassCache,
        entry.attempts,
        entry.conciseTableLabel,
      );
    }
    this.pump();
  }

  /** Blocks belonging to one page, in reading order. */
  pageBlocks(index: number): readonly BlockState[] {
    return this.pages.get(index) ?? [];
  }

  /** Source blocks the layout deliberately left in place, for the bilingual reading flow. */
  skippedBlocks(index: number): readonly LayoutBlock[] {
    return this.skipped.get(index) ?? [];
  }

  progress(): {
    done: number;
    total: number;
    pending: number;
    /** Finished blocks with no painted cover, marker or deliberate keep. */
    invisible: number;
    overflowed: number;
    failed: number;
  } {
    let done = 0;
    let total = 0;
    let pending = 0;
    let invisible = 0;
    let overflowed = 0;
    let failed = 0;
    for (const states of this.pages.values()) {
      for (const state of states) {
        total += 1;
        if (countsTowardProgress(state)) done += 1;
        else if (state.state === 'queued' || state.state === 'running') pending += 1;
        else if (state.state === 'failed') failed += 1;
        else if (state.state === 'idle') pending += 1;
        else if (
          state.state === 'done' &&
          !state.paint &&
          !state.overflow &&
          state.intentionallyKept !== true
        ) {
          // Finished but nothing is on the page. That is not waiting work, so counting it as
          // pending left the toolbar busy forever after an invisible finish.
          invisible += 1;
        }
        if (state.overflow) overflowed += 1;
      }
    }
    return { done, total, pending, invisible, overflowed, failed };
  }

  /** Live rates, computed from the output that has arrived rather than a whole-run average. */
  ratesNow(): PdfRates {
    return this.rates;
  }

  /**
   * Records output as it lands. The sample is taken per completed translation piece, which is
   * the same unit the page session counts, so the two numbers are comparable.
   */
  private noteOutput(translated: string, segments: number): void {
    if (translated.length === 0) return;
    this.tokensSoFar += estimateTokens(translated);
    this.segmentsSoFar += segments;
    const now = globalThis.performance?.now?.() ?? Date.now();
    this.throughputSamples.push({
      atMs: now,
      tokens: this.tokensSoFar,
      segments: this.segmentsSoFar,
    });
    // Keep the window short: the rate is about the last few seconds, not the whole document.
    const cutoff = now - 15_000;
    while (this.throughputSamples.length > 2 && (this.throughputSamples[0]?.atMs ?? 0) < cutoff) {
      this.throughputSamples.shift();
    }
    this.rates = pageRates({
      active: true,
      nowMs: now,
      samples: this.throughputSamples,
    });
  }

  setTargetLanguage(language: string, form: Formality): void {
    if (!isTargetLanguage(language)) return;
    if (language === this.target && form === this.form) return;
    this.target = language;
    this.form = form;
    this.retranslateAll();
  }

  setGlossary(glossary: readonly GlossaryEntry[]): void {
    if (glossaryEquals(this.glossary, glossary)) return;
    this.glossary = glossary;
    this.retranslateAll();
  }

  /** Re-queues blocks that could not be translated, e.g. because the model was loading. */
  retryFailed(): void {
    for (const [page, states] of this.pages) {
      for (const state of states) {
        if (state.state !== 'failed' && state.state !== 'idle') continue;
        this.transitionState(state, page, 'idle');
        this.enqueue(state, page, true);
      }
    }
    this.pump();
  }

  /** Re-queues a block that never got a translation, when the model becomes ready. */
  retryUntranslated(): void {
    for (const [page, states] of this.pages) {
      for (const state of states) {
        if (state.state === 'running') continue;
        if (state.intentionallyKept === true) continue;
        if (state.state === 'done' && hasDeliverableTranslation(state)) continue;
        this.transitionState(state, page, 'idle');
        state.intentionallyKept = false;
        this.enqueue(state, page, true);
      }
    }
    this.pump();
  }

  /**
   * Blocks whose text still matches the source after a supposedly successful run, or that
   * reached `done` without paint, a marker, or a deliberate keep.
   */
  sweepIncompleteBlocks(): number {
    let requeued = 0;
    for (const [page, states] of this.pages) {
      for (const state of states) {
        if (state.state === 'running') continue;
        if (state.pageReference?.part === 'head') continue;
        // Prose is the point of the page: a prose block that is not painted is incomplete
        // even if it was previously marked kept. Never let an echo hide behind that flag.
        const unpaintedProse = state.block.role === 'prose' && !state.paint;
        if (!unpaintedProse && state.intentionallyKept === true) continue;
        const text = state.translation.trim();
        const needs =
          unpaintedProse ||
          state.state === 'failed' ||
          (text.length > 0 &&
            translationEchoesSource(
              state.pageReference?.reference.title ?? state.block.text,
              text,
              this.target,
              state.pageReference?.reference ??
                splitUnquotedReferenceTitle(state.block) ??
                undefined,
            )) ||
          (state.state === 'done' && !hasDeliverableTranslation(state));
        if (!needs) continue;
        // A sweep is not a fresh translation run: it must not hand a permanently failing block
        // a new retry budget. Without this, the reader's three automatic sweeps multiply one
        // failed block's engine calls from three to nine.
        const spent = state.attempts ?? 0;
        if (spent >= MAX_PDF_ATTEMPTS) continue;
        // A failed block has already used the attempt recorded on its state. Spend it here so a
        // failure path that called failBlock without retry() (for example an empty final chunk)
        // cannot be requeued with the same untouched counter on every sweep.
        const attempts = state.state === 'failed' ? spent + 1 : spent;
        // Keep the previous cover until the replacement arrives. Blanking it on every sweep
        // flashed the source through a box the reader was already reading.
        this.transitionState(state, page, 'idle');
        state.intentionallyKept = false;
        this.enqueue(state, page, true, attempts);
        this.markPaintDirty(page);
        requeued += 1;
      }
    }
    if (requeued > 0) this.pump();
    return requeued;
  }

  /** Drops every in-flight request and returns the finished blocks to the queue. */
  stop(): void {
    this.generation += 1;
    this.controller.abort();
    this.controller = new AbortController();
    this.queue.clear();
    this.running = 0;
    this.overlapDirty.clear();
    for (const [page, states] of this.pages) {
      for (const state of states) {
        if (state.state === 'running' || state.state === 'queued') {
          this.transitionState(state, page, 'idle');
        }
      }
    }
    this.clearStreamingLayouts();
    this.scheduleNotify();
  }

  dispose(): void {
    this.controller.abort();
    this.queue.clear();
    this.pages.clear();
    this.openBlocks.clear();
    this.queuedBlocks.clear();
    this.runningBlocks.clear();
    this.clearStreamingLayouts();
  }

  private retranslateAll(): void {
    this.stop();
    for (const [page, states] of this.pages) {
      for (const state of states) {
        // Keep the previous cover until the new text arrives. Blanking it first flashes
        // the source glyphs through a box the reader already trusted.
        state.engine = null;
        this.enqueue(state, page);
      }
    }
    this.pump();
  }

  private enqueue(
    state: BlockState,
    page: number,
    bypassCache = false,
    attempts = 0,
    conciseTableLabel = false,
  ): void {
    if (state.state === 'running' || state.state === 'queued') return;
    this.nextJob += 1;
    this.transitionState(state, page, 'queued');
    state.attempts = attempts;
    this.queue.enqueue(
      { state, id: this.nextJob, page, bypassCache, attempts, conciseTableLabel },
      this.priorityOf(state.block, page),
    );
  }

  /**
   * Lower runs first. Page order is primary, so every block on page 2 beats every block on
   * page 3. Distance to the focused page and the block kind only order work within that page.
   */
  private priorityOf(block: LayoutBlock, page: number): number {
    return pdfPageOrderedPriority(page, this.focus, block.role);
  }

  /** Earliest page that still has work that should block later pages. */
  private gatePage(): number {
    let gate = Number.POSITIVE_INFINITY;
    for (const [page, open] of this.openBlocks) {
      if (open > 0) gate = Math.min(gate, page);
    }
    return gate;
  }

  private pump(): void {
    const signal = this.controller.signal;
    const generation = this.generation;
    const gate = this.gatePage();
    // Serial work keeps strict one-page-at-a-time ordering. A wide parallel GPU session may
    // look ahead only after every block on the gate page has been dispatched and that page is
    // down to its small running tail. Even then only a few later jobs join, so their prompts
    // cannot turn the reader's visible page into the slowest part of the document again.
    const lookahead = this.concurrency > 1 ? this.pageLookahead : 0;
    const lastEligible = gate + lookahead;
    const gateOpen = Number.isFinite(gate) ? PdfSession.countOf(this.openBlocks, gate) : 0;
    const gateQueued = Number.isFinite(gate) ? PdfSession.countOf(this.queuedBlocks, gate) : 0;
    const gateRunning = Number.isFinite(gate) ? PdfSession.countOf(this.runningBlocks, gate) : 0;
    const gateIdle = Math.max(0, gateOpen - gateQueued - gateRunning);
    const gateInTail = gateQueued + gateIdle === 0 && gateRunning <= PDF_GATE_TAIL_RUNNING;
    let lookaheadRunning = 0;
    for (const [page, count] of this.runningBlocks) {
      if (page > gate) lookaheadRunning += count;
    }
    while (this.running < this.concurrency) {
      const next = this.queue.peek();
      if (!next) break;
      const job = next.value;
      if (job.state.state !== 'queued') {
        this.queue.dequeue();
        continue;
      }
      if (job.page > lastEligible) break;
      if (job.page > gate && (!gateInTail || lookaheadRunning >= PDF_LOOKAHEAD_MAX_RUNNING)) {
        break;
      }
      this.queue.dequeue();
      this.transitionState(job.state, job.page, 'running');
      if (job.page > gate) lookaheadRunning += 1;
      this.running += 1;
      void this.run(job, signal, generation).finally(() => {
        if (this.generation !== generation) return;
        this.running = Math.max(0, this.running - 1);
        this.pump();
        this.scheduleNotify();
      });
    }
    this.scheduleNotify();
  }

  private stale(generation: number, signal: AbortSignal): boolean {
    return this.generation !== generation || signal.aborted;
  }

  /** Re-queues an errored block instead of leaving prose in the source language. */
  private retry(job: Job): boolean {
    if (job.attempts >= MAX_PDF_ATTEMPTS) return false;
    this.transitionState(job.state, job.page, 'idle');
    this.enqueue(job.state, job.page, true, job.attempts + 1, job.conciseTableLabel === true);
    return true;
  }

  private failBlock(state: BlockState, page: number): void {
    this.clearVisualState(state, page);
    state.intentionallyKept = false;
    this.transitionState(state, page, 'failed');
    this.syncReferenceHead(state, false);
  }

  /** Leave the source typesetting: same-language text, or a sentence that is mostly formula. */
  private keepOriginal(state: BlockState, page: number): void {
    this.clearVisualState(state, page);
    state.intentionallyKept = true;
    this.transitionState(state, page, 'done');
    this.syncReferenceHead(state, false);
  }

  private paintReferenceHead(state: BlockState, page: number, authors: string): void {
    state.translation = authors;
    state.intentionallyKept = false;
    this.layoutNow(state, page);
    this.markPaintDirty(page);
    if (!state.paint) this.keepOriginal(state, page);
    else this.transitionState(state, page, 'done');
  }

  private syncReferenceHead(state: BlockState, painted: boolean): void {
    const ref = state.pageReference;
    if (ref?.part !== 'tail') return;
    const head = this.pages
      .get(ref.headPage)
      ?.find(
        (entry) =>
          entry.pageReference?.part === 'head' &&
          entry.pageReference.reference.number === ref.reference.number,
      );
    if (head?.state !== 'done') return;
    if (painted && head.intentionallyKept) this.paintReferenceHead(head, ref.headPage, ref.authors);
    else if (!painted && !head.intentionallyKept) {
      this.keepOriginal(head, ref.headPage);
      this.overlapDirty.add(ref.headPage);
    }
  }

  private async run(job: Job, signal: AbortSignal, generation: number): Promise<void> {
    const { state } = job;
    const pageReference = state.pageReference;
    if (pageReference?.part === 'head') {
      // Keep the original title fragment until the complete translation can be drawn
      // on the following page. The author list does not need an engine request.
      const tail = this.pages
        .get(job.page + 1)
        ?.find(
          (entry) =>
            entry.pageReference?.part === 'tail' && entry.pageReference.headPage === job.page,
        );
      if (tail?.state === 'done' && isTranslated(tail)) {
        this.paintReferenceHead(state, job.page, pageReference.authors);
      } else {
        this.keepOriginal(state, job.page);
      }
      return;
    }
    // OCR debris and wrapped one-glyph tails must not consume a translation request or paint a
    // hallucinated cover. The source glyphs stay visible, as with other kept-as-is blocks.
    // Whitespace-only blocks keep the existing failure path (they are not OCR debris).
    if (
      state.block.text.trim().length > 0 &&
      isNoiseBlockText(state.block.text, state.block.role)
    ) {
      this.keepOriginal(state, job.page);
      return;
    }
    const pageLanguage = this.pageLanguages.get(job.page) ?? null;
    const quoted = splitQuotedReferenceTitle(state.block.text);
    const unquoted = quoted ? null : splitUnquotedReferenceTitle(state.block);
    const sourceReference = pageReference?.reference ?? quoted ?? unquoted;
    if (isSameLanguage(sourceReference?.title ?? state.block.text, this.target, pageLanguage)) {
      this.keepOriginal(state, job.page);
      return;
    }
    // Inline mathematics is replaced with the same numbered placeholders the page translator
    // uses, so a variable comes back exactly. A translation that drops a placeholder is
    // refused below and the source stays on the page.
    const protectedText = protectInlineMath(state.block);
    if (shouldSkipInlineMath(protectedText, state.block.text)) {
      this.keepOriginal(state, job.page);
      return;
    }
    // A block longer than a paragraph is chunked here rather than in the engine, so a long
    // paragraph shows its first sentences while the rest is still decoding.
    const reference =
      pageReference?.reference ??
      (quoted
        ? splitQuotedReferenceTitle(protectedText.text, quoted.number)
        : protectedText.text === state.block.text
          ? unquoted
          : null);
    const pieces = chunkPdfTranslation(reference?.title ?? protectedText.text);
    if (pieces.length === 0) {
      this.failBlock(state, job.page);
      return;
    }
    const id = `b${String(job.id)}`;
    const segments = pieces.map((text, index) => ({
      id: pieces.length === 1 ? id : `${id}#${String(index)}`,
      text,
      noBatch: pieces.length > 1,
    }));
    const parts: string[] = Array.from({ length: pieces.length }, () => '');
    const finals = Array.from({ length: pieces.length }, () => false);
    const errors = Array.from({ length: pieces.length }, () => false);
    // Only a completed final chunk can prove that the model dropped a placeholder. A delta
    // that arrives before all placeholders have streamed in cannot restore yet; treating that
    // as a failure would re-ask every notation block and could discard a good final.
    let restoreFailed = false;

    try {
      for await (const chunk of this.engine.translate(segments, {
        tgt: this.target,
        form: this.form,
        ...(job.conciseTableLabel === true
          ? {
              context:
                'A narrow table cell. Prefer concise established technical terms and compact noun phrases while preserving the technical meaning.',
            }
          : {}),
        priority: pdfEnginePriority(this.priorityOf(state.block, job.page)),
        signal,
        eager: job.page === this.focus,
        preempt: job.page === this.focus,
        ...(job.bypassCache ? { bypassCache: true } : {}),
        ...(this.glossary.length > 0 ? { glossary: this.glossary } : {}),
      })) {
        if (this.stale(generation, signal)) return;
        if (chunk.engine) state.engine = chunk.engine;
        const index = pieceIndex(chunk.id);
        if (index < 0 || index >= pieces.length) continue;
        const isFinal = chunk.final !== undefined;
        if (chunk.textDelta !== undefined) {
          const before = chunk.restart === true ? '' : (parts[index] ?? '');
          parts[index] = before + chunk.textDelta;
        } else if (chunk.final !== undefined) {
          finals[index] = true;
          if (chunk.error === true) {
            // `final` on an error chunk is the source text. It must not be shown as a
            // translation or cached; the original stays on the page.
            errors[index] = true;
            parts[index] = '';
            continue;
          }
          parts[index] = chunk.final;
        } else {
          continue;
        }
        const joined = joinParts(parts, this.target);
        const translatedText = reference ? unwrapReferenceTitle(joined, reference.title) : joined;
        const withMetadata =
          reference && translatedText.length > 0
            ? reference.before + translatedText + reference.after
            : translatedText;
        const restored = restoreInlineMathWithScripts(withMetadata, protectedText.slots);
        if (restored === null) {
          // A partial delta may simply be missing the tag that arrives in a later chunk. Never
          // paint a translation with a hole in it, but only a failed final is a real failure.
          if (isFinal) restoreFailed = true;
          this.clearVisualState(state, job.page);
          continue;
        }
        // The model kept every placeholder in the finished text: any earlier partial miss
        // was a streaming artefact, not a reason to retranslate this block.
        if (isFinal) restoreFailed = false;
        state.translation = restored.text;
        if (
          restored.scripts.length &&
          !verticalWriting(state.block) &&
          !RTL_SCRIPT_TARGETS.has(this.target)
        ) {
          state.scripts = restored.scripts;
        } else {
          delete state.scripts;
        }
        // A split reference keeps its original title until the complete translation is valid.
        if (!pageReference) {
          if (isFinal) this.layoutNow(state, job.page);
          else this.queueStreamingLayout(state, job.page);
          this.markPaintDirty(job.page);
        }
        this.noteOutput(chunk.final ?? chunk.textDelta ?? '', 1);
      }
    } catch (error) {
      if (this.stale(generation, signal)) return;
      // Engine preemption aborts this request without the session signal. The page translator
      // re-queues that work; treating it as failed leaves English on the page the reader is
      // looking at while later pages keep finishing.
      if (isAbortError(error) && !signal.aborted) {
        this.transitionState(state, job.page, 'idle');
        this.enqueue(state, job.page);
        return;
      }
      if (this.retry(job)) return;
      this.failBlock(state, job.page);
      return;
    }

    if (this.stale(generation, signal)) return;
    const allFinal = pieces.length === 0 || finals.every(Boolean);
    // Re-ask only for a placeholder missing from the finished text, and only after every piece
    // has finalised. A single spurious retry that errors would otherwise clear a good cover.
    if (allFinal && restoreFailed && this.retry(job)) return;
    const anyError = errors.some(Boolean);
    if (!allFinal || anyError) {
      if (this.retry(job)) return;
      this.failBlock(state, job.page);
      return;
    }
    const sourceText = pageReference?.reference.title ?? state.block.text;
    const echoReference =
      pageReference?.reference ?? (reference && unquoted ? unquoted : undefined);
    if (translationEchoesSource(sourceText, state.translation, this.target, echoReference)) {
      // An echo of prose, a caption or a heading is a failed translation, not a deliberate
      // keep. Short prose was slipping through the word-count gate above and was counted as
      // finished with no cover on the page.
      if (mayKeepOriginal(state.block, sourceText)) this.keepOriginal(state, job.page);
      else if (this.retry(job)) return;
      else this.failBlock(state, job.page);
      return;
    }
    if (translationRepeatsSource(sourceText, state.translation, echoReference)) {
      // Short labels, numeric rows, headers and notation come back as themselves. Keeping the
      // source is honest and avoids failed retries on strings that have nothing to translate.
      if (mayKeepOriginal(state.block, sourceText)) this.keepOriginal(state, job.page);
      else this.failBlock(state, job.page);
      return;
    }
    if (state.translation.trim().length === 0) {
      // A normal final chunk with no text is still a failure. Count it against the same retry
      // budget as an error chunk so repeated coverage sweeps cannot buy unlimited engine calls.
      if (this.retry(job)) return;
      this.failBlock(state, job.page);
      return;
    }
    this.layoutNow(state, job.page);
    this.markPaintDirty(job.page);
    if (
      state.block.tableCell === true &&
      job.conciseTableLabel !== true &&
      job.attempts < MAX_PDF_ATTEMPTS &&
      state.translation.trim().length > 0 &&
      !state.paint
    ) {
      this.transitionState(state, job.page, 'idle');
      this.enqueue(state, job.page, true, job.attempts + 1, true);
    } else if (hasDeliverableTranslation(state)) {
      this.transitionState(state, job.page, 'done');
    } else {
      this.failBlock(state, job.page);
    }
  }

  /** Recomputes the layout the renderer draws for a block. */
  private layout(state: BlockState, page: number): void {
    if (state.translation.trim().length === 0) {
      state.fit = null;
      state.paint = false;
      state.overflow = false;
      this.markPaintDirty(page);
      return;
    }
    const block = state.block;
    const obstacles = this.neighbourBoxes(state, page);
    const pageWidth = this.pageWidths.get(page) ?? 0;
    const measureAt = (text: string, size: number) => this.measure(text, size, traitsOf(block));
    const pageHeight = this.pageHeights.get(page) ?? 0;
    const atoms = state.scripts ? inlineScriptAtoms(state.translation, state.scripts) : null;
    let fit = fitTranslation(
      block,
      atoms?.text ?? state.translation,
      targetScript(this.target),
      atoms ? (text, size) => measureAt(atoms.expand(text), size) : measureAt,
      obstacles,
      pageWidth,
      pageHeight,
    );
    if (atoms) {
      const lines = fit.lines.map(atoms.expand);
      fit = fit.fits
        ? { ...fit, lines }
        : { ...fit, lines, visibleLines: fit.visibleLines.map(atoms.expand) };
    }
    state.fit = fit;
    const tooWide = lineOverflows(fit, fit.width, (text) => measureAt(text, fit.fontSize));
    const drawn = fit.fits && !tooWide ? drawnBox(block, fit, fit.width, pageWidth) : null;
    state.paint = drawn !== null && !exceedsPage(drawn, pageWidth, pageHeight);
    state.overflow = !state.paint;
    this.markPaintDirty(page);
    this.overlapDirty.add(page);
  }

  private neighbourBoxes(state: BlockState, page: number): PlacementObstacle[] {
    const below: PlacementObstacle[] = [];
    for (const other of this.pages.get(page) ?? []) {
      if (other === state) continue;
      below.push(other.block.box);
    }
    for (const kept of this.skipped.get(page) ?? []) below.push({ ...kept.box, fixed: true });
    for (const obstacle of this.obstacles.get(page) ?? []) below.push(obstacle);
    return below;
  }

  /**
   * After a block is fitted, drop any painted box that now covers another on the same page.
   * The original typesetting of the dropped block stays visible; that is better than two
   * translations printed over each other.
   *
   * Called once per notify rather than on every streamed delta: a page of N blocks is
   * quadratic in N, and a token-by-token pass would redo that work dozens of times per
   * paragraph.
   */
  private resolvePageOverlaps(page: number): void {
    const states = this.pages.get(page);
    if (!states) return;
    const pageWidth = this.pageWidths.get(page) ?? 0;
    const pageHeight = this.pageHeights.get(page) ?? 0;
    const placed = states.map((entry) => {
      const obstacles = this.neighbourBoxes(entry, page);
      const candidate =
        entry.paint && entry.fit?.fits === true && entry.fit
          ? drawnBox(
              entry.block,
              entry.fit,
              wrapWidth(entry.block, obstacles, pageWidth),
              pageWidth,
            )
          : null;
      const onPage = candidate !== null && !exceedsPage(candidate, pageWidth, pageHeight);
      return {
        block: entry.block,
        translation: entry.translation,
        fit: entry.fit,
        paint: onPage,
        overflow: entry.overflow || (entry.translation.trim().length > 0 && !onPage),
        drawn: onPage ? candidate : null,
      };
    });
    const resolved = resolveOverlaps(placed);
    for (const [index, entry] of resolved.entries()) {
      const state = states[index];
      if (!state) continue;
      const painted = state.paint;
      const overflowed = state.overflow;
      state.paint = entry.paint;
      state.overflow = entry.overflow;
      if (state.paint !== painted || state.overflow !== overflowed) this.markPaintDirty(page);
      if (state.state === 'done' && state.pageReference?.part === 'tail') {
        this.syncReferenceHead(state, isTranslated(state));
      }
    }
  }

  private scheduleNotify(): void {
    if (this.notifyQueued) return;
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      this.flushStreamingLayouts();
      if (this.overlapDirty.size > 0) {
        const overlapping = [...this.overlapDirty];
        this.overlapDirty.clear();
        for (const page of overlapping) this.resolvePageOverlaps(page);
      }
      const pages = [...this.paintDirty].sort((left, right) => left - right);
      this.paintDirty.clear();
      this.onChange(pages);
      if (this.overlapDirty.size > 0) this.scheduleNotify();
    });
  }
}

interface Job {
  state: BlockState;
  id: number;
  page: number;
  /** A retry of a failed block must not be answered by the translation it already failed on. */
  bypassCache: boolean;
  /** Number of automatic retries after an engine error or a lost placeholder. */
  attempts: number;
  /** Retry a table label with a concise-label context after its normal translation cannot fit. */
  conciseTableLabel?: boolean | undefined;
}

function pieceIndex(id: string): number {
  const marker = id.lastIndexOf('#');
  if (marker === -1) return 0;
  const value = Number(id.slice(marker + 1));
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function joinParts(parts: readonly string[], target: string): string {
  // The same rule the page translator uses: Easy Japanese is Japanese too, so it takes no
  // ASCII space between pieces.
  const separator = sentenceSeparator(target);
  return parts
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(separator);
}

/**
 * Which leading to use. Japanese set from English wants a little more line height than the
 * Latin original had, because its glyphs fill the em box.
 */
export function targetScript(target: string): 'ja' | 'en' | 'other' {
  const canonical = canonicalLanguage(target);
  if (canonical === null) return 'other';
  if (canonical === 'ja') return 'ja';
  if (canonical === 'en') return 'en';
  return 'other';
}

export function traitsOf(block: LayoutBlock): BlockTraits {
  const piece = block.lines[0]?.pieces[0];
  const family = piece?.family;
  return {
    family: family === 'sans-serif' || family === 'monospace' ? family : 'serif',
    bold: block.bold,
    italic: block.italic,
  };
}
