import type { AssetStatus } from '@sakutto/models/asset';
import { DEFAULT_OCR_TIER, type OcrTier } from '@sakutto/models/ocr-catalog';
import { ocrReadyForRecognition, ocrReadyToRetry } from '@/background/ocr-readiness';
import type { Formality } from '@/shared/settings';
import { isAbortError } from '@sakutto/core/engine/errors';
import { MAX_OCR_DIMENSION, MAX_OCR_PIXELS } from '@/engine/offscreen/protocol';
import {
  createPdfPageOcr,
  OcrUserMessageError,
  ocrResultToHybridPage,
  shouldRunPdfOcr,
  type PdfPageOcr,
  type PdfOcrRecognize,
} from './ocr';
import {
  bilingualReadingRanks,
  compareReadingOrder,
  verticalWriting,
  type LayoutBlock,
  type PageLayout,
} from './layout';
import { layoutPage } from './layout';
import { withoutPageBackground, type TableDecoration } from './figures';
import {
  COVER_PAD_TOP_EM,
  HINTING_PAD_PX,
  coverPaintLayout,
  drawnBox,
  sourceEdgePatches,
} from './place';
import {
  COVER_INK_MIN_SCALE,
  coverInkOverflowPx,
  coverStyle,
  PDF_PAPER_COLOR,
  READER_STYLE,
  TextMeasurer,
} from './render';
import { extractPage, renderPage, type ExtractedPage, type PdfDocument } from './extract';
import { pngBytesFromDataUrl, type ExportPage, type ExportTextLine } from './export';
import { paintedSourceEdges, rasterizeStage } from './raster-export';
import { paintedScriptLines, scriptLineNodes, wrapScriptRuns } from './inline-script';
import { paintTableBackground } from './table-background';
import type { TextLine } from './lines';
import { PdfSession, traitsOf, type BlockState, type PdfEngine } from './session';
import {
  joinPageReference,
  referenceHead,
  referenceTail,
  type PageReferencePart,
} from './reference-page-break';

/**
 * OCR failed only because the models are not installed yet.
 *
 * The reader keeps these pages apart from ordinary transient failures: a fresh download must
 * re-queue them even after their backoff budget is spent, while a timeout still uses that budget.
 */
export class PdfOcrModelMissingError extends OcrUserMessageError {}

/**
 * Page geometry, known before a page's text is parsed: a page's size comes from the document's
 * own page tree, and the reader needs it to reserve space and to place the placeholder before
 * the text arrives.
 */
export interface PageGeometry {
  index: number;
  width: number;
  height: number;
}

export interface ReaderLabels {
  translate: string;
  restore: string;
  translating: string;
  translated: string;
  progress: (done: number, total: number) => string;
  emptyPage: string;
  /** Shown on a page whose canvas could not be drawn. */
  renderFailed: string;
  noText: string;
  scanning: (page: number, of: number) => string;
  failed: string;
  /** Shown in the panel while a selection's translation is being produced. */
  selectionTranslating: string;
  /** Shown when a selection could not be translated. */
  selectionFailed: string;
  /** Accessible name for the marker that opens a translation that did not fit in place. */
  overflowOpen: string;
  /** Caption on the original pane in side-by-side compare. */
  compareOriginal: string;
  /** Caption on the translated pane in side-by-side compare. */
  compareTranslated: string;
  /** Toolbar label for the reflowed two-language reading mode. */
  pdfBilingual: string;
  /** OCR status on a page whose text layer is absent or negligible. */
  ocrReading: (page: number, of: number) => string;
  ocrFailed: string;
  /** Optional inline prompt on a scanned page whose OCR bundle is missing. */
  ocrDownload?: string | undefined;
  ocrDownloadFailed?: string | undefined;
  ocrDownloadProgress?: ((status: AssetStatus<OcrTier>) => string) | undefined;
}

export interface ReaderOptions {
  /** The tab can become hidden while PDF.js is opening the document. */
  initiallyVisible?: boolean;
  document: PdfDocument;
  engine: PdfEngine;
  labels: ReaderLabels;
  /** Sticky header covering the top of the pages, if present. */
  toolbar?: HTMLElement | null;
  targetLanguage: string;
  form: Formality;
  /**
   * pdf.js's operator codes, so a page's drawing areas can be read. Empty when the module
   * does not expose them; the reader then translates the page as it did before that rule.
   */
  ops?: Record<string, number> | undefined;
  /**
   * Blocks kept in flight. The page passes the engine's own number once it has asked the
   * engine which backend it is on, because a GPU run can hold many more at once than a CPU
   * one and that is the difference between a long document finishing and not.
   */
  concurrency?: number | undefined;
  /** Following pages a wide parallel GPU session may use to fill idle model slots. */
  pageLookahead?: number | undefined;
  glossary?: readonly { source: string; target: string }[] | undefined;
  /**
   * Pages to work on, or every page when absent.
   *
   * A long document is 40 pages and a reader checks the first few; without a limit the reader
   * keeps drawing, parsing and translating the whole file, and the main thread never gets a
   * quiet moment to answer anything else. The limit is also what the bench uses to measure a
   * representative slice of a long file.
   */
  pageLimit?: number | undefined;
  /** Reports progress to the page's toolbar. */
  onProgress: (state: ReaderProgress) => void;
  /** Optional scanned-page fallback. Construction does not load or download OCR models. */
  ocr?:
    | {
        recognize: PdfOcrRecognize;
        tier?: OcrTier;
        /** Local status check for a missing bundle only. Never on the first recognition path. */
        inspect?: (tier: OcrTier) => Promise<AssetStatus<OcrTier> | null>;
      }
    | undefined;
  /** Starts the inline download on click. The reader never downloads on its own. */
  onOcrDownload?: ((tier: OcrTier) => Promise<boolean> | boolean) | undefined;
}

/** A painted cover whose last glyph may have clipped, and the size it was fitted at. */
type CoverInkCheck = { node: HTMLElement; fontSize: number; key: string };

export interface ReaderProgress {
  done: number;
  total: number;
  pending: number;
  /** Finished blocks with no painted cover, marker or deliberate keep. */
  invisible: number;
  /** Pages whose text has been parsed, out of the document's total. */
  parsed: number;
  pages: number;
  /** The last page whose text arrived without a text layer. */
  emptyPages: number;
  /** Live translation speed, the same numbers the page translator reports. */
  tokensPerSecond: number | null;
  segmentsPerSecond: number | null;
  /** Blocks the reader left in the page's own typesetting, for the toolbar's note. */
  keptAsIs: number;
  /** Translations that did not fit in place and are offered on a marker instead. */
  overflowed: number;
  /** Blocks whose translation stream failed, counted apart from ones that did not fit. */
  failed: number;
  /** Last completed page OCR+layout time in milliseconds, when OCR ran. */
  ocrMs?: number | null;
  /** Time from starting a page to its first painted translation, in milliseconds. */
  firstVisibleMs?: number | null;
}

/**
 * Page whose box covers the most of the actual viewport, or `null` when none does.
 *
 * Used for translation focus. Nearby pages in a parse/draw margin are ignored on purpose.
 */
export function focusedPdfPage(
  pages: readonly { index: number; top: number; bottom: number }[],
  viewHeight: number,
  viewTop = 0,
): number | null {
  if (viewHeight <= viewTop) return null;
  let best: number | null = null;
  let bestVisible = 0;
  let bestTop = Infinity;
  for (const page of pages) {
    const visible = Math.min(page.bottom, viewHeight) - Math.max(page.top, viewTop);
    if (visible <= 0) continue;
    const top = Math.abs(page.top - viewTop);
    if (visible > bestVisible + 1 || (Math.abs(visible - bestVisible) <= 1 && top < bestTop)) {
      bestVisible = visible;
      bestTop = top;
      best = page.index;
    }
  }
  return best;
}

/**
 * Renders a PDF as page images with translated text laid over them.
 *
 * The page image is the page's own appearance, drawn once by pdf.js, and the translation is
 * absolutely positioned boxes on top. Nothing reflows: the layout a reader remembers from the
 * original is still there underneath, which is the whole point of reading a paper this way.
 *
 * Pages are drawn and parsed lazily. A 40-page report is 40 canvases and 40 text extractions,
 * and a reader who opens it at page 30 should not wait for 29 pages of work. The page nearest
 * the viewport is drawn, parsed and translated first; everything else follows when it comes
 * near.
 */
export class PdfReader {
  private readonly root: HTMLElement;
  private readonly document: PdfDocument;
  private readonly labels: ReaderLabels;
  private readonly onProgress: (state: ReaderProgress) => void;
  private readonly measurer = new TextMeasurer();
  private readonly inkCorrections = new WeakMap<HTMLElement, { key: string; fontSize: number }>();
  private readonly session: PdfSession;
  /** The engine, kept so a selection can be translated on its own. */
  private readonly engine: PdfEngine;
  private glossary: readonly { source: string; target: string }[];
  private selectionController: AbortController | null = null;
  private selectionPopover: HTMLElement | null = null;
  private overflowNote: { element: PageElement; state: BlockState } | null = null;
  private readonly onDocumentClick = (event: MouseEvent) => this.closeOverflowNote(event);
  private readonly pageElements = new Map<number, PageElement>();
  private readonly toolbar: HTMLElement | null;
  private readonly nearPages = new Set<number>();
  private readonly residentPages = new Set<number>();
  private focusFrame: number | null = null;
  private readonly scheduleFocus = () => {
    if (this.focusFrame !== null || this.destroyed) return;
    this.focusFrame = window.requestAnimationFrame(() => {
      this.focusFrame = null;
      if (!this.destroyed) this.updateFocus();
    });
  };
  private readonly observer: IntersectionObserver;
  private readonly resizeObserver: ResizeObserver | null;
  private readonly geometries: PageGeometry[];
  private readonly geometryByIndex: ReadonlyMap<number, PageGeometry>;
  private pageLimit: number | null;
  private readonly ops: Record<string, number> | null;
  private readonly ocr: NonNullable<ReaderOptions['ocr']> | null;
  /** Only an actual recognition failure can close the gate. File reads also emit 'verifying'. */
  private missingBundle: {
    error: PdfOcrModelMissingError;
    progress?: AssetStatus<OcrTier>;
  } | null = null;
  private bundleChecks = 0;
  private bundleCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private ocrProgressRevision = 0;
  private pageOcr: PdfPageOcr | null = null;
  /** OCR recognition is language-independent: keep one instance per page across scroll-back. */
  private readonly pageOcrCache = new Map<number, PdfPageOcr>();
  /** Page parse start, used for time-to-first-visible-translation telemetry. */
  private readonly pageStartTimes = new Map<number, number>();
  private readonly firstVisibleTimes = new Map<number, number>();
  private readonly ocrDurations = new Map<number, number>();
  private readonly parsed = new Set<number>();
  private readonly retryableOcr = new Set<number>();
  /** Pages whose OCR pass failed because the bundle was missing, not because of a transient error. */
  private readonly modelMissingOcr = new Set<number>();
  private ocrDownloadBusy = false;
  private readonly onOcrDownload: ReaderOptions['onOcrDownload'];
  private readonly ocrRetryNotBefore = new Map<number, number>();
  private readonly ocrRetryAttempts = new Map<number, number>();
  private static readonly MAX_OCR_PAGE_ATTEMPTS = 6;
  private ocrRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private parsing: Promise<void> | null = null;
  /** The page the single-flight parse owns, so idle prefetch never duplicates its get/extract. */
  private parsingIndex: number | null = null;
  /** One idle-time page/extract prefetch, consumed by the next parse; never runs OCR early. */
  private prefetch: {
    index: number;
    task: Promise<{ page: Awaited<ReturnType<PdfDocument['getPage']>>; extracted: ExtractedPage }>;
  } | null = null;
  private visible: boolean;
  private scale = 1;
  private focus = 0;
  private compare = false;
  private bilingual = false;
  private readonly emptyPages = new Set<number>();
  /** Blocks left in the page's own typesetting: equations and the text inside figures. */
  private readonly skippedBlocks = new Map<number, number>();
  private coverageSweepPass = 0;
  private target: string;
  private form: Formality;
  private style: HTMLStyleElement | null = null;
  private destroyed = false;

  constructor(root: HTMLElement, geometries: readonly PageGeometry[], options: ReaderOptions) {
    this.visible = options.initiallyVisible ?? true;
    this.root = root;
    this.root.dataset.compare = 'false';
    this.root.dataset.bilingual = 'false';
    this.document = options.document;
    this.labels = { ...options.labels };
    this.toolbar = options.toolbar ?? null;
    this.onProgress = options.onProgress;
    this.geometries = [...geometries];
    this.geometryByIndex = new Map(geometries.map((geometry) => [geometry.index, geometry]));
    this.pageLimit =
      options.pageLimit !== undefined && options.pageLimit > 0 ? options.pageLimit : null;
    this.ops = options.ops ?? null;
    this.ocr = options.ocr ?? null;
    this.onOcrDownload = options.onOcrDownload;
    this.target = options.targetLanguage;
    this.form = options.form;
    this.engine = options.engine;
    this.glossary = options.glossary ?? [];

    this.session = new PdfSession({
      engine: options.engine,
      targetLanguage: options.targetLanguage,
      form: options.form,
      ...(options.glossary ? { glossary: options.glossary } : {}),
      onChange: (pages) => this.paint(pages),
      measure: (text, size, traits) =>
        this.measurer.measure(text, size, traits, scriptOf(this.target)),
      ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
      ...(options.pageLookahead !== undefined ? { pageLookahead: options.pageLookahead } : {}),
    });
    this.session.setVisible(this.visible);
    this.installStyle();
    this.buildPages();
    this.scale = this.fitScale();
    this.applyScale(true);

    this.observer = new IntersectionObserver(
      (entries) => this.onIntersect(entries),
      // `root: null` is the viewport. `#pages` does not scroll — its overflow is visible and
      // the window is the scroller — so using it as root never fires on scroll, never updates
      // focus, never releases far canvases, and draws every page at once.
      { root: null, rootMargin: '120% 0px 120% 0px', threshold: 0 },
    );
    for (const element of this.pageElements.values()) this.observer.observe(element.host);

    this.resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.refit());
    this.resizeObserver?.observe(this.root);
    if (this.toolbar) this.resizeObserver?.observe(this.toolbar);
    // A scroll can change the dominant page without crossing either preload boundary.
    window.addEventListener('scroll', this.scheduleFocus, { passive: true });
    window.addEventListener('resize', this.scheduleFocus);
    document.addEventListener('click', this.onDocumentClick);
  }

  /** Starts parsing and translating. Called when the reader is ready to show anything. */
  start(): void {
    void this.parseNext();
  }

  /** Re-queues blocks that never got a translation, once the model is ready. */
  retryUntranslated(): void {
    this.coverageSweepPass = 0;
    this.retryOcr();
    this.session.retryUntranslated();
  }

  /** Re-queues blocks whose stream failed or was cut off, so a retry can finish them. */
  retryFailed(): void {
    this.coverageSweepPass = 0;
    this.session.retryFailed();
  }

  /** True when the reader is showing original and translation side by side. */
  isCompare(): boolean {
    return this.compare;
  }

  /**
   * Shows the original page on the left and the translated page on the right, or the single
   * translated view. Scroll and scale stay shared: each row is one page in both columns.
   */
  setCompare(on: boolean): void {
    if (this.compare === on) return;
    if (on && this.bilingual) {
      this.bilingual = false;
      this.root.dataset.bilingual = 'false';
      for (const element of this.pageElements.values()) {
        element.bilingual.replaceChildren();
        element.bilingualRows.clear();
      }
    }
    this.compare = on;
    this.root.dataset.compare = on ? 'true' : 'false';
    if (on) {
      for (const element of this.pageElements.values()) {
        if (element.drawn) copyOriginalCanvas(element, true);
      }
    } else {
      for (const element of this.pageElements.values()) copyOriginalCanvas(element, false);
    }
    // fitScale already reserves a second column for compare/bilingual; use it when the mode
    // changes so the two panes still fit the reader instead of overflowing its width.
    this.scale = this.fitScale();
    this.applyScale();
  }

  /** True when the reader shows a reflowed translation beside the original page. */
  isBilingual(): boolean {
    return this.bilingual;
  }

  /**
   * Shows the original on the left and the translation reflowed on the right.
   *
   * Unlike overlay mode, the translation is not fitted into the source boxes: it flows as
   * paragraphs with the original above each one. Both panes belong to the same page row, so
   * the window scrolls them together and the two languages stay aligned without a second
   * scroll container to synchronise.
   */
  setBilingual(on: boolean): void {
    if (this.bilingual === on) return;
    if (on && this.compare) this.setCompare(false);
    this.bilingual = on;
    this.root.dataset.bilingual = on ? 'true' : 'false';
    for (const element of this.pageElements.values()) {
      copyOriginalCanvas(element, on);
      if (!on) {
        element.bilingual.replaceChildren();
        element.bilingualRows.clear();
      }
    }
    this.scale = this.fitScale();
    this.applyScale();
  }

  private paintBilingual(
    element: PageElement,
    states: readonly BlockState[],
    skipped: readonly LayoutBlock[] = [],
  ): void {
    const live = new Set<object>();
    const rows: Array<{
      key: object;
      source: string;
      translation: string;
      role: string;
      failed: boolean;
      block: LayoutBlock;
    }> = [
      ...states.map((state) => ({
        key: state,
        source: state.block.text.trim(),
        translation: state.translation.trim(),
        role: state.block.role,
        failed: state.state === 'failed',
        block: state.block,
      })),
      ...skipped.map((block) => ({
        key: block,
        source: block.text.trim(),
        translation: '',
        role: block.role,
        failed: false,
        block,
      })),
    ];
    // Skipped equations, listings and labels belong at their place in the page's reading
    // order, not after every translated block. The layout's `column` and `writing` metadata
    // decide that order: down the left column then the right for horizontal text, and right
    // to left for vertical Japanese. Sorting by y/x alone alternated the two columns and
    // reversed vertical pages.
    const hasSpanning = rows.some((row) => row.block.column < 0);
    if (hasSpanning) {
      const ranks = bilingualReadingRanks(rows.map((row) => row.block));
      rows.sort((a, b) => (ranks.get(a.block) ?? 0) - (ranks.get(b.block) ?? 0));
    } else {
      rows.sort((a, b) => compareReadingOrder(a.block, b.block));
    }

    for (const item of rows) {
      const translation = item.translation;
      const source = item.source;
      if (translation.length === 0 && source.length === 0) continue;
      live.add(item.key);
      let row = element.bilingualRows.get(item.key);
      if (!row) {
        row = document.createElement('section');
        row.className = 'sakutto-bilingual__row';
        row.setAttribute('translate', 'no');
        const original = document.createElement('p');
        original.className = 'sakutto-bilingual__source';
        const translated = document.createElement('p');
        translated.className = 'sakutto-bilingual__translation';
        translated.setAttribute('lang', this.target);
        translated.dir = 'auto';
        row.append(original, translated);
        element.bilingual.append(row);
        element.bilingualRows.set(item.key, row);
      }
      const sourceNode = row.firstElementChild;
      const translatedNode = row.lastElementChild;
      // A stream update in a different row must not detach text the reader has selected.
      if (sourceNode && sourceNode.textContent !== source) sourceNode.textContent = source;
      if (translatedNode && translatedNode.textContent !== translation) {
        translatedNode.textContent = translation;
      }
      const state = item.failed ? 'failed' : translation.length > 0 ? 'translated' : 'kept';
      if (row.dataset.state !== state) row.dataset.state = state;
      if (row.dataset.role !== item.role) row.dataset.role = item.role;
    }
    for (const [key, row] of element.bilingualRows) {
      if (live.has(key)) continue;
      row.remove();
      element.bilingualRows.delete(key);
    }
    // Existing rows keep their element across paints, so a late-arriving translation must not
    // leave the row where it was first created. Move each live row into its sorted position.
    let position = 0;
    for (const item of rows) {
      const row = element.bilingualRows.get(item.key);
      if (!row) continue;
      if (element.bilingual.children[position] !== row) {
        element.bilingual.insertBefore(row, element.bilingual.children[position] ?? null);
      }
      position += 1;
    }
  }
  /**
   * Translates whatever the reader has selected, and shows the result beside it.
   *
   * Selection is the one way to read a paper that needs no layout decisions: the reader chose
   * the words, so the translation can be shown as a panel rather than fitted into a box. It
   * is also the answer for a part the automatic pass deliberately leaves alone — an equation's
   * caption, a figure's axis labels — where "select it and ask" respects the drawing instead of
   * painting over it.
   */
  async translateSelection(): Promise<boolean> {
    const selection = globalThis.getSelection?.() ?? null;
    const text = selection?.toString().replace(/\s+/gu, ' ').trim() ?? '';
    if (text.length === 0) return false;

    const host = this.pageHostFor(selection);
    if (!host) return false;

    const controller = new AbortController();
    this.selectionController?.abort();
    this.selectionController = controller;

    const popover = this.popoverFor(host);
    popover.hidden = false;
    popover.dataset.state = 'running';
    popover.textContent = this.labels.selectionTranslating;

    try {
      let translated = '';
      for await (const chunk of this.engine.translate([{ id: 'selection', text }], {
        tgt: this.target,
        form: this.form,
        priority: 0,
        signal: controller.signal,
        ...(this.glossary.length > 0 ? { glossary: this.glossary } : {}),
      })) {
        if (controller.signal.aborted) return false;
        if (chunk.error === true) {
          translated = '';
          break;
        }
        if (chunk.textDelta !== undefined) {
          translated = chunk.restart === true ? chunk.textDelta : translated + chunk.textDelta;
        }
        if (chunk.final !== undefined) translated = chunk.final;
        popover.textContent = translated;
        this.placePopover(popover, host);
      }
      const done = translated.trim().length > 0;
      popover.dataset.state = done ? 'done' : 'failed';
      if (!done) popover.textContent = this.labels.selectionFailed;
      this.placePopover(popover, host);
      this.selectionPopover = popover;
      return done;
    } catch {
      popover.dataset.state = 'failed';
      popover.textContent = this.labels.selectionFailed;
      this.selectionPopover = popover;
      return false;
    }
  }

  /** Hides the panel a selection's translation was shown in. */
  clearSelectionTranslation(): void {
    this.selectionController?.abort();
    this.selectionController = null;
    if (this.selectionPopover) this.selectionPopover.hidden = true;
    this.selectionPopover = null;
  }

  /** The page element a selection starts in, which decides where the panel goes. */
  private pageHostFor(selection: Selection | null): HTMLElement | null {
    const node = selection?.anchorNode ?? null;
    const element =
      node === null ? null : node.nodeType === 1 ? (node as Element) : node.parentElement;
    const host = element?.closest('.sakutto-page');
    return host instanceof HTMLElement ? host : null;
  }

  private popoverFor(host: HTMLElement): HTMLElement {
    for (const element of this.pageElements.values()) {
      if (element.host === host) return element.popover;
    }
    return (
      host.querySelector<HTMLElement>('.sakutto-select') ??
      host.appendChild(
        Object.assign(document.createElement('div'), { className: 'sakutto-select' }),
      )
    );
  }

  /**
   * Puts the panel at the selection, under it when there is room and above it otherwise.
   *
   * The panel is inside the page element, so its position is in the page's own scaled
   * coordinates and scrolls with the page.
   */
  private placePopover(popover: HTMLElement, host: HTMLElement): void {
    const selection = globalThis.getSelection?.() ?? null;
    if (!selection || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0).getBoundingClientRect();
    const origin = popover.offsetParent instanceof HTMLElement ? popover.offsetParent : host;
    const page = origin.getBoundingClientRect();
    if (range.width === 0 && range.height === 0) return;

    const width = Math.min(420, Math.max(220, page.width - 24));
    const left = Math.min(Math.max(8, range.left - page.left), Math.max(8, page.width - width - 8));
    popover.style.width = `${width.toFixed(0)}px`;
    popover.style.left = `${left.toFixed(0)}px`;

    // Measured after the text is in, so the panel knows how tall it will be before deciding
    // which side of the selection fits.
    const height = popover.offsetHeight || 60;
    const below = range.bottom - page.top + 8;
    const above = range.top - page.top - height - 8;
    popover.style.top = `${(below + height < page.height - 8 || above < 8 ? below : above).toFixed(0)}px`;
  }

  setTargetLanguage(language: string, form: Formality = this.form): void {
    if (language === this.target && form === this.form) return;
    this.target = language;
    this.form = form;
    this.coverageSweepPass = 0;
    this.session.setTargetLanguage(language, form);
    this.paint();
  }

  setGlossary(glossary: readonly { source: string; target: string }[]): void {
    this.glossary = glossary;
    this.coverageSweepPass = 0;
    this.session.setGlossary(glossary);
  }

  /**
   * Keeps the tier used for the local page timeout in step with the tier the recognize callback
   * will ask the host to run. Called from the settings subscription while the reader is open.
   */
  setOcrTier(tier: OcrTier | undefined): void {
    if (!this.ocr || (this.ocr.tier ?? DEFAULT_OCR_TIER) === (tier ?? DEFAULT_OCR_TIER)) return;
    if (tier === undefined) delete this.ocr.tier;
    else this.ocr.tier = tier;
    this.pageOcr?.cancel();
    this.retryOcr();
  }

  /** Pause parsing and OCR in hidden tabs. Already parsed text can finish at low priority. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    this.session.setVisible(visible);
    if (!visible) {
      this.pageOcr?.cancel();
      for (const instance of this.pageOcrCache.values()) instance.cancel();
    }
    if (visible) this.retryOcr();
  }

  /** Retries pages whose OCR model download or runtime initialization failed. */
  retryOcr(): void {
    // A different tab or the shared model folder may now have supplied the bundle.
    this.bundleChecks = 0;
    this.requeueOcr();
  }

  private requeueOcr(): void {
    if (this.bundleCheckTimer !== null) clearTimeout(this.bundleCheckTimer);
    this.bundleCheckTimer = null;
    this.ocrProgressRevision += 1;
    this.missingBundle = null;
    this.ocrDownloadBusy = false;
    if (this.ocrRetryTimer !== null) clearTimeout(this.ocrRetryTimer);
    this.ocrRetryTimer = null;
    // Models that were missing when the page was parsed change everything about that failure:
    // re-queue those pages even if their transient-retry budget ran out while the download
    // was still in flight, and give them a fresh budget for the newly installed runtime.
    for (const page of this.modelMissingOcr) {
      this.retryableOcr.add(page);
      this.ocrRetryAttempts.delete(page);
      this.pageOcrCache.delete(page);
      // Recognition is serial and may take seconds per page. Retire every old prompt
      // now, leaving the original visible until that page actually starts recognition.
      const element = this.pageElements.get(page);
      if (element?.host.dataset.ocrModelMissing === 'true') {
        delete element.host.dataset.ocrModelMissing;
        delete element.host.dataset.ocrFailed;
        delete element.host.dataset.pageEmpty;
        element.missing.replaceChildren();
      }
    }
    for (const page of this.retryableOcr) this.ocrRetryNotBefore.set(page, 0);
    if (this.visible) void this.parseNext();
    else this.scheduleOcrRetry();
  }

  /**
   * Mirrors an `ocr:progress` message and resumes waiting pages on readiness. Only the
   * explicit download button starts a transfer.
   */
  updateOcrDownload(status: AssetStatus<OcrTier> | null): void {
    if (!status || this.destroyed || status.id !== (this.ocr?.tier ?? DEFAULT_OCR_TIER)) return;
    // 'verifying' is emitted while the runtime reads even installed files; it is not
    // evidence of a missing bundle, and need not be followed by 'ready'.
    if (ocrReadyToRetry(status)) {
      this.retryOcr();
      return;
    }
    if (!this.missingBundle) return;
    this.ocrProgressRevision += 1;
    this.missingBundle.progress = status;
    this.ocrDownloadBusy = status.state === 'downloading' || status.state === 'verifying';
    for (const page of this.modelMissingOcr) {
      const element = this.pageElements.get(page);
      if (element?.host.dataset.ocrModelMissing === 'true') this.paintOcrStatus(element, status);
    }
  }

  private paintOcrStatus(element: PageElement, status: AssetStatus<OcrTier>): void {
    const button = element.missing.querySelector<HTMLButtonElement>('.sakutto-ocr-download');
    if (button) button.disabled = !this.onOcrDownload || this.ocrDownloadBusy;
    if (status.state === 'error' && this.labels.ocrDownloadFailed) {
      const text = element.missing.querySelector<HTMLElement>('.sakutto-ocr-message');
      if (text) text.textContent = this.labels.ocrDownloadFailed;
    }
    const progress = element.missing.querySelector<HTMLElement>('.sakutto-ocr-progress');
    if (!progress) return;
    progress.hidden = !this.ocrDownloadBusy || this.labels.ocrDownloadProgress === undefined;
    if (!progress.hidden && this.labels.ocrDownloadProgress) {
      progress.textContent = this.labels.ocrDownloadProgress(status);
    }
  }

  /**
   * Keep the old retry window for shared-folder changes or a missed ready message,
   * but share one local status check per retry instead of rendering every scanned page.
   * Even repeated contradictory replies (ready, then recognition says missing) are bounded.
   */
  private checkMissingBundle(): void {
    const inspect = this.ocr?.inspect;
    if (
      !inspect ||
      !this.visible ||
      this.destroyed ||
      this.bundleChecks >= PdfReader.MAX_OCR_PAGE_ATTEMPTS
    )
      return;
    const attempt = this.bundleChecks++;
    const check = async () => {
      this.bundleCheckTimer = null;
      if (!this.missingBundle || this.destroyed || !this.visible) return;
      const missing = this.missingBundle;
      const revision = this.ocrProgressRevision;
      const tier = this.ocr?.tier ?? DEFAULT_OCR_TIER;
      const status = await Promise.resolve()
        .then(() => inspect(tier))
        .catch(() => null);
      if (this.destroyed || this.missingBundle !== missing || !this.visible) return;
      if (status?.id === tier && revision === this.ocrProgressRevision) {
        if (ocrReadyForRecognition(status)) {
          this.requeueOcr();
          return;
        }
        this.updateOcrDownload(status);
      }
      this.checkMissingBundle();
    };
    if (attempt === 0) void check();
    else this.bundleCheckTimer = setTimeout(() => void check(), 1000 * 2 ** (attempt - 1));
  }

  /** Keeps the prompt's size in step with a tier changed in Settings while the reader is open. */
  setOcrDownloadLabel(label: string): void {
    this.labels.ocrDownload = label;
    for (const page of this.modelMissingOcr) {
      const button = this.pageElements
        .get(page)
        ?.missing.querySelector<HTMLButtonElement>('.sakutto-ocr-download');
      if (button) button.textContent = label;
    }
  }

  private async startOcrDownload(): Promise<void> {
    const missing = this.missingBundle;
    if (!missing || !this.onOcrDownload || this.ocrDownloadBusy || this.destroyed) return;
    this.ocrProgressRevision += 1;
    this.ocrDownloadBusy = true;
    this.setOcrDownloadBusy(true);
    const tier = this.ocr?.tier ?? DEFAULT_OCR_TIER;
    let started: boolean;
    try {
      started = (await this.onOcrDownload(tier)) !== false;
    } catch {
      started = false;
    }
    if (started || this.destroyed || this.missingBundle !== missing) return;
    this.ocrDownloadBusy = false;
    this.setOcrDownloadBusy(false);
    const message = this.labels.ocrDownloadFailed;
    if (!message) return;
    for (const page of this.modelMissingOcr) {
      const text = this.pageElements
        .get(page)
        ?.missing.querySelector<HTMLElement>('.sakutto-ocr-message');
      if (text) text.textContent = message;
    }
  }

  private setOcrDownloadBusy(busy: boolean): void {
    for (const page of this.modelMissingOcr) {
      const button = this.pageElements
        .get(page)
        ?.missing.querySelector<HTMLButtonElement>('.sakutto-ocr-download');
      if (button) button.disabled = busy;
    }
  }

  private paintOcrDownloadPrompt(element: PageElement, message: string): void {
    element.host.dataset.ocrModelMissing = 'true';
    const prompt = document.createElement('div');
    prompt.className = 'sakutto-ocr-prompt';
    const text = document.createElement('span');
    text.className = 'sakutto-ocr-message';
    text.textContent = message;
    prompt.append(text);
    if (this.labels.ocrDownload) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sakutto-ocr-download';
      button.dataset.sakutto = 'ocr-download';
      button.textContent = this.labels.ocrDownload;
      button.disabled = this.ocrDownloadBusy || this.onOcrDownload === undefined;
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (element.missing.contains(button)) void this.startOcrDownload();
      });
      prompt.append(button);
    }
    const progress = document.createElement('span');
    progress.className = 'sakutto-ocr-progress';
    progress.hidden = true;
    progress.setAttribute('role', 'status');
    prompt.append(progress);
    element.missing.replaceChildren(prompt);
    if (this.missingBundle?.progress) this.paintOcrStatus(element, this.missingBundle.progress);
  }

  private clearOcrModelMissing(index: number, element?: PageElement | null): void {
    this.modelMissingOcr.delete(index);
    const host = element?.host ?? this.pageElements.get(index)?.host;
    if (host) delete host.dataset.ocrModelMissing;
  }

  destroy(): void {
    this.destroyed = true;
    if (this.bundleCheckTimer !== null) clearTimeout(this.bundleCheckTimer);
    if (this.ocrRetryTimer !== null) clearTimeout(this.ocrRetryTimer);
    this.ocrRetryTimer = null;
    this.pageOcr?.cancel();
    for (const instance of this.pageOcrCache.values()) instance.cancel();
    this.pageOcrCache.clear();
    this.observer.disconnect();
    this.resizeObserver?.disconnect();
    window.removeEventListener('scroll', this.scheduleFocus);
    window.removeEventListener('resize', this.scheduleFocus);
    if (this.focusFrame !== null) window.cancelAnimationFrame(this.focusFrame);
    document.removeEventListener('click', this.onDocumentClick);
    this.session.dispose();
    this.style?.remove();
    this.style = null;
    this.root.replaceChildren();
    void this.document.loadingTask.destroy().catch(() => undefined);
  }

  private installStyle(): void {
    const style = document.createElement('style');
    style.textContent = READER_STYLE;
    document.head.append(style);
    this.style = style;
  }

  /**
   * Builds one element per page, at the page's own size scaled to the reader's width.
   *
   * Every page is created up front so the scrollbar describes the whole document from the
   * first paint; only the visible ones get a canvas.
   */
  private buildPages(): void {
    for (const geometry of this.geometries) {
      const host = document.createElement('div');
      host.className = 'sakutto-page';
      host.dataset.page = String(geometry.index);
      host.style.aspectRatio = `${String(geometry.width)} / ${String(geometry.height)}`;

      const originalPane = document.createElement('div');
      originalPane.className = 'sakutto-page__pane sakutto-page__pane--original';
      const originalCaption = document.createElement('div');
      originalCaption.className = 'sakutto-page__caption';
      originalCaption.textContent = this.labels.compareOriginal;
      const originalStage = document.createElement('div');
      originalStage.className = 'sakutto-page__stage';
      const originalCanvas = document.createElement('canvas');
      originalCanvas.className = 'sakutto-page__canvas sakutto-page__canvas--original';
      originalCanvas.setAttribute('aria-hidden', 'true');
      originalStage.append(originalCanvas);
      originalPane.append(originalCaption, originalStage);

      const translatedPane = document.createElement('div');
      translatedPane.className = 'sakutto-page__pane sakutto-page__pane--translated';
      const translatedCaption = document.createElement('div');
      translatedCaption.className = 'sakutto-page__caption';
      translatedCaption.textContent = this.labels.compareTranslated;
      const translatedStage = document.createElement('div');
      translatedStage.className = 'sakutto-page__stage';

      const canvas = document.createElement('canvas');
      canvas.className = 'sakutto-page__canvas';
      canvas.setAttribute('aria-hidden', 'true');

      // The text layer sits above the translation, not below it. Its glyphs are transparent
      // and it exists so a reader can select the source text — to copy a phrase, or to
      // translate only that part. Under the covers it would be unreachable: a translated box
      // paints the paper colour over its own block, and a selection cannot start inside an
      // element that is covered by another.
      const text = document.createElement('div');
      text.className = 'sakutto-page__text';
      text.setAttribute('aria-hidden', 'true');

      const layer = document.createElement('div');
      layer.className = 'sakutto-page__layer';

      const missing = document.createElement('div');
      missing.className = 'sakutto-page__missing';
      missing.textContent = this.labels.emptyPage;
      const broken = document.createElement('div');
      broken.className = 'sakutto-page__render-failed';
      broken.textContent = this.labels.renderFailed;

      // The selection's own translation, shown beside the selection rather than over it: a
      // reader who asks for one paragraph wants to compare it with the original, and a box
      // drawn over the selection would hide the words they chose.
      const popover = document.createElement('div');
      popover.className = 'sakutto-select';
      popover.hidden = true;
      const note = document.createElement('div');
      note.className = 'sakutto-select sakutto-note';
      note.hidden = true;

      const bilingual = document.createElement('div');
      bilingual.className = 'sakutto-bilingual';

      translatedStage.append(canvas, layer, text, bilingual, missing, broken, popover, note);
      translatedPane.append(translatedCaption, translatedStage);
      host.append(originalPane, translatedPane);
      this.root.append(host);
      this.pageElements.set(geometry.index, {
        host,
        originalPane,
        translatedPane,
        originalStage,
        translatedStage,
        originalCanvas,
        canvas,
        text,
        layer,
        bilingual,
        bilingualRows: new Map<object, HTMLElement>(),
        missing,
        popover,
        note,
        drawn: false,
        drawGeneration: 0,
        covers: new Map(),
        markers: new Map(),
      });
    }
  }

  /** Scale that makes the widest page fill the reader, capped so a wide window does not blur. */
  private fitScale(): number {
    const twoColumns = this.compare || this.bilingual;
    const gap = twoColumns ? 12 : 0;
    const columns = twoColumns ? 2 : 1;
    const width = (this.root.clientWidth - 36 - gap) / columns;
    const widest = Math.max(...this.geometries.map((geometry) => geometry.width), 1);
    // 1.6× is about 115 dpi on an A4 page: legible at a normal reading distance without
    // making the canvas cost grow with the window.
    const scale = width > 0 ? width / widest : 1;
    return Math.min(Math.max(scale, 0.4), 1.6);
  }

  private refit(): void {
    const next = this.fitScale();
    if (Math.abs(next - this.scale) < 0.01) {
      // The toolbar can wrap or a bilingual row can grow without changing page width.
      this.scheduleFocus();
      return;
    }
    this.scale = next;
    this.applyScale();
  }

  private applyScale(initial = false): void {
    for (const [index, element] of this.pageElements) {
      const geometry = this.geometryByIndex.get(index);
      if (!geometry) continue;
      const pageWidth = geometry.width * this.scale;
      const pageHeight = geometry.height * this.scale;
      // Both two-pane modes use the same two columns + gap as fitScale(). The host must
      // keep growing with its rows: a bilingual translation can be taller than the source
      // page, so only the original stage is pinned to the page's own height.
      const twoColumns = this.compare || this.bilingual;
      element.host.style.width = twoColumns
        ? `${(pageWidth * 2 + 12).toFixed(2)}px`
        : `${pageWidth.toFixed(2)}px`;
      element.host.style.height = twoColumns ? '' : `${pageHeight.toFixed(2)}px`;
      element.translatedPane.style.width = `${pageWidth.toFixed(2)}px`;
      element.originalPane.style.width = `${pageWidth.toFixed(2)}px`;
      element.translatedStage.style.height = this.bilingual ? '' : `${pageHeight.toFixed(2)}px`;
      element.originalStage.style.height = `${pageHeight.toFixed(2)}px`;
      // A canvas drawn at the old scale has the wrong size for the new one. Cancelling
      // bumps the draw generation so the abandoned render cannot mark this as a failure.
      element.drawn = false;
      cancelPageDraw(element);
    }
    this.paint();
    this.redrawVisiblePages(initial);
    this.updateFocus();
    void this.parseNext();
  }

  /** True when a page host sits in or near the window, so a resize can redraw it. */
  private pageNearViewport(host: HTMLElement): boolean {
    const rect = host.getBoundingClientRect();
    const view = globalThis.innerHeight || 0;
    const margin = view * 1.2;
    return rect.bottom >= -margin && rect.top <= view + margin;
  }

  /**
   * IntersectionObserver only fires when a page *crosses* the viewport. A window resize
   * changes the canvas CSS size without that crossing, so visible pages have to be redrawn
   * here or they keep the bitmap from the previous width.
   */
  private redrawVisiblePages(initial: boolean): void {
    // Seed before the observer's first delivery. After that, don't discard pages still
    // in its band on refit: they may become visible without another enter notification.
    if (initial) {
      for (const [index, element] of this.pageElements) {
        if (this.pageNearViewport(element.host)) this.nearPages.add(index);
      }
    }
    for (const index of this.nearPages) void this.drawPage(index);
  }

  private onIntersect(entries: IntersectionObserverEntry[]): void {
    if (this.destroyed) return;
    let entered = false;
    for (const entry of entries) {
      const index = Number((entry.target as HTMLElement).dataset.page);
      if (!Number.isFinite(index)) continue;
      if (!entry.isIntersecting) {
        this.nearPages.delete(index);
        continue;
      }
      entered = true;
      this.nearPages.add(index);
      void this.drawPage(index);
    }
    this.updateFocus();
    this.releaseFarPages();
    if (entered) void this.parseNext();
  }

  /**
   * Translation focus follows the page that actually covers the viewport.
   *
   * The observer's 120% margin is only for drawing and parsing nearby pages. A page that
   * merely entered that band must not steal the queue: IntersectionObserver callbacks list
   * only the pages that crossed, so a far page would otherwise become `focus` while the
   * page on screen still has untranslated paragraphs.
   */
  private updateFocus(): void {
    const view = globalThis.innerHeight || this.root.clientHeight || 0;
    const pages: { index: number; top: number; bottom: number }[] = [];
    for (const index of this.nearPages) {
      const rect = this.pageElements.get(index)?.host.getBoundingClientRect();
      if (rect) pages.push({ index, top: rect.top, bottom: rect.bottom });
    }
    const top = Math.max(0, this.toolbar?.getBoundingClientRect().bottom ?? 0);
    const nearest = focusedPdfPage(pages, view, top);
    if (nearest === null || nearest === this.focus) return;
    this.focus = nearest;
    this.session.focusPage(nearest);
  }

  /**
   * Drops the bitmap of a page that is several screens away, so a long document does not
   * keep every canvas resident. The element stays, so the scrollbar still describes the
   * whole file; the page is redrawn when it comes near again.
   */
  private releaseFarPages(): void {
    for (const index of this.residentPages) {
      // Short pages can span more than four indices in the same viewport. Evict
      // only after leaving the preload band, so a return will always trigger a draw.
      if (this.nearPages.has(index) || Math.abs(index - this.focus) <= 4) continue;
      this.residentPages.delete(index);
      const element = this.pageElements.get(index);
      if (!element) continue;
      cancelPageDraw(element);
      // The cancelled task, if any, still owns the detached canvas. This one is unused.
      element.canvas.width = 0;
      element.canvas.height = 0;
      copyOriginalCanvas(element, false);
      element.drawn = false;
    }
  }

  private async drawPage(index: number, attempt = 0): Promise<void> {
    const element = this.pageElements.get(index);
    if (!element || this.destroyed) return;
    if (element.drawn) return;
    this.residentPages.add(index);

    // Capture the generation *after* cancelling so an in-flight draw from a previous
    // call cannot share this number and write `data-render-failed` when it is dropped.
    cancelPageDraw(element);
    const generation = element.drawGeneration;

    try {
      const page = await this.document.getPage(index + 1);
      if (this.destroyed || element.drawGeneration !== generation) return;
      const task = renderPage(page, this.scale, element.canvas);
      element.renderTask = task;
      await task.promise;
      if (this.destroyed || element.drawGeneration !== generation) return;
      element.drawn = true;
      delete element.renderTask;
      element.host.removeAttribute('data-render-failed');
      // The original is visible in both two-pane modes, and every redraw (refit, scroll
      // back after release, retry) renders into a fresh canvas. Copy it whenever it shows.
      copyOriginalCanvas(element, this.compare || this.bilingual);
    } catch (error) {
      if (this.destroyed || element.drawGeneration !== generation) return;
      delete element.renderTask;
      if (isRenderCancelled(error)) return;
      if (attempt < 1) {
        void this.drawPage(index, attempt + 1);
        return;
      }
      element.host.dataset.renderFailed = 'true';
    }
  }

  /**
   * Parses one page's text, nearest the reader first.
   *
   * Only one page is parsed at a time. Extracting a page's text costs a content-stream parse,
   * and doing several at once competes with the model for the main thread — which is what a
   * reader would feel as the page stuttering while it translates.
   */
  private async parseNext(): Promise<void> {
    if (this.parsing || this.destroyed || !this.visible) return;
    const next = this.nextPageToParse();
    if (next === null) return;

    const pageStartedAt = performance.now();
    this.pageStartTimes.set(next, pageStartedAt);
    this.parsingIndex = next;
    this.parsing = (async () => {
      let ocrAttempted = false;
      let nativePublished = false;
      let fallback: {
        layout: PageLayout;
        lines: TextLine[];
        height: number;
        empty: boolean;
      } | null = null;
      try {
        const prefetched = this.prefetch?.index === next ? this.prefetch : null;
        if (prefetched) this.prefetch = null;
        const prepared = prefetched
          ? await prefetched.task.catch(() => null)
          : await (async () => {
              const preparedPage = await this.document.getPage(next + 1);
              return {
                page: preparedPage,
                extracted: await extractPage(preparedPage, next, this.ops),
              };
            })();
        if (this.destroyed) return;
        const page = prepared?.page ?? (await this.document.getPage(next + 1));
        const extracted = prepared?.extracted ?? (await extractPage(page, next, this.ops));
        if (this.destroyed) return;
        // A new page brings new unpainted prose, so the coverage sweep starts over for it.
        this.coverageSweepPass = 0;
        const element = this.pageElements.get(next);
        if (element) element.tableDecorations = extracted.figures.tableDecorations ?? [];
        const runOcr =
          this.ocr !== null &&
          shouldRunPdfOcr(extracted.lines, extracted.figures, extracted.width, extracted.height);
        // The same filter the hybrid layout uses: a scan covering the page is background, not
        // a figure whose native header should be skipped when OCR fails.
        const nativeFigures = withoutPageBackground(
          extracted.figures,
          extracted.width,
          extracted.height,
        );
        const nativeLayout = layoutPage(extracted.lines, nativeFigures, {
          width: extracted.width,
          height: extracted.height,
          index: next,
        });
        if (element) element.layout = nativeLayout;
        const references = runOcr ? undefined : await this.pageReferences(nativeLayout, next);
        if (this.destroyed) return;
        fallback = {
          layout: nativeLayout,
          lines: extracted.lines,
          height: extracted.height,
          empty: extracted.empty,
        };
        let pageLayout = nativeLayout;
        let textLines = extracted.lines;

        // Publish the readable native layer before any OCR render or inference. A journal-style
        // cover carries decorated rasters but its own prose: the reader must be translating that
        // text now, not sitting behind an OCR model download with an "OCR reading" notice.
        // A mixed scan benefits too: its native blocks stay visible while recognition runs, and
        // ocrResultToHybridPage deduplicates what OCR later finds in the same places.
        nativePublished = nativeLayout.blocks.length > 0;
        if (nativePublished) {
          this.session.replacePage(next, nativeLayout, extracted.height, references);
          this.skippedBlocks.set(next, nativeLayout.skipped.length);
          if (element) this.paintTextLayer(element, textLines);
          this.session.focusPage(this.focus);
        }

        if (this.ocr && runOcr) {
          ocrAttempted = true;
          // Only an OCR-only page has nothing to show while recognition runs. A mixed page with
          // native prose keeps its text layer; an empty-page notice there would hide it.
          if (element && !nativePublished) {
            element.host.dataset.pageEmpty = 'true';
            element.missing.textContent = this.labels.ocrReading(next + 1, this.geometries.length);
          }
          const tier = this.ocr.tier ?? DEFAULT_OCR_TIER;
          if (this.missingBundle) throw this.missingBundle.error;
          const canvas = document.createElement('canvas');
          await renderPage(page, 2, canvas, {
            maxPixels: MAX_OCR_PIXELS,
            maxDimension: MAX_OCR_DIMENSION,
          }).promise;
          if (this.destroyed || !this.visible || tier !== (this.ocr.tier ?? DEFAULT_OCR_TIER))
            return;
          let pageOcr = this.pageOcrCache.get(next);
          if (!pageOcr) {
            pageOcr = createPdfPageOcr({
              pageIndex: next,
              pageWidth: extracted.width,
              pageHeight: extracted.height,
              recognize: this.ocr.recognize,
              // The timeout must follow the same live setting the recognize callback reads.
              tier: () => this.ocr?.tier,
              timeoutMessage: this.labels.ocrFailed,
            });
            this.pageOcrCache.set(next, pageOcr);
          }
          this.pageOcr = pageOcr;
          const ocrStartedAt = performance.now();
          const recognized = await pageOcr.run(canvas);
          this.bundleChecks = 0;
          this.ocrDurations.set(next, performance.now() - ocrStartedAt);
          const hybrid = ocrResultToHybridPage(
            recognized.ocr,
            { ...extracted, figures: nativeFigures },
            {
              pageIndex: next,
              pageWidth: extracted.width,
              pageHeight: extracted.height,
              imageWidth: canvas.width,
              imageHeight: canvas.height,
            },
          );
          pageLayout = hybrid.layout;
          if (hybrid.lines.length > 0) textLines = [...extracted.lines, ...hybrid.lines];
        }

        this.markParsed(next);
        this.retryableOcr.delete(next);
        this.clearOcrModelMissing(next, element);
        this.ocrRetryNotBefore.delete(next);
        this.ocrRetryAttempts.delete(next);
        // No OCR, or an OCR pass that added nothing, leaves the layout already handed to the
        // session above. Replacing it with the same blocks would requeue work in flight.
        if (!nativePublished || pageLayout !== nativeLayout) {
          if (element) element.layout = pageLayout;
          this.session.replacePage(next, pageLayout, extracted.height);
        }
        this.skippedBlocks.set(next, pageLayout.skipped.length);
        if ((extracted.empty || ocrAttempted) && pageLayout.blocks.length === 0) {
          this.emptyPages.add(next);
        } else {
          this.emptyPages.delete(next);
        }
        if (element) {
          if (extracted.empty || ocrAttempted) {
            element.host.dataset.pageEmpty = pageLayout.blocks.length === 0 ? 'true' : 'false';
            if (ocrAttempted) {
              element.missing.textContent = this.labels.emptyPage;
            }
          } else {
            delete element.host.dataset.pageEmpty;
          }
          // A successful pass retires the error from an earlier one, including a mixed page
          // whose native fallback had blocks and therefore never looked empty.
          delete element.host.dataset.ocrFailed;
          this.paintTextLayer(element, textLines);
        }
        this.session.focusPage(this.focus);
        this.report();
      } catch (error) {
        // Cancellation is control flow, including when a quick re-show happened before the
        // rejection arrived. The page remains unparsed so the re-show can start a clean run.
        if (isAbortError(error)) return;
        this.markParsed(next);
        if (ocrAttempted && fallback) {
          // Only a missing bundle is worth waiting for: a later readiness message re-queues
          // these pages even after the ordinary backoff budget is exhausted.
          if (error instanceof PdfOcrModelMissingError) this.modelMissingOcr.add(next);
          else this.clearOcrModelMissing(next);
          const attempt = (this.ocrRetryAttempts.get(next) ?? 0) + 1;
          this.ocrRetryAttempts.set(next, attempt);
          // The parser is single-flight. After the first authoritative miss, all further
          // scans can paint the same prompt directly until this tier becomes available.
          if (error instanceof PdfOcrModelMissingError && !this.missingBundle) {
            this.missingBundle = { error };
            this.checkMissingBundle();
          }
          if (
            error instanceof PdfOcrModelMissingError ||
            attempt >= PdfReader.MAX_OCR_PAGE_ATTEMPTS
          ) {
            this.retryableOcr.delete(next);
          } else {
            this.retryableOcr.add(next);
            this.ocrRetryNotBefore.set(
              next,
              Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5)),
            );
          }
          // The native fallback was already handed to the session before OCR started. Replacing
          // it with the identical layout would only requeue work that may already be translating.
          if (attempt === 1 && !nativePublished) {
            this.session.replacePage(next, fallback.layout, fallback.height);
          }
          this.skippedBlocks.set(next, fallback.layout.skipped.length);
          if (fallback.empty) this.emptyPages.add(next);
          const element = this.pageElements.get(next);
          if (element) {
            element.host.dataset.pageEmpty = fallback.layout.blocks.length === 0 ? 'true' : 'false';
            // A mixed page still has native blocks, so pageEmpty alone would hide the notice
            // and the reader would never learn that its OCR pass failed. The CSS shows the
            // overlay for either state; pages that never ran OCR keep the old behaviour.
            element.host.dataset.ocrFailed = 'true';
            if (error instanceof PdfOcrModelMissingError) {
              this.paintOcrDownloadPrompt(
                element,
                error.message.length > 0 ? error.message : this.labels.ocrFailed,
              );
            } else {
              element.missing.textContent =
                error instanceof OcrUserMessageError ? error.message : this.labels.ocrFailed;
            }
            this.paintTextLayer(element, fallback.lines);
          }
          // Even a failed OCR attempt is a reported page with a usable native/empty fallback.
          // It stays retryable instead of leaving the final page stuck at N-1/N forever.
          this.report();
          this.scheduleOcrRetry();
        } else {
          // A getPage/extract/layout failure before recognition leaves the page with
          // no fallback. If it was already retryable, its deadline may still be in
          // the past (a ready message zeroes it), so parseNext in the finally block
          // would immediately re-enter this same page in a tight loop. Consume a
          // retry attempt and put real time between tries, or retire the page once
          // the budget is spent.
          if (this.retryableOcr.has(next)) {
            const attempt = (this.ocrRetryAttempts.get(next) ?? 0) + 1;
            this.ocrRetryAttempts.set(next, attempt);
            if (attempt >= PdfReader.MAX_OCR_PAGE_ATTEMPTS) {
              this.retryableOcr.delete(next);
              this.ocrRetryNotBefore.delete(next);
            } else {
              this.ocrRetryNotBefore.set(
                next,
                Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5)),
              );
              this.scheduleOcrRetry();
            }
          }
        }
      } finally {
        this.pageOcr = null;
        this.parsing = null;
        this.parsingIndex = null;
        this.prefetchNext(next);
        void this.parseNext();
      }
    })();
  }

  private async pageReferences(
    layout: PageLayout,
    index: number,
  ): Promise<ReadonlyMap<LayoutBlock, PageReferencePart> | undefined> {
    const head = referenceHead(layout);
    const tail = referenceTail(layout);
    if (!head && !tail) return;
    const references = new Map<LayoutBlock, PageReferencePart>();
    if (head) {
      const next = await this.referenceNeighbour(index + 1, index);
      const continuation = next && referenceTail(next);
      const pair = continuation && joinPageReference(head, continuation);
      if (pair) references.set(head, { ...pair, part: 'head', headPage: index });
    }
    if (tail) {
      const previous = await this.referenceNeighbour(index - 1, index);
      const start = previous && referenceHead(previous);
      const pair = start && joinPageReference(start, tail);
      if (pair) references.set(tail, { ...pair, part: 'tail', headPage: index - 1 });
    }
    return references;
  }

  private async referenceNeighbour(
    index: number,
    current: number,
  ): Promise<PageLayout | undefined> {
    if (this.destroyed || index < 0 || index >= this.document.numPages) return;
    const layout = this.pageElements.get(index)?.layout;
    if (layout) return layout;
    try {
      const task =
        this.prefetch?.index === index
          ? this.prefetch.task
          : this.document.getPage(index + 1).then(async (page) => ({
              page,
              extracted: await extractPage(page, index, this.ops),
            }));
      if (index === current + 1 && !this.parsed.has(index)) this.prefetch ??= { index, task };
      const { extracted } = await task;
      if (this.destroyed) return;
      const { lines, figures, width, height } = extracted;
      if (this.ocr && shouldRunPdfOcr(lines, figures, width, height)) return;
      return layoutPage(lines, withoutPageBackground(figures, width, height), {
        width,
        height,
        index,
      });
    } catch {
      if (this.prefetch?.index === index) this.prefetch = null;
      // Failure to inspect an adjacent page must not prevent the current page from loading.
      return;
    }
  }

  /** A page is done only once its prefetch can no longer be mistaken for pending work. */
  private markParsed(index: number): void {
    this.parsed.add(index);
    if (this.prefetch?.index === index) this.prefetch = null;
  }

  /**
   * Warms only the next page object and its text extraction, never its canvas or OCR. One
   * prefetch at a time keeps the main thread free for the translation stream; the single-flight
   * parse guard still owns all page state changes.
   */
  private prefetchNext(current: number): void {
    const next = current + 1;
    const idle = (
      globalThis as unknown as {
        requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => void;
      }
    ).requestIdleCallback;
    if (
      this.destroyed ||
      !this.visible ||
      typeof idle !== 'function' ||
      this.parsed.has(next) ||
      this.parsingIndex === next ||
      this.retryableOcr.has(next) ||
      (this.pageLimit !== null && next >= this.pageLimit)
    ) {
      return;
    }
    idle(
      () => {
        if (
          this.destroyed ||
          !this.visible ||
          this.prefetch !== null ||
          this.parsed.has(next) ||
          this.parsingIndex === next
        )
          return;
        const task = this.document
          .getPage(next + 1)
          .then((page) =>
            extractPage(page, next, this.ops).then((extracted) => ({ page, extracted })),
          );
        this.prefetch = { index: next, task };
        void task.catch(() => {
          if (this.prefetch?.index === next) this.prefetch = null;
        });
      },
      { timeout: 1500 },
    );
  }

  private scheduleOcrRetry(): void {
    if (this.ocrRetryTimer !== null) clearTimeout(this.ocrRetryTimer);
    this.ocrRetryTimer = null;
    if (this.destroyed || this.retryableOcr.size === 0) return;
    const times = [...this.retryableOcr].map(
      (page) => this.ocrRetryNotBefore.get(page) ?? Date.now(),
    );
    const delay = Math.max(0, Math.min(...times) - Date.now());
    this.ocrRetryTimer = setTimeout(() => {
      this.ocrRetryTimer = null;
      if (this.visible) void this.parseNext();
    }, delay);
  }

  /** The page nearest the reader that has not been parsed. */
  private nextPageToParse(): number | null {
    let best: number | null = null;
    let bestDistance = Infinity;
    for (const geometry of this.geometries) {
      const retryable = this.retryableOcr.has(geometry.index);
      if (this.parsed.has(geometry.index) && !retryable) continue;
      if (retryable && (this.ocrRetryNotBefore.get(geometry.index) ?? 0) > Date.now()) continue;
      if (this.pageLimit !== null && this.parsed.size >= this.pageLimit) {
        if (!this.parsed.has(this.focus)) continue;
        // Only pages near the reader may exceed the limit, so a reader who scrolls far past it
        // still gets the page in front of them.
        if (Math.abs(geometry.index - this.focus) > 1) continue;
      }
      const distance = Math.abs(geometry.index - this.focus);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = geometry.index;
      }
    }
    return best;
  }

  /**
   * Draws every translated block of every parsed page.
   *
   * A paint is a diff against what is already on screen: a block whose translation has not
   * changed keeps its element, so streaming text updates only the boxes that grew. Recreating
   * a page's boxes on every delta is what makes a streaming translation feel like it flickers.
   */
  private paint(pages?: readonly number[]): void {
    if (this.destroyed) return;
    const repaintAll = pages === undefined;
    const dirtyPages = repaintAll ? null : new Set(pages);
    const inkChecks: CoverInkCheck[] = [];
    for (const [index, element] of this.pageElements) {
      if (!this.parsed.has(index)) continue;
      if (dirtyPages !== null && !dirtyPages.has(index)) continue;
      const states = this.session.pageBlocks(index);
      const live = new Set<BlockState>();
      const marked = new Set<BlockState>();

      for (const state of states) {
        if (state.paint && state.fit?.fits === true && state.translation.trim().length > 0) {
          live.add(state);
          const painted = this.paintBlock(element, state, index);
          if (painted) inkChecks.push(painted);
          continue;
        }
        // An engine failure also leaves English on the page. It needs the same per-block
        // marker as an overflow so the reader can open the note and read what was intended.
        if (state.overflow || state.state === 'failed') {
          marked.add(state);
          this.paintMarker(element, state);
        }
      }

      for (const [key, cover] of element.covers) {
        if (live.has(key)) continue;
        cover.background.remove();
        cover.text.remove();
        element.covers.delete(key);
      }
      for (const [key, node] of element.markers) {
        if (marked.has(key)) continue;
        node.remove();
        element.markers.delete(key);
      }
      if (this.bilingual) this.paintBilingual(element, states, this.session.skippedBlocks(index));
    }
    this.correctCoverInk(inkChecks);
    this.runCoverageSweep();
    this.report();
  }

  private runCoverageSweep(): void {
    if (this.coverageSweepPass >= 3) return;
    const progress = this.session.progress();
    if (progress.pending > 0) return;
    const requeued = this.session.sweepIncompleteBlocks();
    if (requeued > 0) this.coverageSweepPass += 1;
  }

  private paintBlock(
    element: PageElement,
    state: BlockState,
    pageIndex: number,
  ): CoverInkCheck | null {
    const fit = state.fit;
    if (!fit) return null;

    let cover = element.covers.get(state);
    if (!cover) {
      const background = document.createElement('div');
      background.className = 'sakutto-cover-background';
      background.setAttribute('aria-hidden', 'true');
      const text = document.createElement('div');
      text.className = 'sakutto-cover';
      text.setAttribute('translate', 'no');
      element.layer.append(background, text);
      cover = { background, text };
      element.covers.set(state, cover);
      if (!this.firstVisibleTimes.has(pageIndex)) {
        const started = this.pageStartTimes.get(pageIndex);
        if (started !== undefined)
          this.firstVisibleTimes.set(pageIndex, performance.now() - started);
      }
    }

    const node = cover.text;
    const block = state.block;
    const traits = traitsOf(block);
    const scale = this.scale;
    const visible = fit.lines;
    const pageWidth = this.geometryByIndex.get(pageIndex)?.width ?? 0;
    // A stream chunk for another block repaints every cover on the page. When nothing this
    // cover draws has changed, skip the DOM writes: the session replaces `fit` wholesale on
    // each layout of this block (never editing it in place) and replaces the block, layout
    // and table decorations rather than mutating them, so reference checks plus the mutable
    // fields settle identity. A cached ink correction already in the node's style is left
    // exactly as the last paint (and its correction pass) left it.
    const lastPaint = cover.lastPaint;
    if (
      lastPaint &&
      lastPaint.fit === fit &&
      lastPaint.block === block &&
      lastPaint.translation === state.translation &&
      lastPaint.scripts === state.scripts &&
      lastPaint.done === (state.state === 'done') &&
      lastPaint.target === this.target &&
      lastPaint.scale === scale &&
      lastPaint.pageWidth === pageWidth &&
      lastPaint.layout === element.layout &&
      lastPaint.tableDecorations === element.tableDecorations
    ) {
      // Still retry the ink measurement when an earlier done paint could not measure the
      // cover (hidden, so `correctCoverInk` saw no client width and cached nothing).
      if (verticalWriting(block) || state.state !== 'done') return null;
      if (this.inkCorrections.get(node)?.key === lastPaint.inkKey) return null;
      return { node, fontSize: fit.fontSize * scale, key: lastPaint.inkKey };
    }
    const drawn = drawnBox(block, fit, fit.width, pageWidth);
    const padTop = block.fontSize * COVER_PAD_TOP_EM * scale;
    const painted = coverPaintLayout(block, fit.width, drawn, scale, pageWidth, fit.expandedWidth);

    // Layout wraps to `HINTING_WRAP` of `fit.width` so canvas measure at the source point
    // size and CSS at `fontSize * scale` px can disagree by a hair. The cover is at least
    // that wrap, plus `HINTING_PAD_PX`, with centre/right alignment kept on the source box.
    // Height follows `drawnBox` so descender padding is not stacked on a grown translation.
    const along = Math.max(block.advance, fit.width, drawn.height) * scale + HINTING_PAD_PX;
    const box = verticalWriting(block)
      ? {
          x:
            (block.writing === 270
              ? block.box.x
              : block.box.x + Math.max(block.box.width, fit.height)) *
              scale -
            padTop,
          y:
            (block.writing === 270
              ? block.box.y + Math.max(block.box.height, block.advance)
              : block.box.y) *
              scale -
            padTop,
          width: along,
          height: drawn.width * scale,
        }
      : {
          x: painted.x * scale,
          y: drawn.y * scale - padTop,
          width: painted.width * scale,
          height: drawn.height * scale + padTop,
        };

    node.dataset.fitWidth = fit.width.toFixed(2);
    node.dataset.figureLabel = block.singleLine === true ? 'true' : 'false';
    const indentedLines = !verticalWriting(block) ? (fit.indentedLines ?? 0) : 0;
    const indentPx = !verticalWriting(block) ? (fit.indentWidth ?? 0) * scale : 0;
    const scriptLines =
      state.scripts?.length && !verticalWriting(block)
        ? wrapScriptRuns(state.translation, visible, state.scripts)
        : null;
    if (scriptLines) paintedScriptLines.set(node, scriptLines);
    else paintedScriptLines.delete(node);
    if (scriptLines || (indentedLines > 0 && indentPx > 0 && block.floatInset)) {
      const nodes: Node[] = [];
      visible.forEach((lineText, index) => {
        if (index > 0) nodes.push(document.createTextNode('\n'));
        if (index < indentedLines && indentPx > 0 && block.floatInset) {
          const spacer = document.createElement('span');
          spacer.style.display = 'inline-block';
          spacer.style.width = `${indentPx.toFixed(2)}px`;
          nodes.push(spacer);
        }
        const scripts = scriptLines?.[index];
        nodes.push(...(scripts ? scriptLineNodes(scripts) : [document.createTextNode(lineText)]));
      });
      node.replaceChildren(...nodes);
    } else {
      node.textContent = visible.join('\n');
    }
    node.style.cssText = coverStyle(
      box,
      fit.fontSize * scale,
      fit.lineHeight * scale,
      traits,
      block.align,
      scriptOf(this.target),
    );
    const inkKey = [fit.fontSize, fit.width, scale, box.width, visible.join('\n')].join('|');
    const cachedInk = this.inkCorrections.get(node);
    if (!verticalWriting(block) && cachedInk?.key === inkKey) {
      node.style.fontSize = `${cachedInk.fontSize.toFixed(2)}px`;
    }
    paintTableBackground(
      node,
      cover.background,
      block.tableCell === true && block.writing === 0 ? (element.tableDecorations ?? []) : [],
      box,
      scale,
      block.fontSize,
    );
    if (indentedLines > 0 && indentPx > 0 && block.floatInset) {
      const cutX = indentPx.toFixed(2);
      const cutY = Math.max(
        0,
        Math.min(block.floatInset.height * scale, indentedLines * fit.lineHeight * scale),
      ).toFixed(2);
      node.style.clipPath = `polygon(${cutX}px 0, 100% 0, 100% 100%, 0 100%, 0 ${cutY}px, ${cutX}px ${cutY}px)`;
      node.dataset.floatCutX = cutX;
      node.dataset.floatCutY = cutY;
      node.dataset.indentedLines = String(indentedLines);
    } else {
      node.style.clipPath = '';
      delete node.dataset.floatCutX;
      delete node.dataset.floatCutY;
      delete node.dataset.indentedLines;
    }
    if (verticalWriting(block)) {
      node.style.height = `${(drawn.width * scale).toFixed(2)}px`;
      node.style.transformOrigin = '0 0';
      node.style.transform = block.writing === 270 ? 'rotate(-90deg)' : 'rotate(90deg)';
    } else {
      node.style.height = `${box.height.toFixed(2)}px`;
      node.style.transform = '';
    }
    const { left, top, width, height, transformOrigin, transform, clipPath } = node.style;
    const patches = element.layout ? sourceEdgePatches(block, painted, drawn, element.layout) : [];
    const scaled = patches.map(({ x, y, width, height }) => ({
      x: x * scale,
      y: y * scale,
      width: width * scale,
      height: height * scale,
    }));
    if (scaled.length > 0) paintedSourceEdges.set(node, scaled);
    else paintedSourceEdges.delete(node);
    cover.background.replaceChildren(
      ...scaled.map((patch) => {
        const strip = document.createElement('div');
        Object.assign(strip.style, {
          position: 'absolute',
          background: PDF_PAPER_COLOR,
          left: `${patch.x - box.x}px`,
          top: `${patch.y - box.y}px`,
          width: `${patch.width}px`,
          height: `${patch.height}px`,
        });
        return strip;
      }),
    );
    Object.assign(cover.background.style, {
      left,
      top,
      width,
      height,
      transformOrigin,
      transform,
      clipPath,
    });
    node.dataset.state = state.state === 'done' ? 'done' : 'running';
    node.dataset.clipped = 'false';
    // The source box, in page units, so a test can check the geometry without re-parsing.
    node.dataset.source = [block.box.x, block.box.y, block.box.width, block.box.height]
      .map((value) => value.toFixed(2))
      .join(',');
    node.setAttribute('lang', this.target);
    node.dir = 'auto';
    cover.lastPaint = {
      fit,
      block,
      translation: state.translation,
      scripts: state.scripts,
      done: state.state === 'done',
      target: this.target,
      scale,
      pageWidth,
      layout: element.layout,
      tableDecorations: element.tableDecorations,
      inkKey,
    };
    if (verticalWriting(block) || state.state !== 'done') return null;
    return { node, fontSize: fit.fontSize * scale, key: inkKey };
  }

  /** Correct canvas/DOM measurement drift in one layout pass instead of clipping the last glyph. */
  private correctCoverInk(covers: readonly CoverInkCheck[]): void {
    const unchecked = covers.filter(
      (cover) => this.inkCorrections.get(cover.node)?.key !== cover.key,
    );
    const measurable = unchecked.filter((cover) => cover.node.clientWidth > 0);
    const minimums = new Map<CoverInkCheck, number>();
    for (const cover of measurable) minimums.set(cover, cover.fontSize * COVER_INK_MIN_SCALE);
    for (let round = 0; round < 3; round += 1) {
      const corrections: { cover: CoverInkCheck; fontSize: number }[] = [];
      for (const cover of measurable) {
        if (coverInkOverflowPx(cover.node) <= 1) continue;
        const ratio = Math.max(
          0.85,
          (cover.node.clientWidth - 1) / Math.max(1, cover.node.scrollWidth),
        );
        const minimum = minimums.get(cover) ?? cover.fontSize;
        const fontSize = Math.max(minimum, cover.fontSize * ratio);
        // Clamping at the floor leaves the size unchanged; stop instead of rewriting it.
        if (fontSize >= cover.fontSize) continue;
        corrections.push({ cover, fontSize });
      }
      if (corrections.length === 0) break;
      for (const correction of corrections) {
        correction.cover.fontSize = correction.fontSize;
        correction.cover.node.style.fontSize = `${correction.fontSize.toFixed(2)}px`;
      }
    }
    for (const cover of measurable) {
      this.inkCorrections.set(cover.node, { key: cover.key, fontSize: cover.fontSize });
    }
  }

  /**
   * A small marker on a source box whose translation did not fit. Opening it shows the full
   * text in a panel; the page itself keeps the original typesetting, so nothing is cut short.
   */
  private paintMarker(element: PageElement, state: BlockState): void {
    let node = element.markers.get(state);
    if (!node) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sakutto-overflow';
      button.dataset.state = state.state === 'failed' ? 'failed' : 'overflow';
      button.setAttribute(
        'aria-label',
        state.state === 'failed' ? this.labels.failed : this.labels.overflowOpen,
      );
      button.textContent = state.state === 'failed' ? '!' : '↗';
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.toggleOverflowNote(element, state, button);
      });
      element.host.append(button);
      element.markers.set(state, button);
      node = button;
    }

    // A block can change from overflow to failed (or back) on a later translation pass.
    // Keep the existing marker's glyph, state and accessible label in sync with that state.
    const failed = state.state === 'failed';
    const dataState = failed ? 'failed' : 'overflow';
    if (node.dataset.state !== dataState) {
      node.dataset.state = dataState;
      node.textContent = failed ? '!' : '↗';
      node.setAttribute('aria-label', failed ? this.labels.failed : this.labels.overflowOpen);
    }

    const scale = this.scale;
    const box = state.block.box;
    // A small neutral chip, not a bright dot: overflow is common on a dense scan and a row of
    // blue circles used to read as annotations the extension had added to the paper.
    const size = 14;
    node.style.left = `${((box.x + box.width) * scale - size / 2).toFixed(2)}px`;
    node.style.top = `${(box.y * scale - size / 2).toFixed(2)}px`;
    node.style.width = `${size.toFixed(2)}px`;
    node.style.height = `${size.toFixed(2)}px`;
    node.setAttribute(
      'aria-expanded',
      this.overflowNote?.state === state && this.overflowNote.element === element
        ? 'true'
        : 'false',
    );
  }

  private toggleOverflowNote(element: PageElement, state: BlockState, marker: HTMLElement): void {
    if (this.overflowNote?.state === state && this.overflowNote.element === element) {
      this.hideOverflowNote();
      return;
    }
    this.hideOverflowNote();
    element.note.hidden = false;
    element.note.textContent =
      state.translation.trim().length > 0 ? state.translation : this.labels.failed;
    const host = element.host.getBoundingClientRect();
    const mark = marker.getBoundingClientRect();
    const width = Math.min(360, Math.max(200, host.width - 24));
    const left = Math.min(
      Math.max(8, mark.left - host.left - 8),
      Math.max(8, host.width - width - 8),
    );
    element.note.style.width = `${width.toFixed(0)}px`;
    element.note.style.left = `${left.toFixed(0)}px`;
    const height = element.note.offsetHeight || 60;
    const below = mark.bottom - host.top + 6;
    const above = mark.top - host.top - height - 6;
    element.note.style.top = `${(below + height < host.height - 8 || above < 8 ? below : above).toFixed(0)}px`;
    this.overflowNote = { element, state };
  }

  private hideOverflowNote(): void {
    if (!this.overflowNote) return;
    this.overflowNote.element.note.hidden = true;
    this.overflowNote = null;
  }

  private closeOverflowNote(event: MouseEvent): void {
    if (!this.overflowNote) return;
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (this.overflowNote.element.note.contains(target)) return;
    if ([...this.overflowNote.element.markers.values()].some((node) => node.contains(target))) {
      return;
    }
    this.hideOverflowNote();
  }

  /**
   * Draws the invisible text a reader can select.
   *
   * One span per source line, positioned where the line sits and set at its own size, so a
   * drag that crosses a line selects the same characters it appears to. The glyphs are
   * transparent rather than hidden: `visibility: hidden` and `display: none` both take a span
   * out of selection entirely, which is the one thing this layer exists for.
   */
  private paintTextLayer(element: PageElement, lines: readonly TextLine[]): void {
    const scale = this.scale;
    const nodes: HTMLElement[] = [];
    for (const line of lines) {
      if (line.text.trim().length === 0) continue;
      const span = document.createElement('span');
      span.textContent = line.text;
      span.style.left = `${(line.box.x * scale).toFixed(2)}px`;
      span.style.top = `${(line.box.y * scale).toFixed(2)}px`;
      span.style.fontSize = `${Math.max(1, line.height * scale).toFixed(2)}px`;
      span.style.lineHeight = `${Math.max(1, line.box.height * scale).toFixed(2)}px`;
      span.style.width = `${Math.max(1, line.box.width * scale).toFixed(2)}px`;
      // A translated page draws its translation over the source, so the selectable text has
      // to be invisible but still laid out. `color: transparent` keeps it selectable.
      nodes.push(span);
    }
    element.text.replaceChildren(...nodes);
  }

  private report(): void {
    const progress = this.session.progress();
    const rates = this.session.ratesNow();
    this.onProgress({
      ...progress,
      parsed: this.parsed.size,
      pages: this.geometries.length,
      emptyPages: this.emptyPages.size,
      tokensPerSecond: rates.tokensPerSecond,
      segmentsPerSecond: rates.segmentsPerSecond,
      keptAsIs: [...this.skippedBlocks.values()].reduce((sum, count) => sum + count, 0),
      overflowed: progress.overflowed,
      failed: progress.failed,
      ocrMs: this.ocrDurations.get(this.focus) ?? null,
      firstVisibleMs: this.firstVisibleTimes.get(this.focus) ?? null,
    });
  }

  /** The measured text of one block, for a caller that wants to check the fit. */
  measureBlock(block: LayoutBlock, text: string, fontSize: number): number {
    return this.measurer.measure(text, fontSize, traitsOf(block), scriptOf(this.target));
  }

  /**
   * What a page currently shows, for a test to check the geometry rather than the pixels.
   *
   * Each entry pairs the box the source text occupied with the box drawn over it, so a test
   * can assert that every block the layout found is covered, and that the text drawn on a
   * block was fitted to the room the block has.
   */
  coverage(page: number): CoverageEntry[] {
    const element = this.pageElements.get(page);
    if (!element) return [];
    const entries: CoverageEntry[] = [];
    for (const state of this.session.pageBlocks(page)) {
      const node = element.covers.get(state)?.text;
      entries.push({
        role: state.block.role,
        state: state.state,
        source: state.block.box,
        sourceText: state.block.text,
        translation: state.translation,
        fontSize: state.block.fontSize,
        fittedSize: state.fit?.fontSize ?? null,
        fits: state.paint && state.fit?.fits === true,
        overflow: state.overflow,
        lines: state.fit
          ? state.fit.fits
            ? state.fit.lines.length
            : state.fit.visibleLines.length
          : 0,
        drawn: node
          ? {
              left: Number.parseFloat(node.style.left),
              top: Number.parseFloat(node.style.top),
              width: Number.parseFloat(node.style.width),
              height: Number.parseFloat(node.style.height),
            }
          : null,
      });
    }
    return entries;
  }

  /** Pages whose text has been parsed so far. */
  parsedPages(): number[] {
    return [...this.parsed].sort((left, right) => left - right);
  }

  /**
   * Brings the whole document up to date before an export.
   *
   * The reader normally parses and translates only what a reader scrolls to. A saved PDF has to
   * contain every page, so the page limit is lifted for the duration of the export and the
   * toolbar keeps receiving the same progress it showed during normal reading. A cancelled or
   * timed-out wait restores the previous limit and leaves the reader usable.
   */
  async prepareExport(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<void> {
    if (this.destroyed) throw new Error('the reader is closed');
    const previousLimit = this.pageLimit;
    const wasVisible = this.visible;
    const deadline = Date.now() + (options.timeoutMs ?? 15 * 60_000);
    this.pageLimit = null;
    this.visible = true;
    try {
      while (!this.destroyed) {
        if (options.signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
        const unfinished = this.parsed.size < this.geometries.length;
        if (!unfinished && this.session.progress().pending === 0) return;
        if (Date.now() > deadline) throw new Error('translation did not finish in time');
        if (this.parsing === null) void this.parseNext();
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error('the reader was closed while exporting');
    } finally {
      this.pageLimit = previousLimit;
      this.visible = wasVisible;
    }
  }

  /**
   * Snapshots what the translated pane paints, for every page, as full-page PNGs.
   *
   * This is the only source of visible text in the exported file: the page bitmap comes from
   * pdf.js, the translated covers come from the reader's own DOM, and both are composited at
   * the same resolution. No second font or second line breaker is involved, so a heading that
   * the viewer shows is in the file and the type keeps the size the reader fitted.
   *
   * The page limit is not consulted here; `prepareExport` must have completed first so every
   * session block has a translation. OCR pages need no special case: their covers came from
   * the same OCR layout the viewer used.
   */
  async exportRasterPages(
    options: { scale?: number | undefined; signal?: AbortSignal | undefined } = {},
  ): Promise<ExportPage[]> {
    if (this.destroyed) throw new Error('the reader is closed');
    const exportScale = Math.max(2, options.scale ?? this.scale);
    // A cover's computed font must be settled before canvas paints its lines.
    if (globalThis.document?.fonts?.ready) await globalThis.document.fonts.ready;
    // Pages parsed while off-screen still paint their covers; refresh once so the snapshot
    // sees the same boxes the reader shows, including late-arriving streaming text.
    this.paint();

    const pages: ExportPage[] = [];
    for (const geometry of this.geometries) {
      if (options.signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
      const element = this.pageElements.get(geometry.index);
      if (!element) continue;
      // Export renders its own bitmap. Don't repopulate off-screen viewer canvases that
      // scrolling deliberately released, including the copies used in two-pane modes.
      if (!element.drawn && this.pageNearViewport(element.host))
        await this.drawPage(geometry.index);

      // Re-render the original at export resolution rather than stretching the on-screen
      // bitmap. Cover geometry is in viewer CSS pixels, so it is scaled by the same factor.
      const page = await this.document.getPage(geometry.index + 1);
      const base = document.createElement('canvas');
      await renderPage(page, exportScale, base, { maxDimension: 4096 }).promise;
      const pixelRatio =
        geometry.width > 0 && base.width > 0 ? base.width / geometry.width : exportScale;
      const paintedText = new Map<HTMLElement, ExportTextLine[]>();
      const stage = rasterizeStage({
        stage: element.translatedStage,
        base,
        pageWidth: geometry.width,
        pageHeight: geometry.height,
        pixelRatio,
        viewerScale: this.scale,
        onTextLine: (cover, line) => {
          const lines = paintedText.get(cover);
          if (lines) lines.push(line);
          else paintedText.set(cover, [line]);
        },
      });
      const image = pngBytesFromDataUrl(stage.toDataURL('image/png'));
      const texts: string[] = [];
      const textLines: ExportTextLine[] = [];
      // Search follows session reading order even if asynchronous painting inserted the
      // covers in another order. Marker-only translations stay searchable at their source.
      for (const state of this.session.pageBlocks(geometry.index)) {
        const text = state.translation.trim();
        if (!text) continue;
        texts.push(text);
        const cover = element.covers.get(state)?.text;
        const lines = (cover && paintedText.get(cover)) || [];
        textLines.push(...lines);
        const remaining = unpaintedSearchText(text, lines);
        if (remaining) {
          const { x, y, height } = state.block.box;
          textLines.push({
            text: remaining,
            x: Math.max(0, x),
            y: Math.min(geometry.height - 0.5, Math.max(1, y + height)),
            size: 1,
          });
        }
      }
      pages.push({
        index: geometry.index,
        width: geometry.width,
        height: geometry.height,
        image,
        texts,
        textLines,
      });
    }
    return pages;
  }

  /** @deprecated Kept for callers of the old snapshot API; use exportRasterPages. */
  async exportPages(scale = 2): Promise<ExportPage[]> {
    return this.exportRasterPages({ scale });
  }
}

/** Keep any clipped suffix searchable without encoding the visible line twice. */
function unpaintedSearchText(text: string, lines: readonly ExportTextLine[]): string {
  if (lines.length === 0) return text;
  const painted = lines
    .map((line) => line.text)
    .join('')
    .replace(/\s/gu, '');
  const full = text.replace(/\s/gu, '');
  if (painted.length >= full.length || !full.startsWith(painted)) return '';
  let length = 0;
  for (const match of text.matchAll(/\S/gu)) {
    if (length === painted.length) return text.slice(match.index);
    length += match[0].length;
  }
  return '';
}

export interface CoverageEntry {
  role: string;
  state: string;
  /** The box the source text occupied, in page points. */
  source: { x: number; y: number; width: number; height: number };
  sourceText: string;
  translation: string;
  fontSize: number;
  fittedSize: number | null;
  fits: boolean | null;
  overflow: boolean;
  lines: number;
  /** The box drawn over it, in rendered pixels; null when the block paints nothing. */
  drawn: { left: number; top: number; width: number; height: number } | null;
}

/** A painted cover pair plus the compact identity of its last paint, for skipping rewrites. */
interface PaintedCover {
  background: HTMLElement;
  text: HTMLElement;
  /**
   * What the last paint drew. `fit`, `block`, `layout` and `tableDecorations` are compared by
   * reference (the session and the parser replace them wholesale, never edit them in place);
   * the rest are the mutable scalars a later chunk, zoom or target change could move.
   */
  lastPaint?: {
    fit: NonNullable<BlockState['fit']>;
    block: LayoutBlock;
    translation: string;
    scripts: BlockState['scripts'];
    /** Only the done/running distinction the cover shows (`data-state`). */
    done: boolean;
    target: string;
    scale: number;
    pageWidth: number;
    layout: PageLayout | undefined;
    tableDecorations: TableDecoration[] | undefined;
    /** The ink-check key this paint used, reused when an unmeasurable cover is retried. */
    inkKey: string;
  };
}

interface PageElement {
  host: HTMLElement;
  originalPane: HTMLElement;
  translatedPane: HTMLElement;
  originalStage: HTMLElement;
  translatedStage: HTMLElement;
  originalCanvas: HTMLCanvasElement;
  canvas: HTMLCanvasElement;
  tableDecorations?: TableDecoration[];
  layout?: PageLayout;
  /** Transparent glyphs a reader can select; the visible text is a canvas or a cover. */
  text: HTMLElement;
  layer: HTMLElement;
  /** Reflowed source/translation pairs, used only in bilingual mode. */
  bilingual: HTMLElement;
  bilingualRows: Map<object, HTMLElement>;
  missing: HTMLElement;
  /** The box a selection's translation is shown in. */
  popover: HTMLElement;
  /** The box a marker's translation is shown in. */
  note: HTMLElement;
  drawn: boolean;
  /** Bumped when a newer draw replaces an in-flight one, so the stale render is ignored. */
  drawGeneration: number;
  renderTask?: { promise: Promise<void>; cancel?: () => void };
  covers: Map<BlockState, PaintedCover>;
  markers: Map<BlockState, HTMLButtonElement>;
}

function copyOriginalCanvas(element: PageElement, compare: boolean): void {
  const target = element.originalCanvas;
  if (!compare) {
    if (target.width !== 0 || target.height !== 0) {
      target.width = 0;
      target.height = 0;
    }
    return;
  }
  const source = element.canvas;
  if (source.width === 0 || source.height === 0) return;
  target.width = source.width;
  target.height = source.height;
  const context = target.getContext('2d');
  if (context && typeof context.drawImage === 'function') context.drawImage(source, 0, 0);
}

function cancelPageDraw(element: PageElement): void {
  element.drawGeneration += 1;
  const task = element.renderTask;
  if (!task) return;
  task.cancel?.();
  delete element.renderTask;
  // pdf.js may still write to the canvas until the cancelled promise settles. Detach it
  // so shrinking the bitmap or starting a new draw cannot race with that write.
  const next = document.createElement('canvas');
  next.className = element.canvas.className;
  next.setAttribute('aria-hidden', 'true');
  element.canvas.replaceWith(next);
  element.canvas = next;
  void task.promise.catch(() => undefined);
}

function isRenderCancelled(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = 'name' in error ? String(error.name) : '';
  return name === 'RenderingCancelledException' || name === 'AbortException';
}

function scriptOf(target: string): 'ja' | 'en' | 'other' {
  if (target === 'ja') return 'ja';
  if (target === 'en') return 'en';
  return 'other';
}
