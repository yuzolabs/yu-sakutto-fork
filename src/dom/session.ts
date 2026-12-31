import { hasTranslatableText } from '@sakutto/core/engine/text/sanitize';
import { estimateTokens } from '@sakutto/core/engine/text/tokens';
import {
  coveredBlocks,
  formatRate,
  outputTokenCount,
  pageRates,
  RATE_HOLD_MS,
  roundProgress,
  type PageRates,
  type ThroughputSample,
} from './throughput';
import { DEFAULT_BATCHING } from '@sakutto/core/engine/text/plan';
import {
  chunkForTranslation,
  chunkPlainTextForTranslation,
  hasSentenceTerminator,
  joinTranslatedSentences,
  sentenceSpans,
} from '@sakutto/core/engine/text/sentences';
import { PriorityQueue } from '@sakutto/core/engine/queue/priority-queue';
import {
  isAbortError,
  isFolderPermissionError,
  isLocalServerError,
  isModelChangedError,
} from '@sakutto/core/engine/errors';
import type {
  EngineKind,
  GlossaryEntry,
  TranslateOptions,
  TranslationChunk,
} from '@sakutto/core/engine/types';
import { glossaryKey, mergeGlossary } from '@sakutto/core/shared/glossary';
import {
  chooseTargetLanguage,
  effectivePageTarget,
  isPlamoOnlyTarget,
  isTargetLanguage,
  type TargetLanguage,
} from '@/shared/languages';
import type { PageCommandName } from '@/shared/messages';
import {
  TRANSLATION_POPUP_SIZE_DEFAULT,
  TRANSLATION_POPUP_WIDTH_AUTO,
  type Formality,
  type PlainTextLineBreakMode,
  type Settings,
  type TranslationPace,
  type TranslationReveal,
} from '@/shared/settings';
import {
  applyPlainTextLineBreaks,
  plainTextSelectionSource,
  plainTextTranslationInput,
  type PlainTextBreakMap,
} from '@/shared/plain-text-line-breaks';
import { canonicalPageLanguage, isAlreadyTargetLanguage, languageOf } from './detect';
import { FrameWindowListener } from './frame-windows';
import { replaceRangeText, replaceSelectionBlocks, selectionBlocks } from './selection-replace';
import {
  collectDocuments,
  collectShadowRoots,
  eachTranslatableBlock,
  focusedEditableField,
  isAriaHiddenLeaf,
  isBlockElement,
  isFrozenInline,
  isIndependentParagraph,
  isOwnUi,
  isScreenReaderOnly,
  isSubSuperscript,
  isTranslationExcluded,
  isTypedTextSelection,
  newRepeatedRowCache,
  resetRepeatedRowCache,
  SELECTION_REPLACE_ATTR,
  type RepeatedRowCache,
} from './blocks';
import { noteLanguageMutation, restoreBlockLanguage, setBlockLanguage } from './block-lang';
import {
  caretAtViewportPoint,
  caretInFocusedElement,
  chooseHoverOriginal,
  hoverOriginalLines,
  paintedTextNodes,
  splitSourceRequestLines,
  translatedLineAtCaret,
  translatesLineByLine,
  type HoverCaret,
  type HoverOriginalChoice,
} from './hover-original';
import type { OverlayLabels } from './overlay';
import { PageOverlay, PAGE_STYLE_ELEMENT_ID } from './overlay';
import {
  INITIAL_PROGRESS_PILL_STATE,
  progressPillText,
  progressPillWakeDelayMs,
  stepProgressPill,
  type PageProgressSurface,
  type ProgressPillState,
} from './progress-pill';
import { githubCommentForBlock, isGitHubCodeFileView, previousCodeRow } from './github-code';
import {
  assessTranslation,
  stripPlaceholderTokens,
  stripPlaceholderTokensNotInSource,
} from './placeholders';
import {
  compactPlaceholders,
  restoreDroppedPieces,
  type PlaceholderWire,
  type WirePiece,
} from './placeholder-wire';
import {
  bandForRect,
  contentKind,
  isHeadingBlock,
  isBodyProse,
  lookaheadScreens,
  translationConcurrencyFor,
  translationPriority,
  type ContentKind,
  type VisibilityBand,
} from './priority';
import {
  applyTranslation,
  LINE_TAG,
  paintPlain,
  removeTranslationUi,
  restoreSegment,
  showBilingual,
  stripLegacyNotes,
} from './render';
import {
  allSlots,
  buildSegment,
  isCurrentGitHubComment,
  placeholderIds,
  visibleOriginal,
  type SegmentModel,
} from './segment';
import { REVEAL_STREAM_AFTER_MS, Revealer, type RevealKind } from './reveal';
import type { SiteAuto, SiteRule } from './sites';
import { isXPostText, shouldPreserveNewlines } from './x-post';

/** The engine packs by the same rule, so a request the page packs is not split up again. */
const PACK_TOKEN_LIMIT = DEFAULT_BATCHING.maxBatchTokens;
const PACK_SEGMENT_TOKENS = DEFAULT_BATCHING.maxSegmentTokens;
/** How many blocks one packed completion may carry. */
const MAX_BATCH_SEGMENTS = 8;
/** Keep visible batches narrower on parallel tiers so viewport lines fan out across slots. */
const MAX_VISIBLE_BATCH_SEGMENTS = 4;
/** Placeholder tags one packed request may carry before the line match gets unreliable. */
const MAX_BATCH_PLACEHOLDERS = 16;
/** How far behind the head of the queue a block may sit and still join its request. */
const PACK_PRIORITY_SLACK = 10;
const SLICE_SIZE = 64;
const SLICE_BUDGET_MS = 8;
const MAX_PAGE_FAILURES = 2;
/**
 * How many viewport blocks stream their tokens before their first sentence ends. Only
 * the first ones need the fast path: they are what a reader meets on arrival, and the
 * first painted word is all the page bench times. Holding the rest to whole sentences
 * keeps the height reservation from shifting a screenful of short labels as tokens
 * grow, which is what drove layout shift above the smooth-mode range.
 */
const FAST_VISIBLE_BLOCKS = 2;
/**
 * How long a fast-path block may keep decoded text back before writing it anyway, and how
 * many characters may pile up before a write. A clause boundary writes sooner than either.
 * The first tokens of a block are never held: first-visible text must not wait for this.
 */
const FAST_FLUSH_MS = 40;
const FAST_FLUSH_CHARS = 96;
/** Keyboard selections settle before inference, so a partial highlight does not occupy the model. */
const SELECTION_SETTLE_MS = 48;
/** A selectionchange that follows pointerup is the same gesture and should not wait out the keyboard delay. */
const POINTER_RELEASE_WINDOW_MS = 80;
/** Selections larger than this bound skip the already-translated check and prefetch. */
const MAX_SELECTION_SCAN_NODES = 512;
/**
 * A block whose source text changes at least CHURN_THRESHOLD times within CHURN_WINDOW_MS
 * (such as a live clock or counter) is treated as a moving widget and muted from retranslation
 * until it stays quiet for CHURN_SETTLE_MS.
 */
const CHURN_WINDOW_MS = 15_000;
const CHURN_THRESHOLD = 3;
const CHURN_SETTLE_MS = 10_000;
/**
 * A page that immediately writes the original source text back after our paint (such as a
 * DOM-owning MutationObserver) triggers a revert within this window, whereas a periodic
 * re-render (e.g. every few seconds) stays outside it and keeps repainting from cache.
 */
const REVERT_WINDOW_MS = 500;
/**
 * Defensive deduplication for duplicate native command delivery. Toggle would otherwise
 * translate and immediately restore, which looks like the shortcut doing nothing.
 */
export const PAGE_SHORTCUT_DEDUP_MS = 200;

/**
 * How many times one block is painted again after the page rebuilt it with its source text.
 * A framework that re-renders a few times while it settles is covered; a page that answers
 * every paint with a rebuild of its own is left showing its text instead of fighting it.
 */
export const MAX_REBUILT_REPAINTS = 5;

const MAX_STORED_COALESCED_RESULTS = 256;

/**
 * True when the reader is typing in a field, where an unassigned Option+letter must type
 * rather than run a page command. Chrome-assigned commands still arrive through onCommand.
 */
function isTypingShortcutTarget(event: KeyboardEvent): boolean {
  const fromEvent = event.target instanceof Element ? event.target : null;
  const doc = event.view?.document ?? fromEvent?.ownerDocument ?? null;
  const field = focusedEditableField(fromEvent) ?? focusedEditableField(doc?.activeElement);
  if (!field) return false;
  return !isOwnUi(field);
}

/**
 * The rate only needs a few observations per second, so the whole page is not re-counted
 * for every finished segment. Each count walks every translated character.
 */
const TOKEN_RECOUNT_MS = 250;

/**
 * Progress is a few visual observations per second too. Hot completion paths only mark it
 * dirty inside this window; user actions, errors and the final idle state publish at once.
 */
const STATE_PUBLISH_MS = 250;

/**
 * The hidden bench payload carries every block trace, so rewriting it for every block is
 * quadratic on a long page. First milestones and the final snapshot are written at once;
 * ordinary completions coalesce into about one snapshot a second.
 */
const PERF_WRITE_MS = 1_000;

export interface PageEngine {
  translate(
    segments: readonly { id: string; text: string }[],
    options: TranslateOptions,
  ): AsyncIterable<TranslationChunk>;
}

/**
 * Limits a page translation to chosen parts of the page, such as the post text on a social
 * site, instead of every block the walker finds.
 *
 * A scoped session reads the language of each block from the block and its own scope root
 * only. The `<html lang>` of such a page names the site's interface language, not the
 * language of the text inside the scope, so it must not mark a scoped block as already
 * translated. For the same reason a scoped translation never rewrites `<html lang>`.
 */
export interface SessionScope {
  /** Short name reported in the page state, so the popup can label the run. */
  readonly name: string;
  /**
   * The elements to translate inside one document or open shadow root. Only the outermost
   * root of a nested pair should be returned; blocks inside it are found by the walker.
   */
  roots(container: Document | ShadowRoot): Iterable<Element>;
  /**
   * True when a mutation on this node can add, remove, or change text inside a root: the node
   * is inside a root, is one, or contains one. Mutations anywhere else are ignored, so a busy
   * page does not rescan for every counter or timestamp it updates.
   */
  touches(node: Node): boolean;
}

export interface SessionPreferences {
  targetLanguage: string;
  targetExplicit: boolean;
  form: Formality;
  display: 'replace' | 'bilingual';
  githubCodeCommentsOnly?: boolean;
  /** Percent text size for the hover, selection, and status popups. */
  popupSize?: number;
  /** Selection popup width in em at 100% scale; `0` or missing means automatic width. */
  popupWidth?: number;
  /** False hides normal page progress; action and error states still use the bar. */
  showPageBar?: boolean;
  /** Shows the original-text tooltip on hover in replace view; missing means off. */
  showOriginalOnHover?: boolean;
  /** Show a selection translation over the highlighted text instead of in the popup. */
  selectionReplace?: boolean;
  /** How source line breaks are reflected in a selection translation. Missing means `none`. */
  plainTextLineBreaks?: PlainTextLineBreakMode;
  /** How a finished page block appears in replace mode. Missing means `stream`. */
  reveal?: TranslationReveal;
  auto: SiteAuto;
  host: string;
  context: boolean;
  tier: 'g' | 'c8' | 'c4' | 'c1' | null;
  pace: TranslationPace;
  engineSource?: 'in-browser' | 'local-server';
  localServerParallel?: number;
  glossary?: readonly GlossaryEntry[];
}

export interface PageViewState {
  active: boolean;
  display: 'replace' | 'bilingual';
  engine: EngineKind | null;
  pending: number;
  done: number;
  total: number;
  host: string;
  auto: SiteAuto;
  targetLanguage: string;
  pageLanguage: string | null;
  targetAdjusted: boolean;
  sameLanguage: boolean;
  tokensPerSecond: number | null;
  segmentsPerSecond: number | null;
  lastTokensPerSecond?: number | null;
  lastSegmentsPerSecond?: number | null;
  /** Visible prose the page had when translation started that never got a translation. */
  skipped: number;
  /** `page` for a whole-page run, otherwise the name of the scope the session is limited to. */
  scope: string;
  paused: boolean;
}

type LiveState = 'idle' | 'deferred' | 'queued' | 'running' | 'done';
type LiveRole = 'page' | 'selection';

interface SelectionBlockInput {
  source: string;
  pieces: string[];
  breakMap: PlainTextBreakMap | null;
}

interface Live {
  id: string;
  role: LiveRole;
  model: SegmentModel | null;
  source: string;
  plain: string;
  placeholder: boolean;
  flatten: boolean;
  attempts: number;
  failures: number;
  heading: boolean;
  /** The block is too large or too structured to share a completion with another block. */
  solo: boolean;
  kind: ContentKind;
  /** Body copy (or a heading) when the block was first seen, before any paint. */
  bodyProse: boolean;
  lang: string | null;
  index: number;
  band: VisibilityBand;
  state: LiveState;
  translation: string;
  engine: EngineKind | null;
  created: Text[];
  originalChildren: ChildNode[];
  partText: string[];
  partFinal: boolean[];
  partError: boolean[];
  rect: DOMRect | null;
  batchToken: number;
  /** Times the page rebuilt this block with its source text and the translation was put back. */
  rebuilds: number;
  /** The scope root a scoped block was found in; language detection stays inside it. */
  scopeRoot?: Element;
  /** When the running request sent this block's first text, or null before that. */
  firstPieceAt: number | null;
  /** Unfinished text of this block has been written to the page. */
  streamed: boolean;
  /**
   * Highest text of each piece already written to the page in sentence reveal mode.
   * Indexed by piece, so a restart of one piece cannot erase sentences from another.
   */
  sentenceShownParts?: string[];
  /**
   * A retry dropped the high-water marks of sentences that are still on the page. They
   * belong to the abandoned attempt, not to the one that is streaming now.
   */
  abandonedShown?: boolean;
  /**
   * Incremented when an attempt is abandoned or discarded, so a deferred write queued in
   * `Revealer` by the old attempt cannot paint over the page or clear `abandonedShown`.
   */
  paintAttempt?: number;
  /**
   * Paint generation that wrote this block's first decoded chunk. A display switch
   * invalidates that generation, so a later queued paint cannot write another partial
   * first chunk after resetLive() cleared the shown mark.
   */
  firstChunkGeneration?: number;
  /** When the fast path last flushed partial text of this block. */
  fastFlushAt?: number;
  /** Length of the partial text at that flush, for the character budget. */
  fastFlushLength?: number;
  /** Timer that re-paints a held fast-path write when its time budget expires. */
  fastFlushTimer?: ReturnType<typeof setTimeout> | undefined;
  /** Per-block milestones for the bench's request-order trace (absolute `performance.now`). */
  traceRequestedAt?: number;
  traceTokenAt?: number;
  traceWriteAt?: number;
  /** When the text of this block last grew. */
  lastPieceAt: number;
  /** How many characters of source each piece of the running request has. */
  partSource: number[];
  /**
   * Whether each piece is translated by itself. A short one can share a request with other
   * lines, and such a request says it is finished only when all of its lines are.
   */
  partAlone: boolean[];
  /** Selection only: the range snapshot the reader highlighted, kept for in-place display. */
  range?: Range | null;
  /** Selection only: normalized source, its model input, and the break map. */
  plainSource?: string;
  plainBreakMap?: PlainTextBreakMap;
  selectionBlockInputs?: SelectionBlockInput[];
  selectionBlockTranslations?: string[];
  /** Page only: line-by-line X bodies. One entry per request piece, in part order. */
  linePieces?: { lineBreak: string }[];
  /** The request form of `source`, kept with the source it was made from. */
  wire?: { source: string; codec: PlaceholderWire | null };
  /** Engine-facing output of each piece as the model wrote it, before its tags are restored. */
  partOutput?: string[];
  /** When this block's final translation was last written to the DOM. */
  lastPaintedAt?: number;
  /** Consecutive quick reverts back to `source` right after painting. */
  quickReverts?: number;
  /** True when the page repeatedly overwrote our translation with the source text. */
  reverted?: boolean;
}

type CoalescedResult = Pick<
  Live,
  | 'partOutput'
  | 'partFinal'
  | 'partError'
  | 'engine'
  | 'firstPieceAt'
  | 'lastPieceAt'
  | 'traceRequestedAt'
  | 'traceTokenAt'
>;

interface InflightBatch {
  controller: AbortController;
  /** Owners plus duplicate blocks that share an owner's request. */
  items: Live[];
  /** Blocks whose pieces are actually sent to the engine, in packed request order. */
  owners: Live[];
  /** Duplicate blocks receiving each owner's chunks without a request of their own. */
  mirrors: Map<Live, Set<Live>>;
  priority: number;
  settled: boolean;
  /** The engine has sent this batch's first chunk, so the model is already decoding it. */
  streaming: boolean;
}

export interface PageSelectionSnapshot {
  text: string;
  rect: DOMRect;
  /** A snapshot of the range, when there is one. Callers must re-check that it is still connected. */
  range?: Range | null;
}

/**
 * One line of the `sakutto-perf` per-block timeline. `benchId` is only present on
 * fixtures that carry `data-bench-id`; it lets the page bench line up the engine's
 * request order with the block the recorder watched. Times are relative to `startedAt`.
 */
export interface BlockPerfEntry {
  id: string;
  benchId: string | null;
  tag: string;
  index: number;
  kind: ContentKind;
  band: VisibilityBand;
  heading: boolean;
  fast: boolean;
  priority: number;
  requestMs: number | null;
  tokenMs: number | null;
  writeMs: number | null;
}

type PageSelection = PageSelectionSnapshot & { range: Range | null };

const selectionRangeText = new WeakMap<Range, string>();

/** Capture a document selection now; later awaits must not depend on it still existing. */
export function capturePageSelection(
  doc: Document,
  isOwnUi: (node: Node) => boolean = () => false,
): PageSelectionSnapshot | null {
  const selection = readPageSelection(doc, isOwnUi);
  return selection && { text: selection.text, rect: selection.rect, range: selection.range };
}

function isSelectionReplaceNode(node: Node | null): boolean {
  if (node === null) return false;
  const element = node instanceof Element ? node : node.parentElement;
  return element !== null && element.closest(`[${SELECTION_REPLACE_ATTR}]`) !== null;
}

function rangeTouchesSelectionReplace(current: Document, range: Range): boolean {
  for (const holder of current.querySelectorAll(`[${SELECTION_REPLACE_ATTR}]`)) {
    if (range.intersectsNode(holder)) return true;
  }
  return false;
}

function readPageSelection(doc: Document, isOwnUi: (node: Node) => boolean): PageSelection | null {
  for (const current of collectDocuments(doc)) {
    const selection = current.getSelection?.() ?? current.defaultView?.getSelection() ?? null;
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) continue;
    const text = selection.toString().trim();
    if (text.length === 0 || !hasTranslatableText(text)) continue;
    if (
      isSelectionReplaceNode(selection.anchorNode) ||
      isSelectionReplaceNode(selection.focusNode) ||
      (selection.anchorNode !== null && isOwnUi(selection.anchorNode)) ||
      (selection.focusNode !== null && isOwnUi(selection.focusNode))
    ) {
      continue;
    }
    // A field the reader is typing in reports its value as the document selection.
    if (isTypedTextSelection(current.activeElement, text)) continue;
    let range: Range;
    try {
      range = selection.getRangeAt(0);
    } catch {
      continue;
    }
    if (rangeTouchesSelectionReplace(current, range)) continue;
    const snapshot = selection.rangeCount === 1 ? range.cloneRange() : null;
    if (snapshot) selectionRangeText.set(snapshot, snapshot.toString());
    return {
      text,
      rect: selectionViewportRect(range, current, doc),
      range: snapshot,
    };
  }
  return null;
}

/** The frozen range still covers the text the translation was requested for. */
function matchesSelectionSource(range: Range, source: string): boolean {
  // Selection.toString() can insert paragraph breaks that Range.toString() does not.
  const original = selectionRangeText.get(range);
  if (original !== undefined) return range.toString() === original;
  const normalize = (text: string): string => text.replace(/\s+/gu, ' ').trim();
  return normalize(range.toString()) === normalize(source);
}

export interface PageSessionOptions {
  engine: PageEngine;
  labels: OverlayLabels;
  preferences: SessionPreferences;
  scheduleFrame?: (callback: (time?: number) => void) => void;
  debounceMs?: number;
  onSitePatch?: (patch: {
    display?: 'replace' | 'bilingual';
    targetLanguage?: TargetLanguage;
    auto?: SiteAuto;
  }) => void | Promise<void>;
  /** Resolves true only after this site already has host access. */
  onGrantSite?: () => boolean | Promise<boolean>;
  /** True for the key the reader bound to the selection command. */
  selectionKey?: (event: KeyboardEvent) => boolean;
  /** Page translate / restore, used only under the all-sites grant when unassigned. */
  pageKey?: (event: KeyboardEvent) => boolean;
  /** Bilingual toggle, used only under the all-sites grant when unassigned. */
  bilingualKey?: (event: KeyboardEvent) => boolean;
  /**
   * Runs page commands from in-page shortcuts with the same gating and deduplication as
   * `commands.onCommand`. Without this, Alt+A and a Chrome command can both call `handle`.
   */
  onPageCommand?: (command: PageCommandName) => void;
  /** Saves a width chosen by dragging or keyboard, in em at 100% text scale. */
  onPopupWidth?: (widthEm: number) => void | Promise<void>;
  /** Persists the reader closing the page bar. The session hides it immediately. */
  onBarDismiss?: () => void | Promise<void>;
  /** True only while the shared folder grant actually needs the reader to act. */
  folderGrantUiActive?: boolean;
  /** Opens the toolbar popup or a top-level grant window from the in-page hint. */
  onFolderEnable?: () => void;
  /** Limits page translation to part of the page. Missing or null translates the whole page. */
  scope?: SessionScope | null;
  progressSurface?: PageProgressSurface;
}

export function preferencesFor(
  settings: Settings,
  rule: SiteRule,
  host: string,
): SessionPreferences {
  const glossary = mergeGlossary(settings.glossary, rule.glossary);
  return {
    targetLanguage: effectivePageTarget(settings.targetLanguage, rule.targetLanguage),
    // The saved global language is the reader's choice. A site language is only an
    // override when the site rule actually stores one, never because the page matched.
    targetExplicit: true,
    form: settings.form,
    display: rule.display ?? settings.display,
    githubCodeCommentsOnly: settings.githubCodeCommentsOnly,
    popupSize: settings.translationPopupSize,
    popupWidth: settings.translationPopupWidth,
    showPageBar: settings.showPageBar,
    showOriginalOnHover: settings.showOriginalOnHover,
    selectionReplace: settings.selectionReplace,
    plainTextLineBreaks: settings.plainTextLineBreaks,
    reveal: settings.translationReveal,
    auto: rule.auto,
    host,
    context: false,
    tier: null,
    pace: settings.pace,
    engineSource: settings.engineSource,
    localServerParallel: settings.localServerParallel,
    ...(glossary.length > 0 ? { glossary } : {}),
  };
}

export class PageSession {
  private readonly engine: PageEngine;
  private readonly overlay: PageOverlay;
  private readonly scheduleFrame: (callback: (time?: number) => void) => void;
  private readonly debounceMs: number;
  private readonly onSitePatch: PageSessionOptions['onSitePatch'];
  private readonly onGrantSite: PageSessionOptions['onGrantSite'];
  private readonly onPopupWidth: PageSessionOptions['onPopupWidth'];
  private readonly onBarDismiss: PageSessionOptions['onBarDismiss'];
  private readonly selectionKey: ((event: KeyboardEvent) => boolean) | undefined;
  private readonly pageKey: ((event: KeyboardEvent) => boolean) | undefined;
  private readonly bilingualKey: ((event: KeyboardEvent) => boolean) | undefined;
  private readonly onPageCommand: ((command: PageCommandName) => void) | undefined;
  private readonly keyWindows = new FrameWindowListener('keydown', (event) => {
    this.onKeyDown(event);
  });
  private grantPending = false;
  /** A primed paragraph already has a job; keep far batches back until the scan catches up. */
  private primedParagraph: Element | null = null;
  private eagerOnce = true;
  /** The first visible heading of a run has already been given its immediate solo request. */
  private visibleHeadingStarted = false;
  /** The first visible non-heading prose block of a run has already started on its own. */
  private visibleProseStarted = false;
  private lastRateAt = 0;
  private tokenCountAt = 0;
  private throughputSamples: ThroughputSample[] = [];
  private heldRates: PageRates = { tokensPerSecond: null, segmentsPerSecond: null };
  private heldTokensAt = 0;
  private heldSegmentsAt = 0;
  private readonly queue = new PriorityQueue<Live>();
  private readonly live = new Map<string, Live>();
  private readonly liveByBlock = new Map<Element, Live>();
  private readonly idleWaiters: Array<() => void> = [];
  /** Clear/forget report the reveal as settled before their replacement work is queued. */
  private revealChanging = 0;
  private revealSettled = false;
  // An idle observation made while a reveal change is in progress is re-evaluated
  // when the change finishes: the new work is not registered yet in that window.
  private idleDeferred = false;
  private prefs: SessionPreferences;
  private labels: OverlayLabels;
  private scope: SessionScope | null;
  private progressSurface: PageProgressSurface;
  private pillState: ProgressPillState = INITIAL_PROGRESS_PILL_STATE;
  private pillTimer: ReturnType<typeof setTimeout> | null = null;
  private detectedLanguage: string | null = null;
  private disposed = false;
  private active = false;
  /** Tab hidden — stop scheduling until visible again. */
  private paused = false;
  /** Reader-requested pause mid-translation. */
  private userPaused = false;
  private pendingScans = 0;
  private initialScanComplete = false;
  private scanChain: Promise<void> = Promise.resolve();
  private running = 0;
  private nextId = 0;
  private nextBatchToken = 0;
  private pageController: AbortController | null = null;
  private readonly inflightBatches = new Set<InflightBatch>();
  /** Current dedupe key of each page block that can lead or share a duplicate request. */
  private readonly coalesceKeys = new Map<Live, string>();
  /** The queued, running, or completed block whose request represents a dedupe key. */
  private readonly coalesceLeaders = new Map<string, Live>();
  /** Duplicate blocks waiting for a queued leader. Running duplicates live in InflightBatch. */
  private readonly coalesceQueuedFollowers = new Map<Live, Set<Live>>();
  private readonly coalesceLeaderOf = new Map<Live, Live>();
  /** Finished scoped wire results by dedupe key, outliving the DOM block that produced them. */
  private readonly storedCoalesced = new Map<string, CoalescedResult>();
  private selection: Live | null = null;
  /** True while the selection popover is the thing the user is looking at. */
  private selectionShown = false;
  /** Undo for a selection that was shown in place instead of in the popup. */
  private selectionRestore: (() => void) | null = null;
  /** Quiet on hosts the reader turned Sakutto off for, until an explicit action arrives. */
  private selectionOffersSuppressed = false;
  private selectionTimer: ReturnType<typeof setTimeout> | null = null;
  private pointerDown = false;
  private pointerReleasedAt = 0;
  /**
   * The line-by-line block whose original the hover tooltip shows, and the line it shows
   * (null: the whole text). Set only while the tooltip is up, so moving the pointer inside
   * the block can follow it from line to line.
   */
  private hoverLine: { block: Element; line: number | null } | null = null;
  /** The newest pointer position over that block, read once on the next frame. */
  private hoverMovePoint: { x: number; y: number } | null = null;
  private hoverMoveQueued = false;
  private navigating = false;
  private targetAdjusted = false;
  private readonly observedRoots = new Map<Node, MutationObserver>();
  private readonly visibilities = new Map<Document, IntersectionObserver>();
  private readonly pointerRoots = new Set<Document | ShadowRoot>();
  private readonly frameLoads = new Map<HTMLIFrameElement, () => void>();
  /**
   * One weak load watcher per session, swapped onto a frame when it leaves the
   * page so its load still reaches us wherever it is reinserted — even a new
   * shadow root no observer watches yet, or while inactive. It holds only a
   * WeakRef to the session, so neither side retains the other; once the
   * session is gone the watcher removes itself on the next load.
   */
  private readonly detachedFrameLoad = PageSession.makeDetachedFrameLoad(new WeakRef(this));
  private readonly expected = new WeakMap<Text, string>();
  /**
   * Blocks the last scan found but could not turn into a translation job. Only a block
   * that owns prose of its own counts: a layout container whose text lives in nested
   * blocks is covered by those blocks, and counting it would make every page look partial.
   */
  private readonly skippedBlocks = new Map<Element, string>();
  /** Timestamps of recent source-changing mutations per block element, for churn detection. */
  private readonly blockChanges = new WeakMap<Element, number[]>();
  /** Live-updating blocks muted from retranslation until they stay quiet, mapped to their timer. */
  private readonly churningBlocks = new Map<Element, ReturnType<typeof setTimeout>>();
  /** Finalized blocks written in the current `editDom` turn, checked for immediate page reverts. */
  private readonly recentlyWritten = new Set<Live>();
  private applying = 0;
  /**
   * Monotonic count of page text writes, bumped only by write(). Attribute-only
   * claims do not bump it; scans snapshot it to spot synchronous paints.
   */
  private pageTextWrites = 0;
  /** Set when a local-server request fails, so the bar can keep the Settings hint. */
  private serverFault = false;
  private folderPermissionFault = false;
  /** Set when the active model is deleted, so the bar stops counting unfinished work. */
  private modelMissingFault = false;
  private folderGrantUiActive: boolean;
  private readonly onFolderEnable: (() => void) | undefined;
  private selectionGrantTimer: ReturnType<typeof setTimeout> | null = null;
  private historyUnpatch: (() => void) | null = null;
  private scanTimer: ReturnType<typeof setTimeout> | null = null;
  private direction: 'down' | 'up' = 'down';
  private lastScroll = 0;
  private dirty = new Set<Live>();
  private readonly revealer: Revealer;
  /** The finished text each block shows, so that writing it again is not shown as a change. */
  private readonly shown = new WeakMap<Element, string>();
  /** How long translations on this page have been for their source; null before the first. */
  private outputRatio: number | null = null;
  /** Characters of translation one request gets in a millisecond; null before the first. */
  private pace: number | null = null;
  /** Lines that were finished before their request ended, with the request they were in. */
  private readonly endedEarly = new WeakMap<Live, number>();
  /** The block the latest piece of text was for, and when it came. */
  private pieceFor: Live | null = null;
  private pieceAt = 0;
  /** When text last came for another block than the one the latest piece was for. */
  private otherPieceAt = 0;
  private frameQueued = false;
  private paintGeneration = 0;
  private startedAt = 0;
  /** When the first engine request of this run was sent. */
  private firstRequestAt: number | null = null;
  /** When the first decoded token of this run arrived from the engine. */
  private firstTokenAt: number | null = null;
  /** When translated text was first written into a page block in this run. */
  private firstDomWriteAt: number | null = null;
  private firstTextAt: number | null = null;
  private samples: { id: string; ms: number }[] = [];
  private perf: HTMLElement | null = null;
  private statePublishAt = 0;
  private statePublishTimer: ReturnType<typeof setTimeout> | null = null;
  private progressDirty = true;
  private idlePublished = false;
  private perfDirty = false;
  private perfWriteAt = 0;
  private perfWriteTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Scheduling counters for the page bench. They describe how the page drove the engine
   * — batches and pieces — which is the only part of a run a mock translator can still
   * measure, and the part a software-side speed change actually moves.
   */
  private work = { batches: 0, pieces: 0, engineMs: 0 };
  private readonly onVisibility: () => void;
  private readonly onScroll: () => void;
  private readonly onPageHide: () => void;
  private readonly onPageShow: (event: PageTransitionEvent) => void;
  private readonly onPopState: () => void;
  private readonly onPointerOver: (event: Event) => void;
  private readonly onPointerOut: (event: Event) => void;
  private readonly onPointerMove: (event: Event) => void;
  private readonly onPointerDown: (event: Event) => void;
  private readonly onKeyDown: (event: Event) => void;
  private readonly onFocusIn: (event: Event) => void;
  private readonly onFocusOut: (event: Event) => void;
  private readonly onResize: () => void;
  private readonly onSelectionChange: () => void;
  private readonly onPointerUp: () => void;
  private lastShortcutCommand: 'toggle' | 'bilingual' | 'selection' | null = null;
  private lastShortcutAt = 0;

  constructor(
    private readonly doc: Document,
    options: PageSessionOptions,
  ) {
    this.engine = options.engine;
    this.labels = options.labels;
    this.prefs = options.preferences;
    this.debounceMs = options.debounceMs ?? 120;
    this.onSitePatch = options.onSitePatch;
    this.onGrantSite = options.onGrantSite;
    this.onPopupWidth = options.onPopupWidth;
    this.onBarDismiss = options.onBarDismiss;
    this.selectionKey = options.selectionKey;
    this.pageKey = options.pageKey;
    this.bilingualKey = options.bilingualKey;
    this.onPageCommand = options.onPageCommand;
    this.folderGrantUiActive = options.folderGrantUiActive === true;
    this.onFolderEnable = options.onFolderEnable;
    this.scope = options.scope ?? null;
    this.progressSurface = options.progressSurface ?? 'bar';
    this.scheduleFrame =
      options.scheduleFrame ??
      ((callback) => {
        const view = this.doc.defaultView;
        if (view) view.requestAnimationFrame((time) => callback(time));
        else callback();
      });
    this.overlay = new PageOverlay(doc, options.labels);
    this.revealer = new Revealer(doc, {
      now: () => performance.now(),
      frame: (callback) => this.scheduleFrame(callback),
      later: (ms, callback) => {
        (this.doc.defaultView ?? globalThis).setTimeout(callback, ms);
      },
      settled: () => {
        this.noteProgressDirty();
        if (this.active) this.publishState('progress');
        if (this.revealChanging > 0) {
          this.revealSettled = true;
          return;
        }
        this.resolveIdle();
      },
    });
    this.overlay.setPopupTextScale(this.prefs.popupSize ?? TRANSLATION_POPUP_SIZE_DEFAULT);
    this.overlay.setPopupWidth(this.prefs.popupWidth ?? TRANSLATION_POPUP_WIDTH_AUTO);
    this.overlay.setOnPopupWidth((width) => {
      this.prefs = { ...this.prefs, popupWidth: width };
      void this.onPopupWidth?.(width);
    });
    this.overlay.setOnClose(() => this.dismissSelection());
    this.overlay.setOnSelectionIcon(() => this.activateSelectionIcon());
    this.overlay.setOnBarClose(() => this.dismissBar());
    this.overlay.setBarActions({
      onOriginal: () => {
        this.restore();
      },
      onAlways: () => {
        void this.rememberAlways();
      },
      onPause: () => this.pauseTranslation(),
      onResume: () => this.resumeTranslation(),
    });

    this.onVisibility = () => {
      if (this.doc.hidden) {
        this.paused = true;
        this.pointerDown = false;
        // A completion the model is decoding runs to its end even when aborted, so the
        // batch it belongs to finishes and paints. Batches still waiting give the engine back.
        // Hidden before the first chunk (still prefilling) aborts the batch and discards
        // that completion's output.
        this.abortBatches((batch) => !batch.streaming, true);
        return;
      }
      this.paused = false;
      if (this.active) this.pump();
    };
    this.onScroll = () => {
      this.hideHoverOriginal();
      this.followSelection();
      const top = this.doc.defaultView?.scrollY ?? 0;
      const next = top >= this.lastScroll ? 'down' : 'up';
      this.lastScroll = top;
      if (next === this.direction) return;
      this.direction = next;
      this.bindVisibility();
    };
    this.onPageHide = () => {
      if (this.disposed) return;
      this.stopForNavigation();
    };
    this.onPageShow = (event: PageTransitionEvent) => {
      if (this.disposed || !event.persisted) return;
      this.navigating = false;
      if (!this.doc.hidden) this.paused = false;
      if (!this.active) return;
      this.pageController = new AbortController();
      this.resumeAfterNavigation();
    };
    this.onPopState = () => {
      if (!this.active) return;
      this.invalidatePaints();
      this.abortRunning(true);
      this.scheduleScan();
    };
    this.onPointerOver = (event) => this.showHover(event);
    this.onPointerOut = (event) => this.hideHover(event);
    this.onPointerMove = (event) => {
      // Only a line-by-line block's tooltip follows the pointer, and only while the pointer is
      // over that block: the tooltip of a focused link stays where it was shown as long as the
      // pointer is elsewhere. The caret hit test lays the page out, so it runs at most once a
      // frame, with the newest position.
      if (!this.hoverLine || !(event instanceof PointerEvent)) return;
      if (blockFromEvent(event) !== this.hoverLine.block) return;
      this.hoverMovePoint = { x: event.clientX, y: event.clientY };
      if (this.hoverMoveQueued) return;
      this.hoverMoveQueued = true;
      this.scheduleFrame(() => {
        this.hoverMoveQueued = false;
        this.followHoverLine();
      });
    };
    this.onPointerDown = (event) => {
      if (event instanceof MouseEvent && event.button !== 0) return;
      const target = event.target;
      if (target instanceof Node && this.overlay.contains(target)) return;
      this.pointerDown = true;
      this.clearSelectionOffer();
      this.hideHoverOriginal();
      this.dismissSelection();
    };
    this.onPointerUp = () => {
      this.pointerDown = false;
      this.pointerReleasedAt = performance.now();
      this.scheduleSelectionOffer(0);
    };
    this.onSelectionChange = () => {
      if (this.pointerDown) return;
      if (this.applying > 0) {
        this.scheduleSelectionOffer(SELECTION_SETTLE_MS);
        return;
      }
      const justReleased = performance.now() - this.pointerReleasedAt < POINTER_RELEASE_WINDOW_MS;
      this.scheduleSelectionOffer(justReleased ? 0 : SELECTION_SETTLE_MS);
    };
    this.onKeyDown = (event) => {
      if (!(event instanceof KeyboardEvent) || event.repeat || event.isComposing) return;
      if (event.key === 'Escape') {
        this.hideHoverOriginal();
        if (!this.selection && !this.overlay.selectionIconVisible()) return;
        event.preventDefault();
        event.stopPropagation();
        this.dismissSelection();
        return;
      }
      // In-page fallback (unassigned commands): skip when a field is focused so Option+letter
      // can type. Chrome-assigned commands still run via onCommand inside fields.
      if (this.pageKey?.(event)) {
        if (isTypingShortcutTarget(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (this.onPageCommand) this.onPageCommand('toggle');
        else void this.handle('toggle');
        return;
      }
      if (this.bilingualKey?.(event)) {
        if (isTypingShortcutTarget(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (this.onPageCommand) this.onPageCommand('bilingual');
        else void this.handle('bilingual');
        return;
      }
      if (!this.selectionKey?.(event)) return;
      if (isTypingShortcutTarget(event)) return;
      const selected = this.readSelection();
      if (!selected) return;
      event.preventDefault();
      event.stopPropagation();
      if (this.onPageCommand) this.onPageCommand('selection');
      else this.translateSelection(selected.text, selected.rect, true, selected.range);
    };
    this.onFocusIn = (event) => this.showHover(event);
    this.onFocusOut = (event) => this.hideHover(event);
    this.onResize = () => {
      this.followSelection();
      this.bindVisibility();
    };

    this.doc.addEventListener('visibilitychange', this.onVisibility);
    this.doc.addEventListener('scroll', this.onScroll, { capture: true, passive: true });
    this.doc.defaultView?.addEventListener('scroll', this.onScroll, { passive: true });
    this.doc.defaultView?.addEventListener('pagehide', this.onPageHide);
    this.doc.defaultView?.addEventListener('pageshow', this.onPageShow);
    this.doc.defaultView?.addEventListener('popstate', this.onPopState);
    this.doc.defaultView?.addEventListener('resize', this.onResize);
    this.bindHistory();
    this.bindObservers();
  }

  setDetectedLanguage(language: string | null): void {
    this.detectedLanguage = language;
  }

  /**
   * Switches between a whole-page run and a scoped one. A running translation is put back
   * first, because the blocks it holds were chosen under the previous scope; the caller
   * decides whether to start again.
   */
  setScope(scope: SessionScope | null): void {
    if (scope === this.scope) return;
    if (this.active) this.restore();
    this.scope = scope;
  }

  scopeName(): string {
    return this.scope?.name ?? 'page';
  }

  /** True while a page translation runs (scoped or whole page). */
  isActive(): boolean {
    return this.active;
  }

  setProgressSurface(surface: PageProgressSurface): void {
    if (this.progressSurface === surface) return;
    this.progressSurface = surface;
    this.resetPill();
    this.overlay.hideBar();
    if (this.active) this.publishState();
  }

  private resetPill(): void {
    this.clearPillTimer();
    this.pillState = INITIAL_PROGRESS_PILL_STATE;
    this.overlay.hidePill();
  }

  private clearPillTimer(): void {
    if (this.pillTimer === null) return;
    (this.doc.defaultView ?? globalThis).clearTimeout(this.pillTimer);
    this.pillTimer = null;
  }

  /**
   * Looks for new or changed blocks soon. For a caller that changed the page itself, such as
   * by pressing a control that swaps text in place: a mutation that lands in the same batch
   * as one of this session's own paints is ignored, so it may not trigger a scan on its own.
   */
  rescan(): void {
    if (!this.active) return;
    this.scheduleScan();
  }

  setLabels(labels: OverlayLabels): void {
    const changed = labels !== this.labels;
    this.labels = labels;
    this.overlay.setLabels(labels);
    // The bar text is built from the labels, so a running page shows the new wording now.
    if (changed && this.active) this.publishState();
  }

  /** Called when the engine status says whether the shared folder grant needs action. */
  setFolderGrantUiActive(active: boolean): void {
    if (this.folderGrantUiActive === active) return;
    this.folderGrantUiActive = active;
    if (active) {
      this.publishState();
      return;
    }
    this.folderPermissionFault = false;
    if (this.selectionGrantTimer !== null) {
      clearTimeout(this.selectionGrantTimer);
      this.selectionGrantTimer = null;
    }
    this.overlay.hideFolderEnable();
    this.publishState();
  }

  setPreferences(next: SessionPreferences): void {
    const previous = this.prefs;
    const wasEco = this.isReaderScopedEco();
    const tier = next.tier ?? previous.tier;
    this.prefs = { ...next, tier };
    if (this.active && wasEco !== this.isReaderScopedEco()) {
      this.reprioritize();
    }
    if (
      lookaheadScreens(previous.tier, previous.pace, previous.engineSource) !==
      lookaheadScreens(tier, this.prefs.pace, this.prefs.engineSource)
    ) {
      this.bindVisibility();
    }
    if (next.display !== previous.display) this.repaintAll();
    else if (next.reveal !== previous.reveal) this.revealer.flush();
    const hoverWasAllowed =
      previous.display === 'bilingual' || previous.showOriginalOnHover === true;
    const hoverAllowed = next.display === 'bilingual' || next.showOriginalOnHover === true;
    if (hoverWasAllowed && !hoverAllowed) this.overlay.hideOriginal();
    if (
      (next.popupSize ?? TRANSLATION_POPUP_SIZE_DEFAULT) !==
      (previous.popupSize ?? TRANSLATION_POPUP_SIZE_DEFAULT)
    ) {
      this.overlay.setPopupTextScale(this.prefs.popupSize ?? TRANSLATION_POPUP_SIZE_DEFAULT);
    }
    if (
      (next.popupWidth ?? TRANSLATION_POPUP_WIDTH_AUTO) !==
      (previous.popupWidth ?? TRANSLATION_POPUP_WIDTH_AUTO)
    ) {
      this.overlay.setPopupWidth(this.prefs.popupWidth ?? TRANSLATION_POPUP_WIDTH_AUTO);
    }
    if (next.auto !== previous.auto && this.active) this.publishState();
    if ((next.showPageBar !== false) !== (previous.showPageBar !== false) && this.active) {
      this.publishState();
    }
    if (
      this.active &&
      (next.githubCodeCommentsOnly ?? true) !== (previous.githubCodeCommentsOnly ?? true) &&
      isGitHubCodeFileView(this.doc)
    ) {
      // The preset changes segment boundaries from code rows to comment spans or back.
      this.changingReveal(() => {
        this.restore();
        void this.translate();
      });
      return;
    }
    const languageChanged =
      next.targetLanguage !== previous.targetLanguage ||
      next.form !== previous.form ||
      glossaryKey(next.glossary) !== glossaryKey(previous.glossary);
    if (languageChanged && this.active) {
      this.retranslate();
      if (!this.navigating) void this.scanThenPump();
    }
  }

  setTier(tier: 'g' | 'c8' | 'c4' | 'c1' | null): void {
    this.setPreferences({ ...this.prefs, tier });
  }

  state(): PageViewState {
    const tracked = this.trackedPages().filter((item) => item.state !== 'deferred');
    const lives = [...this.live.values()];
    // Chrome appears here only for a pair the model cannot translate at all; it is never a
    // stand-in for a warming model. Until something has painted, the engine is still null.
    let engine: EngineKind | null = null;
    if (this.active) {
      if (lives.some((item) => item.engine === 'plamo')) engine = 'plamo';
      else if (lives.some((item) => item.engine === 'chrome')) engine = 'chrome';
    }
    // A scoped page's `<html lang>` is the site's interface language, not the language of the
    // text being translated, so it is not reported as the page language.
    const pageLanguage = this.scope ? null : this.sourceLanguage();
    const rates = this.rates();

    return {
      active: this.active,
      display: this.prefs.display,
      engine,
      pending:
        tracked.filter((item) => item.state === 'queued' || item.state === 'running').length +
        this.revealer.finished,
      done: roundProgress(coveredBlocks(tracked)),
      total: tracked.length,
      host: this.prefs.host,
      auto: this.prefs.auto,
      targetLanguage: this.prefs.targetLanguage,
      pageLanguage,
      targetAdjusted: this.targetAdjusted,
      sameLanguage:
        this.active &&
        tracked.length === 0 &&
        pageLanguage !== null &&
        !isPlamoOnlyTarget(this.prefs.targetLanguage) &&
        pageLanguage === canonicalPageLanguage(this.prefs.targetLanguage),
      tokensPerSecond: rates.tokensPerSecond,
      segmentsPerSecond: rates.segmentsPerSecond,
      lastTokensPerSecond: this.active ? this.heldRates.tokensPerSecond : null,
      lastSegmentsPerSecond: this.active ? this.heldRates.segmentsPerSecond : null,
      skipped: this.active ? this.skippedProse() : 0,
      scope: this.scopeName(),
      paused: this.userPaused,
    };
  }

  async handle(
    command: 'toggle' | 'restore' | 'bilingual' | 'selection' | 'compose' | 'pause' | 'resume',
  ): Promise<void> {
    if (command === 'toggle' || command === 'bilingual' || command === 'selection') {
      const now = Date.now();
      if (
        this.lastShortcutCommand === command &&
        now - this.lastShortcutAt < PAGE_SHORTCUT_DEDUP_MS
      ) {
        return;
      }
      this.lastShortcutCommand = command;
      this.lastShortcutAt = now;
    }
    switch (command) {
      case 'toggle':
        await this.toggle();
        return;
      case 'restore':
        this.restore();
        return;
      case 'bilingual':
        await this.toggleDisplay();
        return;
      case 'selection':
        this.translateDocumentSelection();
        return;
      case 'compose':
        // Handled by ComposeController in the content script, which owns the focused field.
        return;
      case 'pause':
        this.pauseTranslation();
        return;
      case 'resume':
        this.resumeTranslation();
        return;
    }
  }

  pauseTranslation(): void {
    if (
      !this.active ||
      this.userPaused ||
      !this.trackedPages().some((item) => item.state === 'queued' || item.state === 'running')
    ) {
      return;
    }
    this.invalidatePaints();
    this.userPaused = true;
    this.overlay.hideStatus();
    if (this.scanTimer !== null) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    this.abortBatches((batch) => batch.owners.some((item) => item.role === 'page'), true);
    this.noteProgressDirty();
    this.publishState();
    this.resolveIdle();
  }

  resumeTranslation(): void {
    if (!this.active || !this.userPaused) return;
    this.reconcilePausedMutations();
    this.userPaused = false;
    this.overlay.showStatus(this.labels.translating ?? this.labels.selectionPending);
    this.requeueIdlePageWork();
    void this.scanThenPump();
    this.publishState();
  }

  private requeueIdlePageWork(): void {
    for (const item of this.live.values()) {
      if (item.role !== 'page' || item.state !== 'idle') continue;
      if (item.translation.length > 0) {
        item.state = 'done';
        continue;
      }
      if (item.model?.block.isConnected === false) continue;
      this.enqueue(item, true);
    }
  }

  async toggle(): Promise<void> {
    if (this.active) this.restore();
    else await this.translate();
  }

  async translate(): Promise<void> {
    if (this.disposed || this.active) return;
    this.active = true;
    if (this.progressSurface !== 'pill')
      this.overlay.showStatus(this.labels.translating ?? this.labels.selectionPending);
    if (this.prefs.reveal === 'smooth') this.revealer.prime();
    this.serverFault = false;
    this.folderPermissionFault = false;
    this.modelMissingFault = false;
    this.navigating = false;
    this.initialScanComplete = false;
    this.sweepLegacyNotes();
    this.startedAt = performance.now();
    this.firstTextAt = null;
    this.firstRequestAt = null;
    this.firstTokenAt = null;
    this.firstDomWriteAt = null;
    this.samples = [];
    this.throughputSamples = [{ atMs: this.startedAt, tokens: 0, segments: 0 }];
    this.heldRates = { tokensPerSecond: null, segmentsPerSecond: null };
    this.heldTokensAt = 0;
    this.heldSegmentsAt = 0;
    this.work = { batches: 0, pieces: 0, engineMs: 0 };
    this.statePublishAt = 0;
    this.perfWriteAt = 0;
    this.noteProgressDirty();
    this.markPerfDirty();
    // Create the hook now rather than at the first completion: the first request, token and
    // DOM write all happen long before a block finishes on a slow engine, and the bench
    // reads this element to break the first-visible time down.
    this.ensurePerf();
    this.writePerf(true);
    this.pageController = new AbortController();
    this.eagerOnce = true;
    this.visibleHeadingStarted = false;
    this.visibleProseStarted = false;
    this.lastRateAt = 0;
    if (!this.scope) {
      this.rememberSourceLanguage();
      this.alignTargetLanguage();
      this.doc.documentElement.lang = this.prefs.targetLanguage;
    }
    this.publishState();
    try {
      await this.requestScan();
    } finally {
      // A scan that throws partway still queued the blocks it reached.
      this.pump();
    }
  }

  restore(): void {
    if (this.userPaused) this.reconcilePausedMutations();
    this.revertSelectionReplacement();
    this.userPaused = false;
    this.active = false;
    this.cancelScheduledStatePublish();
    this.cancelScheduledPerfWrite();
    this.serverFault = false;
    this.folderPermissionFault = false;
    this.modelMissingFault = false;
    this.overlay.hideFolderEnable();
    this.targetAdjusted = false;
    const source = this.doc.documentElement.getAttribute('data-sakutto-source-lang');
    if (source !== null) {
      this.doc.documentElement.lang = source;
      this.doc.documentElement.removeAttribute('data-sakutto-source-lang');
    }
    this.revealer.clear();
    this.invalidatePaints();
    this.throughputSamples = [];
    this.heldRates = { tokensPerSecond: null, segmentsPerSecond: null };
    this.pageController?.abort();
    this.pageController = null;
    this.abortRunning(false);
    this.queue.clear();
    this.clearCoalescing();
    for (const item of this.live.values()) this.resetLive(item);
    this.live.clear();
    this.liveByBlock.clear();
    this.skippedBlocks.clear();
    this.recentlyWritten.clear();
    this.clearChurningBlocks();
    this.selection = null;
    this.selectionShown = false;
    this.pointerDown = false;
    this.clearSelectionOffer();
    if (this.selectionGrantTimer !== null) {
      clearTimeout(this.selectionGrantTimer);
      this.selectionGrantTimer = null;
    }
    if (this.scanTimer !== null) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    this.skippedBlocks.clear();
    this.hideHoverOriginal();
    this.resetPill();
    this.overlay.hideSelection();
    this.overlay.hideSelectionIcon();
    this.overlay.hideStatus();
    this.overlay.hideBar();
    this.perf?.remove();
    this.perf = null;
    delete this.doc.documentElement.dataset.sakuttoState;
    delete this.doc.documentElement.dataset.sakuttoProgress;
    delete this.doc.documentElement.dataset.sakuttoRate;
    this.resolveIdle();
  }

  async toggleDisplay(): Promise<void> {
    this.hideHoverOriginal();
    if (!this.active) {
      if (this.prefs.display !== 'bilingual') {
        this.prefs = { ...this.prefs, display: 'bilingual' };
        await this.onSitePatch?.({ display: 'bilingual' });
      }
      this.overlay.showStatus(this.labels.bilingualOn);
      await this.translate();
      return;
    }

    const display = this.prefs.display === 'replace' ? 'bilingual' : 'replace';
    this.prefs = { ...this.prefs, display };
    this.repaintAll();
    this.overlay.showStatus(
      display === 'bilingual' ? this.labels.bilingualOn : this.labels.replaceOn,
    );
    await this.onSitePatch?.({ display });
  }

  translateSelection(text: string, rect?: DOMRect, reveal = true, range?: Range | null): void {
    if (this.disposed) return;
    const mode = this.prefs.plainTextLineBreaks ?? 'none';
    // `none` is the historical path: trim the ends but keep the reader's internal
    // spacing exactly as the engine used to receive it. Other modes normalize first so
    // the same snapshot can be mapped back onto translated sentence boundaries.
    const source = plainTextSelectionSource(text, mode);
    if (source.length === 0) return;
    const blocks =
      this.prefs.selectionReplace && !this.active && range && matchesSelectionSource(range, source)
        ? selectionBlocks(this.doc, range)
        : [];
    const blockInputs =
      blocks.length > 1
        ? blocks.map(({ source }) => {
            const { engineText, breakMap } = plainTextTranslationInput(
              plainTextSelectionSource(source, mode),
              mode,
            );
            const pieces = chunkPlainTextForTranslation(engineText);
            return { source, pieces: pieces.length > 1 ? pieces : [engineText], breakMap };
          })
        : undefined;
    this.navigating = false;
    this.hideHoverOriginal();
    const anchor = rect ?? new DOMRect(16, 16, 0, 0);
    const current = this.selection;
    if (
      current?.plainSource === source &&
      current.selectionBlockInputs?.length === blockInputs?.length &&
      (blockInputs?.every(
        (block, index) => block.source === current.selectionBlockInputs?.[index]?.source,
      ) ??
        true) &&
      (current.state === 'queued' || current.state === 'running' || current.state === 'done')
    ) {
      current.rect = anchor;
      current.range = range ?? null;
      if (reveal) this.revealSelection();
      return;
    }

    this.queue.remove((item) => item.role === 'selection' && item.state !== 'running');
    const { engineText, breakMap } = plainTextTranslationInput(source, mode);
    const next = this.createSelection(source, engineText, breakMap, anchor, range ?? null);
    if (blockInputs) next.selectionBlockInputs = blockInputs;
    this.supersedeSelection(next);
    this.revertSelectionReplacement();
    if (reveal) {
      this.selectionShown = true;
      this.overlay.hideSelectionIcon();
      if (blockInputs) this.overlay.hideSelection();
      else this.overlay.showSelection(anchor, '', null, true, this.prefs.targetLanguage);
    } else if (this.selectionShown) {
      this.selectionShown = false;
      this.overlay.hideSelection();
    }
    this.enqueue(next, true);
    this.pump();
    if (reveal && this.folderGrantUiActive) {
      if (this.selectionGrantTimer !== null) clearTimeout(this.selectionGrantTimer);
      this.selectionGrantTimer = setTimeout(() => {
        this.selectionGrantTimer = null;
        if (!this.folderGrantUiActive) return;
        const current = this.selection;
        if (!current || current.state === 'done') return;
        if (current.translation.trim().length > 0) return;
        if (current.state !== 'queued' && current.state !== 'running') return;
        this.beginFolderGrantWait();
      }, 12_000);
    }
  }

  translateDocumentSelection(): void {
    const selected = this.readSelection();
    if (!selected) return;
    this.translateSelection(selected.text, selected.rect, true, selected.range);
  }

  private readSelection(): PageSelection | null {
    return readPageSelection(this.doc, (node) => {
      if (this.overlay.contains(node)) return true;
      const element = node instanceof Element ? node : node.parentElement;
      return element !== null && isOwnUi(element);
    });
  }

  /**
   * Start inference when the highlight stops moving unless the selection is already translated.
   */
  private scheduleSelectionOffer(delayMs: number): void {
    if (this.selectionTimer !== null) clearTimeout(this.selectionTimer);
    this.selectionTimer = setTimeout(() => {
      this.selectionTimer = null;
      if (!this.pointerDown) this.offerSelection();
      this.resolveIdle();
    }, delayMs);
  }

  private clearSelectionOffer(): void {
    if (this.selectionTimer === null) return;
    clearTimeout(this.selectionTimer);
    this.selectionTimer = null;
    this.resolveIdle();
  }

  private offerSelection(): void {
    if (this.disposed || this.selectionOffersSuppressed) return;
    if (this.navigating || this.doc.hidden || this.pointerDown) return;
    const selected = this.readSelection();
    if (!selected) {
      this.overlay.hideSelectionIcon();
      // The selectionchange caused by our own in-place write must not undo it.
      if (!this.selectionShown && this.selection && !this.selectionRestore) {
        this.dismissSelection();
      }
      return;
    }
    // A new selection replaces any in-place translation still on screen.
    if (this.selectionRestore) this.revertSelectionReplacement();
    const source = plainTextSelectionSource(
      selected.text,
      this.prefs.plainTextLineBreaks ?? 'none',
    );
    if (this.selectionShown && this.selection?.plainSource === source) {
      this.selection.rect = selected.rect;
      this.overlay.hideSelectionIcon();
      this.overlay.moveSelection(selected.rect);
      return;
    }
    const prefetch = selected.range === null || this.shouldPrefetchRange(selected.range);
    if (
      this.selectionShown ||
      (!prefetch && this.selection && this.selection.plainSource !== source)
    ) {
      this.dismissSelection();
    }
    this.overlay.showSelectionIcon(selected.rect);
    if (prefetch) this.translateSelection(selected.text, selected.rect, false, selected.range);
  }

  /**
   * Offers a selection that already existed when this script initialized, once. A highlight
   * made before the listeners were bound never fires `selectionchange` here, so the first
   * check re-reads the document. One offer, no loop; the page is never translated by it.
   */
  offerExistingSelection(): void {
    this.offerSelection();
  }

  /**
   * The passive all-sites injection stays quiet on a host whose rule is `never`: the
   * selection button returns only after an explicit popup or command reached this page.
   */
  setSelectionOffersSuppressed(suppressed: boolean): void {
    if (this.selectionOffersSuppressed === suppressed) return;
    this.selectionOffersSuppressed = suppressed;
    if (suppressed) this.overlay.hideSelectionIcon();
  }

  private activateSelectionIcon(): void {
    const selected = this.readSelection();
    if (selected) {
      this.translateSelection(selected.text, selected.rect, true, selected.range);
      return;
    }
    if (this.selection?.rect) this.revealSelection();
  }

  private revealSelection(): void {
    const item = this.selection;
    if (!item?.rect) return;
    this.selectionShown = true;
    this.overlay.hideSelectionIcon();
    if (item.selectionBlockInputs && item.state !== 'done') return;
    const ready =
      item.state === 'done' ? item.translation : partialText(item, this.prefs.targetLanguage);
    const text = stripPlaceholderTokensNotInSource(ready, item.source);
    if (item.state === 'done' && text.trim().length === 0) {
      this.overlay.showSelection(
        item.rect,
        this.labels.selectionFailed,
        null,
        false,
        this.prefs.targetLanguage,
        // The failure notice is not a translation; the copy control stays off for it.
        true,
      );
      return;
    }
    if (
      this.prefs.selectionReplace &&
      item.state === 'done' &&
      this.replaceSelectionInPlace(item, text)
    ) {
      return;
    }
    const pending = text.trim().length === 0;
    this.overlay.showSelection(
      item.rect,
      pending ? '' : text,
      pending ? null : item.engine,
      pending,
      this.prefs.targetLanguage,
    );
  }

  /** Write the finished selection translation into the page. False keeps the popup. */
  private replaceSelectionInPlace(item: Live, text: string): boolean {
    if (this.selectionRestore) return true;
    // Translated blocks already own their DOM; the popup keeps the span out of them.
    if (this.active) return false;
    const range = item.range;
    if (!range || !matchesSelectionSource(range, item.plainSource ?? item.source)) return false;
    const translations = item.selectionBlockTranslations;
    let undo: (() => void) | null;
    if (translations) {
      const blocks = selectionBlocks(this.doc, range);
      if (
        blocks.some((block, index) => block.source !== item.selectionBlockInputs?.[index]?.source)
      ) {
        return false;
      }
      undo = replaceSelectionBlocks(this.doc, blocks, translations);
    } else {
      undo = replaceRangeText(this.doc, range, text);
    }
    if (!undo) return false;
    this.selectionRestore = undo;
    this.selectionShown = false;
    this.overlay.hideSelection();
    this.overlay.hideSelectionIcon();
    return true;
  }

  /** Put the original selection text back after an in-place translation. */
  private revertSelectionReplacement(): void {
    this.selectionRestore?.();
    this.selectionRestore = null;
  }

  private followSelection(): void {
    if (!this.selectionShown && !this.overlay.selectionIconVisible()) return;
    const selected = this.readSelection();
    if (!selected) {
      this.overlay.hideSelectionIcon();
      return;
    }
    if (this.selection) this.selection.rect = selected.rect;
    if (this.overlay.selectionIconVisible()) this.overlay.moveSelectionIcon(selected.rect);
    if (this.selectionShown) this.overlay.moveSelection(selected.rect);
  }

  private supersedeSelection(next: Live): void {
    const previous = this.selection;
    this.selection = next;
    if (!previous || previous === next) return;
    this.queue.remove((item) => item === previous);
    if (previous.state !== 'running') {
      previous.state = 'idle';
      return;
    }
    for (const batch of this.inflightBatches) {
      if (!batch.items.includes(previous)) continue;
      if (batch.items.some((item) => item.role !== 'selection')) continue;
      batch.controller.abort();
      previous.state = 'idle';
    }
  }

  /**
   * A block that failed while the model was still loading shows its source text. Once the
   * model is ready those blocks are queued again; nothing was painted in their place, so
   * there is no draft to replace — only missing text to translate.
   */
  noteFolderPermission(): void {
    this.folderPermissionFault = true;
    this.beginFolderGrantWait();
  }

  /**
   * The active model file was deleted while this page was translating. Abort every batch and
   * retire queued work so the bar cannot keep counting blocks that can never finish, then
   * leave a short no-model message in its place.
   */
  noteModelMissing(): void {
    if (!this.active) return;
    this.modelMissingFault = true;
    this.pageController?.abort();
    this.pageController = null;
    this.queue.clear();
    this.abortRunning(false);
    // Queued items were removed from the queue but still hold their old state. Retire them
    // too, otherwise the view keeps counting work that will never start.
    for (const item of this.live.values()) {
      if (item.state !== 'queued') continue;
      item.state = 'idle';
      item.partText = [];
      item.partFinal = [];
      item.partError = [];
      item.model?.block.removeAttribute('data-sakutto-pending');
    }
    this.revertSelectionReplacement();
    this.selection = null;
    this.selectionShown = false;
    this.clearSelectionOffer();
    this.overlay.hideSelection();
    this.overlay.hideSelectionIcon();
    this.hideHoverOriginal();
    this.publishState();
  }

  beginFolderGrantWait(): void {
    if (!this.folderGrantUiActive || this.overlay.folderEnableVisible()) return;
    this.overlay.showFolderEnable(this.onFolderEnable);
    if (this.selectionShown) {
      this.overlay.hideSelection();
      this.selectionShown = false;
    }
    this.publishState();
  }

  endFolderGrantWait(): void {
    this.folderPermissionFault = false;
    this.overlay.hideFolderEnable();
    if (this.selectionGrantTimer !== null) {
      clearTimeout(this.selectionGrantTimer);
      this.selectionGrantTimer = null;
    }
    this.retryUntranslated();
    this.publishState();
  }

  retryUntranslated(): void {
    this.folderPermissionFault = false;
    this.modelMissingFault = false;
    if (!this.active) return;
    for (const item of this.live.values()) {
      if (item.role !== 'page' || item.state === 'running') continue;
      if (item.translation.trim().length > 0) continue;
      this.enqueue(item, true);
    }
    this.pump();
  }

  whenIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.restore();
    for (const observer of this.observedRoots.values()) observer.disconnect();
    this.observedRoots.clear();
    for (const observer of this.visibilities.values()) observer.disconnect();
    this.visibilities.clear();
    this.unbindPointers();
    for (const [frame, onLoad] of this.frameLoads) frame.removeEventListener('load', onLoad);
    this.frameLoads.clear();
    this.historyUnpatch?.();
    this.historyUnpatch = null;
    if (this.scanTimer !== null) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.selectionGrantTimer !== null) {
      clearTimeout(this.selectionGrantTimer);
      this.selectionGrantTimer = null;
    }
    this.doc.removeEventListener('visibilitychange', this.onVisibility);
    this.doc.removeEventListener('scroll', this.onScroll, { capture: true });
    this.doc.defaultView?.removeEventListener('scroll', this.onScroll);
    this.keyWindows.clear();
    this.doc.defaultView?.removeEventListener('pagehide', this.onPageHide);
    this.doc.defaultView?.removeEventListener('pageshow', this.onPageShow);
    this.doc.defaultView?.removeEventListener('popstate', this.onPopState);
    this.doc.defaultView?.removeEventListener('resize', this.onResize);
    this.overlay.destroy();
  }

  private requestScan(): Promise<void> {
    this.pendingScans += 1;
    const run = this.scanChain.then(async () => {
      try {
        await this.scanRoot();
      } finally {
        this.primedParagraph = null;
      }
    });
    this.scanChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      this.pendingScans -= 1;
      if (this.pendingScans === 0) this.initialScanComplete = true;
      this.resolveIdle();
    });
  }

  /**
   * A scan that throws partway has still queued the blocks it reached. Waiting for it to
   * succeed before sending them left a page at "translating 66 / 144" for good. The error
   * still reaches the console through the returned promise.
   */
  private scanThenPump(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.requestScan().finally(() => {
      if (!this.disposed && this.active && !this.navigating) this.pump();
    });
  }

  /**
   * A deep link can start hundreds of paragraphs down. Hit-test the reading column
   * once, before building earlier segments. The hit is only a hint: keep every normal
   * exclusion, language, batching and cancellation check, and never guess the previous
   * paragraph for context-sensitive requests. A miss simply uses document order.
   */
  private primeScrolledParagraph(): void {
    const view = this.doc.defaultView;
    if (
      this.scope ||
      !view ||
      view.scrollY < view.innerHeight ||
      this.prefs.context ||
      this.liveByBlock.size !== 0 ||
      !this.eagerOnce ||
      this.paused
    )
      return;

    let paragraph: Element | null;
    try {
      paragraph = this.findScrolledParagraph(view);
    } catch {
      // A hit test is optional. A page can shadow DOM methods with named elements.
      return;
    }
    if (!paragraph) return;
    this.addBlock(paragraph, 0);
    if (this.liveByBlock.has(paragraph)) {
      this.primedParagraph = paragraph;
      this.pump();
    }
  }

  private findScrolledParagraph(view: Window): Element | null {
    const x = view.innerWidth / 2;
    for (let step = 1; step <= 8; step += 1) {
      const hit = this.doc.elementFromPoint(x, (view.innerHeight * step) / 10);
      const paragraph = hit?.closest('p');
      if (!paragraph || !isBodyProse(paragraph)) continue;
      if (!isIndependentParagraph(this.doc, paragraph, this.prefs.githubCodeCommentsOnly))
        return null;
      return bandForRect(paragraph.getBoundingClientRect(), view.innerHeight) === 'visible'
        ? paragraph
        : null;
    }
    return null;
  }

  private async scanRoot(): Promise<void> {
    if (this.disposed || !this.active || this.navigating) return;
    const signal = this.pageController?.signal;
    const githubCodeCommentsOnly = this.prefs.githubCodeCommentsOnly;
    this.primeScrolledParagraph();
    if (signal?.aborted) return;
    const documents = collectDocuments(this.doc);
    const roots: (Document | ShadowRoot)[] = [];
    for (const document of documents) {
      roots.push(document);
      for (const shadow of collectShadowRoots(document)) roots.push(shadow);
    }

    let index = 0;
    let sliceStart = performance.now();
    for (const root of roots) {
      const rowCache = newRepeatedRowCache();
      for (const [block, scopeRoot] of this.blocksIn(root, githubCodeCommentsOnly, rowCache)) {
        if (this.disposed || !this.active || this.navigating) return;
        const pageTextWritesBefore = this.pageTextWrites;
        if (block === this.primedParagraph) {
          // Restore the real index for later visibility changes and retranslations.
          const primed = this.liveByBlock.get(block);
          if (primed) primed.index = index;
          this.primedParagraph = null;
        }
        this.addBlock(block, index, scopeRoot, rowCache);
        index += 1;
        if (index % SLICE_SIZE === 0) {
          if (this.hasVisibleProse()) this.pump();
          if (performance.now() - sliceStart >= SLICE_BUDGET_MS) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            resetRepeatedRowCache(rowCache);
            if (this.disposed || !this.active || this.navigating || signal?.aborted) return;
            sliceStart = performance.now();
            continue;
          }
        }
        // A reused translation painted synchronously in addBlock or the slice pump
        // can shorten its row, leaving the cached row decision stale for the next block.
        if (this.pageTextWrites !== pageTextWritesBefore) resetRepeatedRowCache(rowCache);
      }
    }
    if (this.disposed || !this.active || this.navigating) return;
    // Fresh roots after the yields above: the scan's own snapshot is stale by now.
    // A document that appeared after the snapshot — a reinserted frame that loaded
    // while its load listener was still released, so no load event reached us — is
    // handed to bindObservers, which schedules the scan that picks it up.
    this.bindObservers(documents);
  }

  /** Every translatable block of one root, each with the scope root it was found in. */
  private *blocksIn(
    root: Document | ShadowRoot,
    githubCodeCommentsOnly: boolean | undefined,
    rowCache: RepeatedRowCache,
  ): Generator<readonly [Element, Element | undefined]> {
    if (!this.scope) {
      for (const block of eachTranslatableBlock(root, githubCodeCommentsOnly, rowCache))
        yield [block, undefined];
      return;
    }
    // Snapshot the roots first: translating a block rewrites text inside a root, and a
    // live query would see the roots move under it.
    for (const scopeRoot of [...this.scope.roots(root)]) {
      if (!scopeRoot.isConnected) continue;
      for (const block of eachTranslatableBlock(scopeRoot, githubCodeCommentsOnly, rowCache))
        yield [block, scopeRoot];
    }
  }

  /**
   * A translated page must not read as finished while visible prose has no translation.
   * A block is admitted when it becomes a translation job; it is skipped when it is
   * already in the target language, which is correct. Anything else the page shows as
   * prose but that produced no job is reported, so a page whose collector found too
   * little can no longer present "Translated" over an English column.
   */
  private hasOwnedSlotAncestor(block: Element, model: SegmentModel): boolean {
    const slots = new Set(allSlots(model).map((slot) => slot.node));
    if (slots.size === 0) return false;
    for (let current = block.parentElement; current; current = current.parentElement) {
      const ancestor = this.liveByBlock.get(current);
      if (!ancestor?.model) continue;
      for (const slot of allSlots(ancestor.model)) {
        if (slots.has(slot.node)) return true;
      }
    }
    return false;
  }

  private addBlock(
    block: Element,
    index: number,
    scopeRoot?: Element,
    rowCache?: RepeatedRowCache,
  ): void {
    if (this.liveByBlock.has(block) || this.churningBlocks.has(block)) return;

    const model = buildSegment(block, this.prefs.githubCodeCommentsOnly, rowCache);
    if (model && this.hasOwnedSlotAncestor(block, model)) return;
    // Inside a scope the document-level guess describes the site's interface, not the text.
    const fallback = this.scope ? null : this.detectedLanguage;
    if (
      isAlreadyTargetLanguage(
        block,
        this.prefs.targetLanguage,
        fallback,
        model?.source ?? '',
        scopeRoot,
      )
    ) {
      return;
    }

    if (!model) {
      // The comment filter intentionally omits settings and non-prose. An
      // eligible comment that fails during translation is counted separately.
      if (this.prefs.githubCodeCommentsOnly !== false && githubCommentForBlock(block)) return;
      // A container whose only text belongs to nested blocks is covered by those blocks.
      // Reporting it would turn every page with a menu or a form into a partial result.
      if (
        ownProse(
          block,
          isPlamoOnlyTarget(this.prefs.targetLanguage)
            ? null
            : canonicalPageLanguage(this.prefs.targetLanguage),
        )
      ) {
        this.skippedBlocks.set(block, block.textContent ?? '');
      }
      return;
    }

    const item: Live = {
      id: this.allocateId(),
      role: 'page',
      model,
      source: model.source,
      plain: visibleOriginal(block),
      placeholder: model.placeholder,
      flatten: false,
      attempts: 0,
      failures: 0,
      // Inside a scope every block is body copy, and a heading is read from the scope root
      // down: an X Article keeps the text of a heading in a `div` under the `h1`.
      heading: isHeadingBlock(block, scopeRoot),
      solo: model.source.includes('\n'),
      kind: contentKind(block, scopeRoot),
      bodyProse: isBodyProse(block),
      lang: languageOf(block, fallback, model.source, scopeRoot),
      index,
      band: bandForRect(block.getBoundingClientRect(), viewportHeight(block)),
      state: 'idle',
      translation: '',
      engine: null,
      created: [],
      originalChildren: [...block.childNodes],
      partText: [],
      partFinal: [],
      partError: [],
      rect: null,
      batchToken: 0,
      rebuilds: 0,
      ...(scopeRoot ? { scopeRoot } : {}),
      firstPieceAt: null,
      streamed: false,
      lastPieceAt: 0,
      partSource: [],
      partAlone: [],
    };

    this.live.set(item.id, item);
    this.markPerfDirty();
    this.liveByBlock.set(block, item);
    this.observeBlock(block);
    if (this.userPaused) return;
    this.enqueue(item);
  }

  private createSelection(
    source: string,
    engineText: string,
    breakMap: PlainTextBreakMap | null,
    rect: DOMRect,
    range: Range | null,
  ): Live {
    return {
      id: this.allocateId(),
      role: 'selection',
      model: null,
      source: engineText,
      plain: engineText,
      plainSource: source,
      ...(breakMap ? { plainBreakMap: breakMap } : {}),
      placeholder: false,
      flatten: false,
      attempts: 0,
      failures: 0,
      heading: false,
      solo: true,
      kind: 'prose',
      bodyProse: false,
      lang: this.detectedLanguage,
      index: 0,
      band: 'visible',
      state: 'queued',
      translation: '',
      engine: null,
      created: [],
      originalChildren: [],
      partText: [],
      partFinal: [],
      partError: [],
      rect,
      batchToken: 0,
      rebuilds: 0,
      firstPieceAt: null,
      streamed: false,
      lastPieceAt: 0,
      partSource: [],
      partAlone: [],
      range,
    };
  }

  private dismissSelection(): void {
    this.clearSelectionOffer();
    this.revertSelectionReplacement();
    const current = this.selection;
    this.selection = null;
    this.selectionShown = false;
    this.overlay.hideSelection();
    this.overlay.hideSelectionIcon();
    if (!current) return;
    this.queue.remove((item) => item === current);
    if (current.state !== 'running') current.state = 'idle';
    this.abortBatches((batch) => batch.priority <= 0, false);
    this.pump();
  }

  private rememberSourceLanguage(): void {
    const root = this.doc.documentElement;
    if (root.hasAttribute('data-sakutto-source-lang')) return;
    root.setAttribute('data-sakutto-source-lang', root.lang);
  }

  private sourceLanguage(): string | null {
    const root = this.doc.documentElement;
    if (root.hasAttribute('data-sakutto-source-lang')) {
      return (
        canonicalPageLanguage(root.getAttribute('data-sakutto-source-lang')) ??
        this.detectedLanguage
      );
    }
    return canonicalPageLanguage(root.lang) ?? this.detectedLanguage;
  }

  private alignTargetLanguage(): void {
    if (this.prefs.targetExplicit && isTargetLanguage(this.prefs.targetLanguage)) return;
    const page = this.sourceLanguage();
    const next = chooseTargetLanguage(page, this.prefs.targetLanguage, false);
    if (next === this.prefs.targetLanguage) return;
    this.targetAdjusted = true;
    this.prefs = { ...this.prefs, targetLanguage: next, targetExplicit: true };
  }

  private stopForNavigation(): void {
    this.navigating = true;
    if (this.scanTimer !== null) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    this.invalidatePaints();
    this.pageController?.abort();
    this.pageController = null;
    this.queue.clear();
    this.clearCoalescing();
    for (const item of this.live.values()) {
      if (item.state !== 'queued') continue;
      item.state = 'idle';
      item.partText = [];
      item.partFinal = [];
      item.partError = [];
      this.keepFinalShownParts(item);
      if (item.model) {
        this.revealer.forget(item.model.block);
        item.model.block.removeAttribute('data-sakutto-pending');
      }
    }
    this.revertSelectionReplacement();
    this.selection = null;
    this.selectionShown = false;
    this.clearSelectionOffer();
    this.overlay.hideSelection();
    this.overlay.hideSelectionIcon();
    this.hideHoverOriginal();
    this.abortBatches(() => true, false);
    this.resolveIdle();
  }

  private resumeAfterNavigation(): void {
    this.forgetDisconnected();
    for (const item of this.live.values()) {
      if (item.role !== 'page' || item.state === 'done' || item.state === 'running') continue;
      if (item.streamed && !item.translation && item.model) this.resetLive(item);
      else if (item.model) this.revealer.forget(item.model.block);
      this.enqueue(item, true);
    }
    this.publishState();
    this.pump();
    void this.requestScan().then(() => {
      if (!this.disposed && this.active && !this.navigating) this.pump();
    });
  }

  private allocateId(): string {
    this.nextId += 1;
    return `s${String(this.nextId)}`;
  }

  private isReaderScopedEco(): boolean {
    return this.prefs.tier === 'c1' && this.prefs.engineSource !== 'local-server';
  }

  private enqueue(item: Live, force = false): void {
    this.noteProgressDirty();
    if (this.modelMissingFault) return;
    if (item.state === 'running') return;
    if (item.state === 'queued') {
      if (!force) return;
      // A queued duplicate is already represented by its leader's queue entry.
      if (this.coalesceLeaderOf.has(item)) return;
      this.queue.remove((candidate) => candidate === item);
    } else if (item.state === 'done' && !force) {
      return;
    }
    if (this.shouldDeferFar(item)) {
      item.state = 'deferred';
      return;
    }
    if (item.role === 'page' && this.tryCoalesce(item)) return;
    item.state = 'queued';
    this.queue.enqueue(item, this.priorityOf(item));
  }

  /**
   * Duplicate page blocks share one engine request only when every input that can change
   * the answer is the same. `source` is already the normalized segment source, including
   * the protected inline slots; the newline mode and flatten retry decide how that source
   * is cut and sent, so they belong to the key as well.
   */
  private coalesceKey(item: Live): string | null {
    if (item.role !== 'page' || !item.model) return null;
    return JSON.stringify([
      item.lang ?? '',
      this.contextFor(item) ?? '',
      this.prefs.targetLanguage,
      this.prefs.form,
      glossaryKey(this.prefs.glossary),
      this.prefs.engineSource ?? '',
      item.flatten,
      shouldPreserveNewlines(item.model.block),
      item.source,
      wireOf(item)?.text ?? '',
    ]);
  }

  /**
   * Registers a block under its current key. A retry can change that key (notably when a
   * placeholder retry flattens the source); the old key then needs a new representative
   * from its waiting duplicates rather than pointing at a block that no longer uses it.
   */
  private rekeyCoalesced(item: Live, nextKey: string): void {
    const previousKey = this.coalesceKeys.get(item);
    if (previousKey === undefined || previousKey === nextKey) return;
    this.detachQueuedFollower(item);
    if (this.coalesceLeaders.get(previousKey) === item) {
      if (!this.promoteCoalesceFollower(item, previousKey)) {
        this.coalesceLeaders.delete(previousKey);
      }
    }
    this.coalesceKeys.delete(item);
  }

  /** Moves leadership of a still-queued duplicate group to its highest-priority follower. */
  private promoteCoalesceFollower(leader: Live, key: string): boolean {
    const followers = this.coalesceQueuedFollowers.get(leader);
    if (!followers || followers.size === 0) {
      this.coalesceQueuedFollowers.delete(leader);
      return false;
    }
    const next = [...followers].sort((left, right) => {
      const priority = this.ownPriorityOf(left) - this.ownPriorityOf(right);
      return priority !== 0 ? priority : left.index - right.index;
    })[0];
    if (!next) return false;

    followers.delete(next);
    this.coalesceLeaderOf.delete(next);
    this.coalesceQueuedFollowers.delete(leader);
    if (followers.size > 0) {
      this.coalesceQueuedFollowers.set(next, followers);
      for (const follower of followers) this.coalesceLeaderOf.set(follower, next);
    }
    this.coalesceLeaders.set(key, next);
    this.coalesceKeys.set(next, key);
    next.state = 'queued';
    // Followers are not in the scheduler queue while they wait. The promoted one now is.
    this.queue.remove((candidate) => candidate === next);
    this.queue.enqueue(next, this.priorityOf(next));
    return true;
  }

  private detachQueuedFollower(item: Live): void {
    const leader = this.coalesceLeaderOf.get(item);
    if (!leader) return;
    const followers = this.coalesceQueuedFollowers.get(leader);
    followers?.delete(item);
    if (followers && followers.size === 0) this.coalesceQueuedFollowers.delete(leader);
    this.coalesceLeaderOf.delete(item);
    this.coalesceKeys.delete(item);
    this.refreshQueuedLeader(leader);
  }

  private refreshQueuedLeader(leader: Live): void {
    if (leader.state !== 'queued' || this.coalesceLeaderOf.has(leader)) return;
    this.queue.remove((candidate) => candidate === leader);
    this.queue.enqueue(leader, this.priorityOf(leader));
  }

  /** Removes a block from duplicate bookkeeping, promoting a queued follower if needed. */
  private removeCoalescedItem(item: Live): void {
    this.detachQueuedFollower(item);
    const key = this.coalesceKeys.get(item);
    if (key === undefined || this.coalesceLeaders.get(key) !== item) return;
    if (!this.promoteCoalesceFollower(item, key)) this.coalesceLeaders.delete(key);
    this.coalesceKeys.delete(item);
  }

  private clearCoalescing(): void {
    this.coalesceKeys.clear();
    this.coalesceLeaders.clear();
    this.coalesceQueuedFollowers.clear();
    this.coalesceLeaderOf.clear();
    this.storedCoalesced.clear();
  }

  /**
   * Puts a block behind the existing representative for its key, copies a finished result,
   * or joins the running request. Returns true when no scheduler queue entry is needed.
   */
  private tryCoalesce(item: Live): boolean {
    const key = this.coalesceKey(item);
    if (key === null) return false;
    this.rekeyCoalesced(item, key);
    let leader = this.coalesceLeaders.get(key);
    if (leader && (!this.live.has(leader.id) || leader.role !== 'page')) {
      this.coalesceLeaders.delete(key);
      this.coalesceKeys.delete(leader);
      leader = undefined;
    }
    if (!leader) {
      const stored = this.storedCoalesced.get(key);
      if (!this.userPaused && stored && this.adoptCoalescedResult(item, stored, key)) {
        if (item.state === 'done' && this.coalesceKey(item) === key) {
          this.coalesceLeaders.set(key, item);
          this.storedCoalesced.delete(key);
          this.storedCoalesced.set(key, stored);
        }
        return true;
      }
      this.coalesceLeaders.set(key, item);
      this.coalesceKeys.set(item, key);
      return false;
    }
    if (leader === item) {
      this.coalesceKeys.set(item, key);
      return false;
    }

    if (
      !this.userPaused &&
      leader.state === 'done' &&
      this.adoptFinishedCoalesced(item, leader, key)
    ) {
      return true;
    }
    if (leader.state === 'running' && this.joinRunningCoalesced(item, leader)) {
      this.coalesceKeys.set(item, key);
      return true;
    }
    if (leader.state === 'queued') {
      let followers = this.coalesceQueuedFollowers.get(leader);
      if (!followers) {
        followers = new Set();
        this.coalesceQueuedFollowers.set(leader, followers);
      }
      followers.add(item);
      this.coalesceLeaderOf.set(item, leader);
      this.coalesceKeys.set(item, key);
      item.state = 'queued';
      // A visible duplicate of a far leader must pull the shared request forward.
      this.refreshQueuedLeader(leader);
      return true;
    }

    // An idle or failed representative cannot provide a result. Replace it when no queued
    // group still depends on it; otherwise the group's promoted follower will replace it.
    if ((this.coalesceQueuedFollowers.get(leader)?.size ?? 0) === 0) {
      this.coalesceLeaders.set(key, item);
      this.coalesceKeys.delete(leader);
      this.coalesceKeys.set(item, key);
    }
    return false;
  }

  private ownPriorityOf(item: Live): number {
    if (item.role === 'selection') return translationPriority('selection', 0, 'prose');
    // Sentence mode keeps the lead of the main column ahead of label-like prose. A tag
    // cloud, a row of tabs or a byline is `prose` to the segment builder, but on a GPU
    // tier it can fill the first wave of slots and leave the paragraph the reader came
    // to read waiting for the next one. Those labels take chrome's later queue position.
    const kind =
      this.prefs.reveal === 'sentence' &&
      item.role === 'page' &&
      item.kind === 'prose' &&
      !item.bodyProse
        ? 'chrome'
        : item.kind;
    return translationPriority(item.band, item.index, kind);
  }

  private priorityOf(item: Live): number {
    let priority = this.ownPriorityOf(item);
    for (const follower of this.coalesceQueuedFollowers.get(item) ?? []) {
      priority = Math.min(priority, this.ownPriorityOf(follower));
    }
    return priority;
  }

  private hasVisibleProse(): boolean {
    for (const item of this.live.values()) {
      if (item.model?.block === this.primedParagraph) continue;
      if (item.role === 'page' && item.kind === 'prose' && item.band === 'visible') return true;
    }
    return false;
  }

  private shouldDeferFar(item: Live): boolean {
    if (!this.isReaderScopedEco() || item.role !== 'page' || item.band !== 'far') return false;
    const rect = item.model?.block.getBoundingClientRect();
    return rect !== undefined && (rect.width > 0 || rect.height > 0);
  }

  /**
   * Blocks still showing source text, either because no translation job could be built for
   * them or because every attempt failed and the block fell back to its source. A block
   * that later gains a translation, or whose text the page replaced, stops counting.
   */
  private skippedProse(): number {
    let count = 0;
    for (const [block, text] of [...this.skippedBlocks]) {
      // A block that got a translation is covered, even though it is still a live item.
      // A block that failed keeps its live entry with an empty translation, so it has to
      // stay counted here.
      const live = this.liveByBlock.get(block);
      const translated = live !== undefined && live.translation.trim().length > 0;
      const gone = translated || !block.isConnected || block.textContent !== text;
      if (gone) {
        this.skippedBlocks.delete(block);
        continue;
      }
      count += 1;
    }
    return count;
  }

  private selectionBusy(): boolean {
    const item = this.selection;
    return item !== null && (item.state === 'queued' || item.state === 'running');
  }

  private pump(): void {
    if (this.disposed) {
      this.resolveIdle();
      return;
    }
    if (this.modelMissingFault) {
      this.resolveIdle();
      return;
    }
    if (this.navigating) {
      this.resolveIdle();
      return;
    }
    if (!this.active && !this.selection) {
      this.resolveIdle();
      return;
    }
    if (this.paused) return;

    this.startQueuedSelection();
    if (this.userPaused) {
      this.resolveIdle();
      return;
    }

    const concurrency = translationConcurrencyFor(
      this.prefs.tier,
      this.prefs.engineSource,
      this.prefs.localServerParallel,
    );
    while (this.running < concurrency && this.queue.size > 0) {
      const next = this.queue.peek();
      if (!next) break;
      if (this.selectionBusy() && next.value.role !== 'selection') break;
      // A cached lead may finish before the next visible paragraph was even collected.
      // Do not fill every slot with the already-scanned, off-screen prefix in the meantime.
      if (this.primedParagraph && next.value.role === 'page' && next.value.band !== 'visible')
        break;
      const batch = this.takeBatch();
      if (batch.length === 0) break;
      const priority = Math.min(...batch.map((item) => this.priorityOf(item)));
      this.beginBatch(batch, priority);
    }

    this.publishState('progress');
    this.resolveIdle();
  }

  /**
   * A queued selection starts even while a page batch is in flight. The engine
   * scheduler then runs it next, after whatever completions are already inside the model,
   * without cancelling those.
   */
  private startQueuedSelection(): void {
    const item = this.selection;
    if (!item || item.state !== 'queued') return;
    this.queue.remove((candidate) => candidate === item);
    this.beginBatch([item], 0);
  }

  private beginBatch(batch: Live[], priority: number): void {
    this.noteProgressDirty();
    const owners = [...batch];
    const items = [...batch];
    const mirrors = new Map<Live, Set<Live>>();
    for (const owner of owners) {
      const followers = this.coalesceQueuedFollowers.get(owner);
      if (!followers) continue;
      for (const follower of [...followers]) {
        this.detachQueuedFollower(follower);
        if (follower.state !== 'queued') continue;
        follower.state = 'running';
        items.push(follower);
        let shared = mirrors.get(owner);
        if (!shared) {
          shared = new Set();
          mirrors.set(owner, shared);
        }
        shared.add(follower);
      }
    }
    for (const item of items) item.state = 'running';
    const controller = new AbortController();
    const entry: InflightBatch = {
      controller,
      items,
      owners,
      mirrors,
      priority,
      settled: false,
      streaming: false,
    };
    this.inflightBatches.add(entry);
    this.running += 1;
    void this.runBatch(entry).finally(() => {
      this.releaseBatch(entry);
      this.pump();
    });
  }

  private takeBatch(): Live[] {
    const first = this.queue.dequeue();
    if (!first) return [];
    first.state = 'running';
    const batch = [first];
    // The very first request of a run paints one block on its own, so the reader sees text
    // before the rest of the screen is packed. The first visible heading keeps that same
    // immediate path. Later short headings are independent segments and may share packed
    // requests; below the fold every short heading may do so.
    const eager = this.eagerOnce;
    this.eagerOnce = false;
    // A file comment can wrap mid-sentence. Let its first line wait for queued
    // neighbours, even when it is the first visible prose on the page.
    let commentRow = first.model?.commentRow;
    const wireTextOf = (item: Live): string =>
      item.flatten ? stripPlaceholderTokens(item.source) : (wireOf(item)?.text ?? item.source);
    const firstWire = wireTextOf(first);
    const firstTokens = estimateTokens(firstWire);
    const immediateHeading =
      first.heading && first.band === 'visible' && !this.visibleHeadingStarted;
    const immediateProse =
      first.role === 'page' &&
      first.band === 'visible' &&
      first.kind === 'prose' &&
      !first.heading &&
      !this.visibleProseStarted;
    const packableHeading =
      first.heading &&
      !first.scopeRoot &&
      !immediateHeading &&
      this.visibleProseStarted &&
      firstTokens <= PACK_SEGMENT_TOKENS;
    if (
      first.role === 'selection' ||
      first.solo ||
      (!commentRow && (eager || immediateProse)) ||
      (first.heading && !packableHeading)
    ) {
      if (immediateHeading) this.visibleHeadingStarted = true;
      if (immediateProse) this.visibleProseStarted = true;
      return batch;
    }
    if (firstTokens > PACK_SEGMENT_TOKENS) return batch;

    let tokens = firstTokens;
    let placeholders = openPlaceholderCount(firstWire);
    const isVisible = first.band === 'visible';
    const limit =
      isVisible && this.prefs.tier === 'c1' ? Math.min(PACK_TOKEN_LIMIT, 96) : PACK_TOKEN_LIMIT;
    const maxSegments =
      !isVisible || first.kind === 'chrome'
        ? MAX_BATCH_SEGMENTS
        : this.prefs.tier === 'c1'
          ? 2
          : this.prefs.tier === 'c4' || this.prefs.tier === 'c8'
            ? 3
            : this.prefs.tier === 'g' || this.prefs.engineSource === 'local-server'
              ? MAX_VISIBLE_BATCH_SEGMENTS
              : MAX_BATCH_SEGMENTS;
    const firstPriority = this.priorityOf(first);
    while (this.queue.size > 0 && batch.length < maxSegments) {
      const peeked = this.queue.peek();
      if (!peeked) break;
      const next = peeked.value;
      if (next.role !== 'page' || next.lang !== first.lang) break;
      if (next.solo) break;
      const nextRow = next.model?.commentRow;
      if (commentRow || nextRow) {
        if (!commentRow || !nextRow || previousCodeRow(nextRow) !== commentRow) break;
        commentRow = nextRow;
      }
      // Only the first visible heading starts alone. Later visible headings can join
      // short neighbours; each block remains its own segment in the request, so the
      // translation contract and the answer splitting do not change.
      if (next.heading && next.scopeRoot) break;
      if (
        next.heading &&
        next.band === 'visible' &&
        (!this.visibleHeadingStarted || !this.visibleProseStarted)
      ) {
        break;
      }
      if (
        !commentRow &&
        next.band === 'visible' &&
        next.kind === 'prose' &&
        !next.heading &&
        !this.visibleProseStarted
      ) {
        break;
      }
      if ((first.band === 'visible') !== (next.band === 'visible')) break;
      if (peeked.priority > firstPriority + PACK_PRIORITY_SLACK) break;
      const nextWire = wireTextOf(next);
      const added = estimateTokens(nextWire);
      const nextPlaceholders = openPlaceholderCount(nextWire);
      if (
        added > PACK_SEGMENT_TOKENS ||
        tokens + added > limit ||
        placeholders + nextPlaceholders > MAX_BATCH_PLACEHOLDERS
      ) {
        break;
      }
      this.queue.dequeue();
      next.state = 'running';
      batch.push(next);
      tokens += added;
      placeholders += nextPlaceholders;
    }

    if (batch.some((item) => item.heading && item.band === 'visible')) {
      this.visibleHeadingStarted = true;
    }
    if (batch.some((item) => item.band === 'visible' && item.kind === 'prose' && !item.heading)) {
      this.visibleProseStarted = true;
    }
    return batch;
  }

  /**
   * Initializes one attempt of a block. Owners use the returned pieces to build the
   * engine request; mirrors use the same layout so owner chunks can fan out by index.
   */
  private prepareAttempt(
    item: Live,
    pieces: { id: string; text: string }[] = expandSource(item),
  ): { id: string; text: string }[] {
    if (item.role === 'page' && item.model) {
      item.model.block.setAttribute('data-sakutto-pending', '1');
      // Claim the block when the request starts, not when its first text is painted.
      // Smooth mode holds every token until the final, and sentence mode holds
      // unterminated text on slow and below-fold blocks: without this mark a page
      // edit in that window is invisible to onMutations and the stale final lands.
      this.claim(item, item.model);
      // The source is still on the page here, so measure the blocks that will write
      // a decoded chunk at once and hold their height before the first token arrives.
      // Nothing under them may move while the words come in. Blocks that keep their
      // source until a whole sentence reserve just before that write instead: a page
      // of labels and sidebar chrome should not hold a queue of layout reads in front
      // of the first request.
      if (this.prefs.reveal === 'sentence' && this.firstChunkImmediate(item)) {
        this.revealer.reserve(item.model.block);
      }
    }
    item.firstPieceAt = null;
    delete item.firstChunkGeneration;
    delete item.fastFlushAt;
    delete item.fastFlushLength;
    item.partSource = pieces.map((piece) => piece.text.length);
    item.partAlone = pieces.map(
      (piece) => piece.text.includes('\n') || estimateTokens(piece.text) > PACK_SEGMENT_TOKENS,
    );
    const preserve =
      item.partText.length === pieces.length && (item.failures > 0 || item.partFinal.some(Boolean));
    const previousOutput = item.partOutput ?? [];
    item.partFinal = pieces.map((_, index) => (preserve ? item.partFinal[index] === true : false));
    item.partError = pieces.map((_, index) => (preserve ? item.partError[index] === true : false));
    if (preserve) {
      // A retry restarts unfinished pieces, so their half-decoded text must go;
      // otherwise attempt two appends onto the fragment attempt one left behind.
      item.partText = pieces.map((_, index) =>
        item.partFinal[index] === true ? (item.partText[index] ?? '') : '',
      );
      item.partOutput = pieces.map((_, index) =>
        item.partFinal[index] === true ? (previousOutput[index] ?? '') : '',
      );
      // The matching high-water marks must go too: a retry's first clause is not an
      // extension of the failed attempt's fragment and would otherwise be rejected
      // until the final settle, leaving the stale fragment on the page.
      this.keepFinalShownParts(item);
    } else {
      item.partText = pieces.map(() => '');
      item.partOutput = pieces.map(() => '');
      // Every piece is requested again here, including after an engine abort that does
      // not burn a page retry. No mark from the interrupted attempt may block the
      // replacement's partials, so clear the high-water marks and any queued fast flush.
      this.keepFinalShownParts(item);
    }
    return pieces;
  }

  /**
   * Copies the engine-facing progress of a duplicate's representative. Each block still
   * expands the shared wire output through its own placeholder codec, so protected slots
   * are restored for the DOM node they belong to.
   */
  private copyCoalescedProgress(item: Live, leader: CoalescedResult): void {
    const output = leader.partOutput ?? [];
    const count = output.length;
    const wire = wireOf(item);
    item.partOutput = [...output];
    item.partFinal = [...leader.partFinal];
    item.partError = [...leader.partError];
    item.partText = output.map((raw, index) => {
      const final = item.partFinal[index] === true;
      return wire?.expand(raw, { first: index === 0, last: index === count - 1, final }) ?? raw;
    });
    item.engine = leader.engine;
    if (!output.some((part) => part.length > 0)) return;
    item.firstPieceAt = leader.firstPieceAt;
    item.lastPieceAt = leader.lastPieceAt;
    if (leader.traceRequestedAt !== undefined) item.traceRequestedAt ??= leader.traceRequestedAt;
    if (leader.traceTokenAt !== undefined) item.traceTokenAt ??= leader.traceTokenAt;
  }

  private reusableCoalescedResult(leader: Live): boolean {
    return (
      leader.state === 'done' &&
      leader.translation.trim().length > 0 &&
      leader.partFinal.length > 0 &&
      leader.partFinal.every(Boolean) &&
      leader.partOutput !== undefined &&
      leader.partOutput.length === leader.partFinal.length &&
      this.endedEarly.get(leader) === undefined
    );
  }

  /** Gives a later duplicate the finished answer of the same input without another IPC. */
  private adoptFinishedCoalesced(item: Live, leader: Live, key: string): boolean {
    if (!this.reusableCoalescedResult(leader)) return false;
    return this.adoptCoalescedResult(item, leader, key);
  }

  private storeCoalescedResult(item: Live): void {
    if (
      item.role !== 'page' ||
      !item.model ||
      item.partError.some(Boolean) ||
      !this.reusableCoalescedResult(item)
    ) {
      return;
    }
    const key = this.coalesceKeys.get(item);
    if (!key || !item.partOutput) return;
    this.storedCoalesced.delete(key);
    this.storedCoalesced.set(key, {
      partOutput: [...item.partOutput],
      partFinal: [...item.partFinal],
      partError: [...item.partError],
      engine: item.engine,
      firstPieceAt: item.firstPieceAt,
      lastPieceAt: item.lastPieceAt,
      ...(item.traceRequestedAt !== undefined ? { traceRequestedAt: item.traceRequestedAt } : {}),
      ...(item.traceTokenAt !== undefined ? { traceTokenAt: item.traceTokenAt } : {}),
    });
    while (this.storedCoalesced.size > MAX_STORED_COALESCED_RESULTS) {
      const oldest = this.storedCoalesced.keys().next().value;
      if (oldest === undefined) break;
      this.storedCoalesced.delete(oldest);
    }
  }

  private adoptCoalescedResult(item: Live, result: CoalescedResult, key: string): boolean {
    if (!result.partOutput) return false;
    const pieces = expandSource(item);
    if (pieces.length !== result.partFinal.length) return false;
    this.prepareAttempt(item, pieces);
    this.copyCoalescedProgress(item, result);
    this.complete(item);
    // A broken-placeholder final requeues a flattened attempt inside complete(). That
    // attempt is already scheduled under its new key, so this adoption is handled either
    // way and the caller must not enqueue the block a second time.
    if (item.state === 'done' && this.coalesceKey(item) === key) {
      this.coalesceKeys.set(item, key);
    }
    return true;
  }

  /** Attaches a newly scanned duplicate to a request that is already decoding. */
  private joinRunningCoalesced(item: Live, leader: Live): boolean {
    const entry = [...this.inflightBatches].find((batch) => batch.owners.includes(leader));
    if (!entry) return false;
    if (leader.partOutput === undefined || leader.partOutput.length !== leader.partFinal.length) {
      return false;
    }
    const pieces = expandSource(item);
    if (pieces.length !== leader.partFinal.length) return false;

    this.prepareAttempt(item, pieces);
    this.copyCoalescedProgress(item, leader);
    item.state = 'running';
    item.batchToken = leader.batchToken;
    entry.items.push(item);
    let mirrors = entry.mirrors.get(leader);
    if (!mirrors) {
      mirrors = new Set();
      entry.mirrors.set(leader, mirrors);
    }
    mirrors.add(item);
    if (item.partFinal.length > 0 && item.partFinal.every(Boolean)) {
      this.complete(item);
    } else if (item.partText.some((part) => part.trim().length > 0)) {
      this.queuePaint(item);
    }
    return true;
  }

  private async runBatch(entry: InflightBatch): Promise<void> {
    const { controller, owners: batch, priority } = entry;
    const pageSignal = this.pageController?.signal ?? null;
    const signal = pageSignal
      ? AbortSignal.any([pageSignal, controller.signal])
      : controller.signal;
    const token = ++this.nextBatchToken;
    for (const item of entry.items) item.batchToken = token;
    const requests: { id: string; text: string }[] = [];
    const owners = new Map<string, Live>();
    const requestOwners = new Set(batch);

    for (const item of entry.items) {
      const pieces = this.prepareAttempt(item);
      if (!requestOwners.has(item)) continue;
      for (const piece of pieces) {
        const index = partIndex(piece.id);
        if (item.partFinal[index]) continue;
        requests.push(piece);
        owners.set(piece.id, item);
      }
    }

    if (requests.length === 0) {
      for (const item of entry.items) {
        if (item.partFinal.length > 0 && item.partFinal.every(Boolean)) this.complete(item);
      }
      return;
    }

    this.markPerfDirty();
    this.work.batches += 1;
    this.work.pieces += requests.length;
    const engineStarted = performance.now();
    for (const item of owners.values()) item.traceRequestedAt ??= engineStarted;
    if (this.firstRequestAt === null) {
      this.firstRequestAt = engineStarted;
      this.writePerf(true);
    }
    let abortedByEngine = false;

    try {
      for await (const chunk of this.engine.translate(
        requests,
        this.optionsFor(batch, priority, signal),
      )) {
        if (signal.aborted) return;
        entry.streaming = true;
        const item = owners.get(chunk.id);
        if (!item || item.batchToken !== token) continue;
        const index = partIndex(chunk.id);
        const targets = [item, ...(entry.mirrors.get(item) ?? [])];
        for (const target of targets) {
          this.acceptChunk(entry, batch, target, index, chunk, token, signal, target === item);
        }
      }
    } catch (error) {
      // Unfinished blocks are retried below. Abort keeps the previous text.
      if (isAbortError(error)) {
        abortedByEngine = true;
      } else if (isModelChangedError(error)) {
        for (const item of entry.items) {
          if (item.batchToken !== token || item.state !== 'running') continue;
          this.discardUnfinishedPaint(item);
        }
      } else if (!signal.aborted && isLocalServerError(error)) {
        this.serverFault = true;
        if (this.labels.engineFailed) this.overlay.showStatus(this.labels.engineFailed);
      } else if (!signal.aborted && isFolderPermissionError(error)) {
        this.noteFolderPermission();
      }
    } finally {
      this.work.engineMs += Math.round(performance.now() - engineStarted);
      this.markPerfDirty();
      // The last `complete()` of this batch already ran inside the loop above, before this
      // time was added, so the payload has to be rewritten once the batch's cost is known.
      this.writePerf();
      const sessionStopped = pageSignal?.aborted === true;
      for (const item of entry.items) {
        if (item.batchToken !== token || item.state !== 'running') {
          if (item.batchToken === token) this.showSelectionFailure(item, signal);
          continue;
        }
        if (signal.aborted && (sessionStopped || !abortedByEngine)) {
          item.state = item.translation.length > 0 ? 'done' : 'idle';
          item.model?.block.removeAttribute('data-sakutto-pending');
          this.showSelectionFailure(item, signal);
          continue;
        }
        if (abortedByEngine && !sessionStopped && item.role === 'page') {
          // Caption preemption (and other engine aborts) must not burn page retries.
          item.state = 'idle';
          this.enqueue(item, true);
          continue;
        }
        if (signal.aborted) {
          item.state = item.translation.length > 0 ? 'done' : 'idle';
          item.model?.block.removeAttribute('data-sakutto-pending');
          this.showSelectionFailure(item, signal);
          continue;
        }
        if (this.folderPermissionFault) {
          item.state = 'idle';
          item.model?.block.removeAttribute('data-sakutto-pending');
          if (item.role === 'selection' && item === this.selection) {
            this.beginFolderGrantWait();
          }
          continue;
        }
        if (item.partFinal.length > 0 && item.partFinal.every(Boolean)) {
          this.complete(item);
          continue;
        }
        if (item.role === 'page' && item.failures < MAX_PAGE_FAILURES) {
          item.failures += 1;
          // Retry alone. A packed request that failed may have done so because of one of
          // its neighbours, so packing the same group again would fail the same way and
          // take every block in it down with it.
          item.solo = true;
          item.state = 'idle';
          this.enqueue(item, true);
          continue;
        }
        if (item.role === 'selection') {
          item.state = item.translation.length > 0 ? 'done' : 'idle';
          item.model?.block.removeAttribute('data-sakutto-pending');
          this.showSelectionFailure(item, signal);
          continue;
        }
        this.settleFailed(item);
      }
    }
  }

  /** Applies one owner chunk to that owner or to one duplicate sharing its request. */
  private acceptChunk(
    entry: InflightBatch,
    batch: readonly Live[],
    item: Live,
    index: number,
    chunk: TranslationChunk,
    token: number,
    signal: AbortSignal,
    requestOwner: boolean,
  ): void {
    const wire = wireOf(item);
    if (item.state !== 'running') {
      // A line that was finished when the next line of its request began. The request
      // answers for it now; that answer counts where it says something else.
      if (chunk.final !== undefined && this.endedEarly.get(item) === token) {
        const final = wire?.expand(chunk.final, wirePiece(item, index, true)) ?? chunk.final;
        this.correctLine(item, final, chunk.error === true, token, signal);
      }
      return;
    }
    if (chunk.engine) item.engine = chunk.engine;
    if (chunk.textDelta !== undefined) {
      const firstChunk = item.firstPieceAt === null;
      const output = item.partOutput ?? [];
      item.partOutput = output;
      // The tags come back for the whole text so far: a chunk can end inside a tag.
      const sent = (chunk.restart === true ? '' : (output[index] ?? '')) + chunk.textDelta;
      output[index] = sent;
      item.partText[index] = wire ? wire.expand(sent, wirePiece(item, index, false)) : sent;
      if (requestOwner && item.firstPieceAt === null && chunk.textDelta.length > 0) {
        this.endLineBefore(entry, batch, item, token);
      }
      item.firstPieceAt ??= performance.now();
      if (chunk.textDelta.length > 0) {
        if (item.traceTokenAt === undefined) {
          item.traceTokenAt = performance.now();
          this.markPerfDirty();
        }
        if (this.firstTokenAt === null) {
          this.firstTokenAt = performance.now();
          this.writePerf(true);
        }
        item.lastPieceAt = performance.now();
        if (this.pieceFor !== item) {
          this.otherPieceAt = this.pieceAt;
          this.pieceFor = item;
        }
        this.pieceAt = item.lastPieceAt;
      }
      // Text that is kept back needs no frame.
      if (this.holdsBack(item)) this.noteLiveRate();
      else if (
        this.prefs.reveal === 'sentence' &&
        (this.fastVisible(item) || (firstChunk && this.firstChunkImmediate(item)))
      ) {
        // The first visible word must not wait for a paint frame: on a busy page the
        // frame can be far behind the 40 ms decode budget. Write in this turn, both
        // for a fast block and for the first chunk of any other block on the screen.
        // A heading or a third paragraph used to hold that chunk until its sentence
        // ended, which made the page's first paint late and bimodal. paintVisibleTokens
        // still holds later partials to a clause or budget, and arms the flush timer
        // from the write it just made, so the timer fires at the deadline. Other
        // visible blocks go back to sentence discipline after their first chunk.
        this.paint(item, true);
        this.noteTiming();
        this.noteLiveRate();
      } else this.queuePaint(item);
    }
    if (chunk.final !== undefined) {
      const output = item.partOutput ?? [];
      item.partOutput = output;
      output[index] = chunk.final;
      item.partText[index] = wire?.expand(chunk.final, wirePiece(item, index, true)) ?? chunk.final;
      item.partFinal[index] = true;
      if (chunk.error === true) item.partError[index] = true;
      if (item.partFinal.every(Boolean)) {
        this.notePace(item);
        if (item.partError.length > 0 && item.partError.every(Boolean)) {
          this.markUntranslated(item, signal);
        } else {
          this.complete(item);
        }
      } else if (this.holdsBack(item)) this.noteLiveRate();
      else this.queuePaint(item);
    }
  }

  /**
   * A retry answers every unfinished piece afresh. Keep only the high-water marks of
   * pieces that finished: an old mark would reject the replacement's partials and hold
   * the previous attempt's fragment on the page until the final settle. A fast-path
   * flush queued for that fragment belongs to the discarded attempt as well.
   */
  private keepFinalShownParts(item: Live): void {
    this.cancelFastFlush(item);
    item.paintAttempt = (item.paintAttempt ?? 0) + 1;
    const shown = item.sentenceShownParts;
    if (!shown) return;
    const kept = shown.map((text, index) => (item.partFinal[index] === true ? text : ''));
    if (kept.some((text, index) => text !== shown[index])) item.abandonedShown = true;
    if (kept.some((text) => text.length > 0)) item.sentenceShownParts = kept;
    else delete item.sentenceShownParts;
  }

  /**
   * Drop half-decoded fragments as soon as the host reports a model change. Finished
   * pieces stay; they were cached under the previous model id. Unfinished paint is
   * restored immediately so the page does not keep showing "こん" until the retry.
   */
  private discardUnfinishedPaint(item: Live): void {
    const pieces = expandSource(item);
    item.partText = pieces.map((_, index) =>
      item.partFinal[index] === true ? (item.partText[index] ?? '') : '',
    );
    // What had arrived of the unfinished pieces goes with their text.
    item.partOutput = pieces.map((_, index) =>
      item.partFinal[index] === true ? (item.partOutput?.[index] ?? '') : '',
    );
    // A shown clause/token fragment is not a finished sentence. Leaving its high-water
    // mark would make the repaint re-write it and reject every retry partial whose text
    // does not extend that fragment, freezing the block until the final settle.
    delete item.sentenceShownParts;
    item.paintAttempt = (item.paintAttempt ?? 0) + 1;
    this.cancelFastFlush(item);
    this.dirty.delete(item);
    if (item.partFinal.some(Boolean) && item.partText.some((part) => part.trim().length > 0)) {
      this.paint(item, true);
      return;
    }
    if (item.model) this.resetLive(item);
  }

  /**
   * Keeps any finished sentences and lets the page counter move past a block that will not
   * complete. Only pieces that actually finished are kept; a half-decoded fragment is not a
   * translation, so that piece falls back to the source text instead.
   */
  private settleFailed(item: Live): void {
    const pieces = expandSource(item);
    const keep = pieces.map((_, index) =>
      item.partFinal[index] === true ? (item.partText[index]?.trim() ?? '') : '',
    );
    if (!keep.some((part) => part.length > 0)) {
      // Nothing finished. Undo the partial paint so the block shows its source text
      // instead of a half-decoded fragment.
      // The page keeps showing source prose here, so it must not read as translated. A
      // block that exhausted its retries is the case the reported page hit: the requests
      // failed and the bar still said the page was done.
      if (item.model) {
        const block = item.model.block;
        this.changingReveal(() => {
          this.resetLive(item);
          // The optimistic partial text is gone now: record the source the reader sees,
          // otherwise skippedProse() mistakes the restored block for a page replacement.
          this.skippedBlocks.set(block, block.textContent ?? '');
        });
      }
      item.state = 'done';
      item.translation = '';
      item.partText = [];
      item.partFinal = [];
      item.partError = [];
      item.engine = null;
      item.model?.block.removeAttribute('data-sakutto-pending');
      this.publishState();
      return;
    }
    const wire = wireOf(item);
    item.partText = pieces.map((piece, index) => {
      const text = keep[index] ?? '';
      if (text.length > 0) return text;
      // The source of the piece, with the tags its request left out.
      const first = index === 0;
      const last = index === pieces.length - 1;
      return wire?.expand(piece.text, { first, last, final: true }) ?? piece.text;
    });
    item.partFinal = item.partText.map(() => true);
    this.complete(item);
  }

  /**
   * A piece whose CPU retry was also collapsed keeps its source text. That is
   * not a translation, so the block is counted like any other failed job and
   * the bar uses `pagePartial` / selectionFailed.
   */
  private markUntranslated(item: Live, signal: AbortSignal): void {
    if (item.role === 'page' && item.model) {
      const block = item.model.block;
      this.changingReveal(() => {
        this.resetLive(item);
        // Capture the restored source, not the optimistic translation that may have
        // been painted before the request reported its error.
        this.skippedBlocks.set(block, block.textContent ?? '');
      });
    }
    item.state = 'done';
    item.translation = '';
    item.partText = [];
    item.partFinal = [];
    item.partError = [];
    item.engine = null;
    item.model?.block.removeAttribute('data-sakutto-pending');
    this.showSelectionFailure(item, signal);
    this.publishState();
  }

  private showSelectionFailure(item: Live, signal: AbortSignal): void {
    if (signal.aborted || item.role !== 'selection' || item !== this.selection || !item.rect)
      return;
    if (!this.selectionShown || item.translation.trim().length > 0) return;
    this.overlay.showSelection(
      item.rect,
      this.labels.selectionFailed,
      null,
      false,
      this.prefs.targetLanguage,
      // The failure notice is not a translation; the copy control stays off for it.
      true,
    );
  }

  private complete(item: Live): void {
    if (item.role === 'page' && !this.active) return;
    const parts = partsWithSourceForEmpty(item);
    let translated: string;
    if (item.selectionBlockInputs) {
      let offset = 0;
      const translations = item.selectionBlockInputs.map(({ pieces, breakMap }) => {
        const answers = parts
          .slice(offset, offset + pieces.length)
          .map((part, index) => (item.partError[offset + index] ? '' : part.trim()));
        offset += pieces.length;
        if (!answers.some(Boolean)) return '';
        const text = joinTranslatedSentences(
          answers.map((answer, index) => answer || pieces[index]!),
          this.prefs.targetLanguage,
        );
        return breakMap
          ? applyPlainTextLineBreaks(
              breakMap.modelText,
              text,
              breakMap,
              this.prefs.plainTextLineBreaks ?? 'none',
            )
          : text;
      });
      item.selectionBlockTranslations = translations.map((text) => stripPlaceholderTokens(text));
      translated = translations.filter(Boolean).join('\n\n');
    } else if (item.linePieces && parts.length > 0) {
      // One request per source line: put the original breaks back rather than gluing
      // the answers into one paragraph. Blank lines live in `lineBreak`, not in a part.
      translated = joinLinePieces(item, parts);
    } else {
      const joined = joinTranslatedSentences(
        parts.map((part) => part.trim()).filter((part) => part.length > 0),
        this.prefs.targetLanguage,
      );
      translated = joined.length > 0 ? joined : parts.join('');
    }
    if (item.role === 'selection' && item.plainBreakMap && !item.selectionBlockInputs) {
      translated = applyPlainTextLineBreaks(
        item.plainBreakMap.modelText,
        translated,
        item.plainBreakMap,
        this.prefs.plainTextLineBreaks ?? 'none',
      );
    }
    const markup = this.acceptTranslation(item, translated);
    if (markup === 'retry') return;
    if (item.role === 'page' && item.source.length >= 40) {
      const ratio = translated.length / item.source.length;
      this.outputRatio = this.outputRatio === null ? ratio : this.outputRatio * 0.8 + ratio * 0.2;
    }
    item.translation = markup;
    item.state = 'done';
    if (this.scope !== null) this.storeCoalescedResult(item);
    if (item.translation.trim().length > 0) this.paint(item, false);
    else if (item.selectionBlockInputs && item === this.selection && this.selectionShown) {
      this.revealSelection();
    } else item.model?.block.removeAttribute('data-sakutto-pending');
    // Whatever was or was not painted, the block is no longer filling in.
    if (item.model) this.revealer.release(item.model.block);
    this.noteTiming(item);
    this.noteProgressDirty();
    this.publishState('progress');
  }

  private acceptTranslation(item: Live, output: string): string | 'retry' {
    if (item.role === 'selection') {
      return stripPlaceholderTokensNotInSource(output, item.source);
    }
    if (!item.model?.placeholder || item.flatten) {
      return stripPlaceholderTokens(output);
    }
    const verdict = assessTranslation(
      restoreDroppedPieces(output, item.model),
      placeholderIds(item.model),
    );
    if (verdict.ok) return verdict.text;
    if (item.attempts < 1) {
      item.attempts += 1;
      item.flatten = true;
      item.partText = [];
      item.partFinal = [];
      item.partError = [];
      item.translation = '';
      item.state = 'idle';
      // The flattened retry requests every piece afresh. A mark left by the discarded
      // translation would reject its partials, and a fast-path flush queued for that
      // fragment must not fire after the retry starts.
      delete item.sentenceShownParts;
      this.cancelFastFlush(item);
      item.model.block.setAttribute('data-sakutto-pending', '1');
      this.enqueue(item, true);
      return 'retry';
    }
    return verdict.plain;
  }

  private optionsFor(
    batch: readonly Live[],
    priority: number,
    signal: AbortSignal,
  ): TranslateOptions {
    const languages = new Set(batch.map((item) => item.lang));
    const source = languages.size === 1 ? [...languages][0] : null;
    const glossary = placeholderGlossary(
      batch,
      (this.prefs.glossary ?? []).filter(
        (entry) => entry.source.trim().length > 0 && entry.target.trim().length > 0,
      ),
    );
    const context = this.contextFor(batch[0]);
    const visibleProse =
      priority < 24 &&
      batch.some((item) => item.role === 'page' && item.kind === 'prose' && !item.heading);
    const isSelection = batch.some((item) => item.role === 'selection');
    const eager = isSelection || (this.eagerOnce && visibleProse);
    if (this.eagerOnce && visibleProse) this.eagerOnce = false;

    return {
      tgt: this.prefs.targetLanguage,
      form: this.prefs.form,
      priority,
      signal,
      ...(source ? { src: source } : {}),
      ...(glossary.length > 0 ? { glossary } : {}),
      ...(context ? { context } : {}),
      ...(eager ? { eager: true } : {}),
      ...(isSelection ? { preempt: true } : {}),
    };
  }

  private async rememberAlways(): Promise<void> {
    if (this.prefs.auto === 'always' || this.grantPending) return;
    this.grantPending = true;
    try {
      const granted = await this.onGrantSite?.();
      if (granted !== true) return;
      this.prefs = { ...this.prefs, auto: 'always' };
      this.publishState();
      await this.onSitePatch?.({ auto: 'always' });
    } catch {
      // A failed save leaves the site on its previous choice.
    } finally {
      this.grantPending = false;
    }
  }

  private contextFor(item: Live | undefined): string | undefined {
    if (!this.prefs.context || !item || item.role !== 'page') return undefined;
    const title = this.doc.title.trim();
    const previous = [...this.live.values()].find(
      (candidate) => candidate.index === item.index - 1,
    );
    const parts = [title, previous?.plain ?? '']
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length === 0) return undefined;
    return parts.join('\n').slice(0, 500);
  }

  /**
   * Background tabs do not run requestAnimationFrame, so a block that finishes
   * while hidden is painted when the tab returns.
   */
  private queuePaint(item: Live): void {
    this.dirty.add(item);
    if (this.frameQueued) return;
    this.frameQueued = true;
    const generation = this.paintGeneration;
    this.scheduleFrame(() => {
      if (generation !== this.paintGeneration) {
        this.frameQueued = false;
        return;
      }
      this.frameQueued = false;
      const items = [...this.dirty];
      this.dirty.clear();
      for (const dirty of items) {
        if (dirty.state === 'idle') continue;
        if (dirty.role !== 'selection' && !this.active) continue;
        this.paint(dirty, dirty.state !== 'done');
      }
      this.noteTiming();
      this.noteLiveRate();
    });
  }

  /**
   * A write held back by the fast-path budget needs a wake-up of its own: if the decoder
   * stalls, no later chunk queues a paint and decoded text would stay hidden past the
   * budget. A timer, rather than only a frame, also runs in a background tab.
   */
  private scheduleFastFlush(item: Live): void {
    if (item.fastFlushTimer !== undefined) return;
    const generation = this.paintGeneration;
    const age = performance.now() - (item.fastFlushAt ?? item.firstPieceAt ?? performance.now());
    item.fastFlushTimer = (this.doc.defaultView ?? globalThis).setTimeout(
      () => {
        item.fastFlushTimer = undefined;
        if (generation !== this.paintGeneration || !this.active) return;
        if (item.state !== 'running' && item.state !== 'queued') return;
        this.paint(item, true);
      },
      Math.max(0, FAST_FLUSH_MS - age),
    );
  }

  private cancelFastFlush(item: Live): void {
    if (item.fastFlushTimer === undefined) return;
    clearTimeout(item.fastFlushTimer);
    item.fastFlushTimer = undefined;
  }

  /**
   * `direct` writes a finished translation at once. It is for text the reader has already
   * seen, such as a repaint after the display mode changed.
   */
  private paint(item: Live, partial: boolean, direct = false): void {
    let text = partial ? partialText(item, this.prefs.targetLanguage) : item.translation;
    if (text.trim().length === 0) return;

    if (item.role === 'selection') {
      if (item !== this.selection || !item.rect) return;
      // Prefetch completes without revealing the popup; only an explicit selection replaces.
      if (!this.selectionShown) return;
      if (partial && item.selectionBlockInputs) return;
      if (!partial && this.prefs.selectionReplace) {
        if (this.replaceSelectionInPlace(item, stripPlaceholderTokens(text))) return;
      }
      this.overlay.showSelection(
        item.rect,
        stripPlaceholderTokensNotInSource(text, item.source),
        item.engine,
        false,
        this.prefs.targetLanguage,
      );
      return;
    }

    const model = item.model;
    if (!model || !this.active) return;
    if (model.placeholder && !item.flatten && !partial) {
      const verdict = assessTranslation(text, placeholderIds(model));
      if (!verdict.ok) return;
      text = verdict.text;
    } else {
      text = stripPlaceholderTokens(text);
    }

    const bilingual = this.prefs.display === 'bilingual' && this.keepsOriginalVisible(item);
    if (!direct && this.prefs.reveal === 'sentence') {
      const instant = this.firstOnScreen(item);
      if (partial && this.fastVisible(item)) {
        // On screen the reader is watching the block. Write decoded text into its
        // reserved box at clause boundaries (or on the decode budget) instead of waiting
        // for a sentence terminator: a long first sentence made the first visible word
        // slower than stream mode. We are already in a paint frame here, so no extra
        // frame stands before first paint.
        this.paintVisibleTokens(item, model, bilingual);
        return;
      }
      if (partial) {
        if (this.paintSentences(item, model, bilingual)) return;
      } else if (item.streamed) {
        // Sentence writes create the bilingual line while the reader is already
        // reading it. Fading the block at the final settle would fade that line
        // through its ancestor, so release the reservation and write without a
        // focus animation. Only a line created by this final write is new.
        const hadLine = bilingual && model.block.querySelector(':scope > sakutto-line') !== null;
        const added = bilingual
          ? () => model.block.querySelector(':scope > sakutto-line')
          : undefined;
        const fast = this.fastVisible(item);
        // The first body paragraph has already painted many times into its reservation.
        // Dropping its motion entirely would make settle() measure and glide the whole
        // screen; keep the cheap in-place fade. Other first blocks keep the instant settle.
        const motion =
          (bilingual && hadLine) || (instant && !fast)
            ? undefined
            : {
                kind: revealKind(item),
                ...(added ? { added } : {}),
                // The above-fold path only needs a cheap fade at the end. It has
                // already painted many times, so no glide/blur is worth the cost.
                ...(fast ? { cheap: true } : {}),
              };
        this.revealer.settle(
          model.block,
          () => this.write(item, model, text, false, bilingual),
          motion,
        );
        return;
      } else if (!instant && this.shown.get(model.block) !== shownAs(text, bilingual)) {
        this.offerReveal(item, model, text, bilingual);
        return;
      }
    } else if (!direct && this.prefs.reveal === 'smooth') {
      if (partial) {
        if (!item.streamed) {
          // The block keeps its source until its translation is finished, unless that takes
          // so long that the reader would be left without any sign of progress.
          if (this.holdsBack(item)) return;
          if (!bilingual) {
            this.offerStream(item, model);
            return;
          }
        }
      } else if (item.streamed) {
        if (!bilingual) {
          this.revealer.settle(model.block, () => {
            this.write(item, model, text, false, false);
          });
          return;
        }
      } else if (this.shown.get(model.block) !== shownAs(text, bilingual)) {
        this.offerReveal(item, model, text, bilingual);
        return;
      }
    }
    this.write(item, model, text, partial, bilingual);
  }

  /**
   * Whether a page block is body copy inside the viewport and can show text as it decodes.
   * A heading is 'prose' to the segment builder, but it is not a paragraph a reader waits
   * to read: counting it here used to spend the whole two-block budget on a title and a
   * byline, leaving a long first paragraph in sentence mode. Below the fold sentence mode
   * still writes one finished sentence at a time, so a scroll never reveals a half-written
   * sentence.
   */
  private fastVisible(item: Live): boolean {
    if (item.role !== 'page' || item.band !== 'visible' || item.kind !== 'prose' || item.heading) {
      return false;
    }
    if (!item.bodyProse) return false;
    let ahead = 0;
    for (const other of this.live.values()) {
      if (other === item || other.role !== 'page' || other.band !== 'visible') continue;
      if (other.kind !== 'prose' || other.heading || other.index >= item.index) continue;
      // A tag, tab or short label is not a paragraph the reader waits for: on a model
      // card five of them before the lead used to spend the whole two-block budget.
      if (!other.bodyProse) continue;
      ahead += 1;
      if (ahead >= FAST_VISIBLE_BLOCKS) return false;
    }
    return true;
  }

  /**
   * Whether this block's first decoded chunk goes straight to the page. Body copy and
   * headings are what a reader meets on arrival; a tab, a tag or a sidebar label keeps
   * its source until a whole sentence, because writing a half-word there moves the
   * labels beside it without helping the first painted paragraph.
   */
  private firstChunkImmediate(item: Live): boolean {
    if (item.role !== 'page' || item.band !== 'visible') return false;
    // A title in a page header sits beside a byline and a date in a flex line. Writing
    // half of it there moves those labels sideways; that fixture's first paragraph is
    // already on the fast path, so the heading keeps its source until a sentence ends.
    if (item.heading && item.model?.block.closest('header')) return false;
    return item.heading || item.bodyProse;
  }

  /**
   * Writes partial text decoded so far into a visible block, without waiting for its first
   * sentence to end. The height was reserved when the request started, so the text under
   * the block stays where it was. This is called from a paint frame, the same frame stream
   * mode uses for its first write.
   *
   * The first text of a block is never held back. After that, a write waits for a clause
   * boundary, a short decode budget or a character budget: a model that emits one token
   * per frame must not make the reserved box relayout on every token, but a long first
   * sentence must not keep the reader waiting for its terminator either.
   */
  private paintVisibleTokens(item: Live, model: SegmentModel, bilingual: boolean): void {
    // Unlike partialText(), which drops empty pieces, this reads pieces in order and
    // stops at the first one that has not started: a later piece may never appear
    // before the one before it. Unfinished text is kept, so the first visible tokens
    // still arrive as early as stream mode's.
    const parts = visiblePartialParts(item);
    const advanced = extendShownParts(parts, item.sentenceShownParts);
    if (advanced === null) return;
    const text = joinSentenceParts(item, advanced.parts, this.prefs.targetLanguage);
    if (text.trim().length === 0) return;
    if (item.streamed && !this.fastFlushDue(item, text)) {
      this.scheduleFastFlush(item);
      return;
    }
    this.cancelFastFlush(item);
    if (!item.streamed) {
      this.claim(item, model);
      this.revealer.reserve(model.block);
    }
    // Only advance the high-water mark when the text really goes to the page. A write
    // held back by the budget is recomputed from the pieces on the next paint frame.
    item.sentenceShownParts = advanced.shown;
    item.fastFlushAt = performance.now();
    item.fastFlushLength = text.length;
    this.write(item, model, text, true, bilingual);
  }

  /** Whether a held-back fast-path write is due now. */
  private fastFlushDue(item: Live, text: string): boolean {
    if (endsOnClause(text)) return true;
    const now = performance.now();
    if (now - (item.fastFlushAt ?? item.firstPieceAt ?? now) >= FAST_FLUSH_MS) return true;
    return text.length - (item.fastFlushLength ?? 0) >= FAST_FLUSH_CHARS;
  }

  /**
   * Whether this is the first readable page block on the screen at the moment. A heading
   * above the lead paragraph must not give it the full settle motion: on a page with a
   * headline in the header that glide moved a screenful of markers and pushed CLS up.
   */
  private firstOnScreen(item: Live): boolean {
    if (item.role !== 'page' || item.band !== 'visible') return false;
    for (const other of this.live.values()) {
      if (
        other !== item &&
        other.role === 'page' &&
        other.band === 'visible' &&
        !other.heading &&
        other.index < item.index
      ) {
        return false;
      }
    }
    return true;
  }

  /**
   * Sentence mode: writes the sentences of `text` that are finished, one frame at a time.
   * The block keeps its height from the first sentence until the final settle, so nothing
   * under it moves while the reader watches the translation arrive. Returns true when this
   * chunk has been dealt with.
   */
  private paintSentences(item: Live, model: SegmentModel, bilingual: boolean): boolean {
    // The first decoded chunk of an on-screen block is the page's first painted word
    // on pages whose first sentence is long. It goes straight to the reserved box,
    // whether or not the chunk happens to end on a sentence. Waiting for a terminator,
    // a clause, a paint frame or a reveal offer made that word late. Later text of
    // this block goes back to sentence discipline.
    if (item.sentenceShownParts === undefined && this.firstChunkImmediate(item)) {
      if (this.writeFirstChunk(item, model, bilingual)) return true;
    }
    // Split each piece on its own: a terminator in a later piece may not close an
    // unfinished sentence in an earlier one, and a piece that has not started yet may
    // not be skipped. Pieces are translated in order and must appear in that order.
    const parts = finishedSentenceParts(
      item.partText.map((part) => stripPlaceholderTokens(part)),
      item.partFinal,
      this.prefs.targetLanguage,
    );
    // Once a sentence is on the page, an unfinished tail must not be written over it.
    // Neither may a restart's shorter prefix replace sentences already shown: each
    // piece keeps the longest prefix the reader has seen until the final settle.
    const advanced = extendShownParts(parts, item.sentenceShownParts);
    if (advanced === null) {
      this.dropAbandonedSentences(item, model, bilingual);
      return true;
    }
    const ready = joinSentenceParts(item, advanced.parts, this.prefs.targetLanguage);
    if (ready.length === 0) return true;
    if (item.sentenceShownParts === undefined) {
      this.claim(item, model);
      this.revealer.reserve(model.block);
    }
    item.sentenceShownParts = advanced.shown;
    const generation = this.paintGeneration;
    const attempt = item.paintAttempt ?? 0;
    const write = (): void => {
      if (generation !== this.paintGeneration || !this.active) return;
      if ((item.paintAttempt ?? 0) !== attempt) return;
      if (item.model !== model || !model.block.isConnected) return;
      if (item.state !== 'running' && item.state !== 'queued') return;
      if (ready.trim().length === 0) return;
      this.write(item, model, ready, true, bilingual);
    };
    // The paragraph the reader is looking at first is written at once. The rest share the
    // next frame, as the other page writes do.
    if (this.firstOnScreen(item)) write();
    else {
      this.revealer.offer({
        block: model.block,
        kind: revealKind(item),
        keepHeight: true,
        instant: true,
        apply: write,
      });
    }
    return true;
  }

  /**
   * Takes the sentences of an abandoned attempt off a block whose retry is streaming but has
   * no finished sentence to write over them yet. Sentence mode writes only whole sentences,
   * so they stayed up as if the retry had written them until its first sentence ended.
   * Finished pieces keep their text; with none, the block shows its source again.
   */
  private dropAbandonedSentences(item: Live, model: SegmentModel, bilingual: boolean): void {
    if (item.abandonedShown !== true) return;
    const kept = item.sentenceShownParts ?? [];
    const text = joinSentenceParts(item, kept, this.prefs.targetLanguage);
    if (text.trim().length > 0) this.write(item, model, text, true, bilingual);
    else this.resetLive(item);
  }

  /**
   * Writes the decoded prefix of a visible block before its first sentence ends. The
   * source is measured and its height held first, so a shorter translation cannot move
   * what is under the block while the reader watches the words arrive. The high-water
   * marks are the raw prefixes of this write, so the next finished sentence, which
   * grows out of the same text, replaces them. Returns false when there is no text yet.
   */
  private writeFirstChunk(item: Live, model: SegmentModel, bilingual: boolean): boolean {
    // A paint queued under an earlier display mode can reach here after resetLive()
    // dropped the shown mark. The first-chunk exception belongs to the generation that
    // decoded that chunk: once the generation changed, the block keeps its source until
    // a whole sentence is written, instead of regrowing the stale raw prefix. Keep the
    // ownership and state checks the other deferred writes use as well.
    if (
      !this.active ||
      item.model !== model ||
      !this.ownsBlock(item) ||
      (item.state !== 'running' && item.state !== 'queued')
    ) {
      return false;
    }
    if (
      item.firstChunkGeneration !== undefined &&
      item.firstChunkGeneration !== this.paintGeneration
    ) {
      return false;
    }
    const parts = visiblePartialParts(item);
    const advanced = extendShownParts(parts, item.sentenceShownParts);
    if (advanced === null) return false;
    const text = joinSentenceParts(item, advanced.parts, this.prefs.targetLanguage);
    if (text.trim().length === 0) return false;
    if (item.sentenceShownParts === undefined) {
      this.claim(item, model);
      this.revealer.reserve(model.block);
    }
    item.sentenceShownParts = advanced.shown;
    item.firstChunkGeneration = this.paintGeneration;
    this.write(item, model, text, true, bilingual);
    return true;
  }

  /** Whether an unfinished translation of this block stays unseen for now. */
  private holdsBack(item: Live): boolean {
    if (this.prefs.reveal !== 'smooth' || item.role !== 'page' || item.streamed) return false;
    // A line under the source is added when it is finished, however long that takes: the
    // source stays readable meanwhile, and a line that grows moves the page under it.
    if (this.prefs.display === 'bilingual' && this.keepsOriginalVisible(item)) return true;
    return !decodesSlowly(
      item,
      this.outputRatio ?? this.usualOutputRatio(item),
      this.pace,
      this.decodesAlone(item) || this.prefs.tier === 'c1',
    );
  }

  /**
   * Whether no other block has got text since this one got its first: one request is decoded
   * at a time, or nothing else is left. Nothing else on the screen changes meanwhile, and
   * the block's text comes steadily.
   */
  private decodesAlone(item: Live): boolean {
    if (item.firstPieceAt === null) return false;
    const other = this.pieceFor === item ? this.otherPieceAt : this.pieceAt;
    return other < item.firstPieceAt;
  }

  /**
   * Short lines share a request, and the request answers for all of them when it ends. The
   * text of a line is whole before that, though: as soon as the next line begins. With the
   * source kept until a translation is finished, a line would otherwise wait for every line
   * after it in the request, and the reader would see a screen of labels change all at once
   * where the text came line by line.
   */
  private endLineBefore(
    entry: InflightBatch,
    batch: readonly Live[],
    item: Live,
    token: number,
  ): void {
    if (this.prefs.reveal !== 'smooth' && this.prefs.reveal !== 'sentence') {
      return;
    }
    if (item.partAlone[0] === true) return;
    const line = batch[batch.indexOf(item) - 1];
    if (!line) return;
    for (const target of [line, ...(entry.mirrors.get(line) ?? [])]) {
      if (
        target.role !== 'page' ||
        target.state !== 'running' ||
        target.batchToken !== token ||
        target.partText.length !== 1 ||
        target.partAlone[0] === true ||
        target.partFinal[0] === true ||
        (target.partText[0] ?? '').trim().length === 0
      ) {
        continue;
      }
      // The line is whole, so the tags its request left out close here as on a final answer.
      const sent = target.partOutput?.[0];
      const wire = wireOf(target);
      if (wire && sent !== undefined) {
        target.partText[0] = wire.expand(sent, wirePiece(target, 0, true));
      }
      target.partFinal[0] = true;
      this.endedEarly.set(target, token);
      this.notePace(target);
      this.complete(target);
    }
  }

  /** Takes the request's own answer for a line that `endLineBefore` finished. */
  private correctLine(
    item: Live,
    final: string,
    failed: boolean,
    token: number,
    signal: AbortSignal,
  ): void {
    if (this.endedEarly.get(item) !== token) return;
    this.endedEarly.delete(item);
    if (!this.active || item.state !== 'done' || item.batchToken !== token) return;
    // The page may have replaced this block while the old request was still open.
    if (!this.ownsBlock(item)) return;
    const previous = item.partText[0] ?? '';
    if (failed) {
      // An error final carries fallback text, not a translation: honour it instead of
      // leaving the optimistic early text on the page.
      item.partText[0] = final;
      item.partFinal[0] = true;
      item.partError[0] = true;
      this.markUntranslated(item, signal);
      return;
    }
    if (final.trim() === previous.trim()) return;
    item.partText[0] = final;
    this.complete(item);
  }

  /** Whether this item still owns the block its request is painting. */
  private ownsBlock(item: Live): boolean {
    return !item.model || this.liveByBlock.get(item.model.block) === item;
  }

  /** How fast text comes, learned from a block that has just finished. */
  private notePace(item: Live): void {
    if (item.role !== 'page' || item.partText.length !== 1 || item.firstPieceAt === null) return;
    const span = item.lastPieceAt - item.firstPieceAt;
    const length = item.partText[0]?.length ?? 0;
    if (span < PACE_MIN_SPAN_MS || length === 0) return;
    const pace = length / span;
    this.pace = this.pace === null ? pace : this.pace * 0.7 + pace * 0.3;
  }

  /** Japanese, Chinese and Korean say in about half the letters what English says. */
  private usualOutputRatio(item: Live): number {
    const dense = /^(?:ja|zh|ko)\b/iu;
    const from = dense.test(item.lang ?? '');
    const to = dense.test(this.prefs.targetLanguage);
    return from === to ? 1 : to ? 0.5 : 2;
  }

  private offerReveal(item: Live, model: SegmentModel, text: string, bilingual: boolean): void {
    const generation = this.paintGeneration;
    this.claim(item, model);
    this.revealer.offer({
      block: model.block,
      kind: revealKind(item),
      apply: () => {
        if (generation !== this.paintGeneration || !this.active) return;
        if (item.state !== 'done' || item.model !== model || !model.block.isConnected) return;
        if (!this.ownsBlock(item)) return;
        this.write(item, model, text, false, bilingual);
      },
      ...(bilingual ? { added: () => model.block.querySelector(':scope > sakutto-line') } : {}),
      ...(this.endsPage(item) ? { last: true } : {}),
    });
  }

  /** Whether no other block of the page is waiting for its translation. */
  private endsPage(item: Live): boolean {
    for (const other of this.live.values()) {
      if (other === item || other.role !== 'page') continue;
      if (other.state === 'queued' || other.state === 'running') return false;
    }
    return true;
  }

  /**
   * A block that decodes slowly shows what there is so far and fills in from there. It keeps
   * its height meanwhile, so the page under it stays where it is until the text is finished.
   */
  private offerStream(item: Live, model: SegmentModel): void {
    const generation = this.paintGeneration;
    const attempt = item.paintAttempt ?? 0;
    this.claim(item, model);
    this.revealer.offer({
      block: model.block,
      kind: revealKind(item),
      keepHeight: true,
      apply: () => {
        if (generation !== this.paintGeneration || !this.active) return;
        if ((item.paintAttempt ?? 0) !== attempt) return;
        if (item.model !== model || !model.block.isConnected) return;
        // Finished or given up meanwhile: what is on the page now is newer than these pieces.
        if (item.state !== 'running' && item.state !== 'queued') return;
        const text = stripPlaceholderTokens(partialText(item, this.prefs.targetLanguage));
        if (text.trim().length === 0) return;
        this.write(item, model, text, true, false);
      },
    });
  }

  /**
   * Marks a block whose translation waits to be shown as one of ours, as the first streamed
   * piece used to. A change the page makes to it meanwhile is then noticed.
   */
  private claim(item: Live, model: SegmentModel): void {
    if (model.block.getAttribute('data-sakutto-id') === item.id) return;
    this.editDom(() => {
      model.block.setAttribute('data-sakutto-id', item.id);
    });
  }

  private write(
    item: Live,
    model: SegmentModel,
    text: string,
    partial: boolean,
    bilingual: boolean,
  ): void {
    // A virtualized row can be reclassified without a text mutation while a
    // translation is queued. Check the original token at the actual write,
    // including deferred, streaming and bilingual paints.
    const comment = model.githubComment;
    if (comment) {
      if (!this.ownsBlock(item) || item.model !== model) return;
      if (!isCurrentGitHubComment(model.block, comment)) {
        this.forgetLive(item, false);
        return;
      }
    }
    const writeAt = performance.now();
    if (item.traceWriteAt === undefined) {
      item.traceWriteAt = writeAt;
      this.markPerfDirty();
    }
    if (item.role === 'page' && this.firstDomWriteAt === null) {
      this.firstDomWriteAt = writeAt;
      this.writePerf(true);
    }
    // Every write replaces the whole text of the block, sentences of an abandoned attempt too.
    delete item.abandonedShown;
    this.editDom(() => {
      model.block.setAttribute('data-sakutto-id', item.id);
      if (item.engine) model.block.setAttribute('data-sakutto-engine', item.engine);

      if (bilingual) restoreBlockLanguage(model.block);
      else setBlockLanguage(model.block, this.prefs.targetLanguage);

      if (bilingual) {
        // A pre-wrap body is translated one source line per request. Keep each answer
        // on its own line while the rest are still decoding, including sentence-mode
        // partial writes that join their pieces with the source's own line breaks.
        const lineAligned = item.linePieces !== undefined && shouldPreserveNewlines(model.block);
        showBilingual(model, text, item.created, lineAligned);
        const line = model.block.querySelector(LINE_TAG);
        if (line instanceof HTMLElement) line.lang = this.prefs.targetLanguage;
        if (!partial || !model.placeholder) model.block.removeAttribute('data-sakutto-pending');
      } else if (partial) {
        removeTranslationUi(model.block);
        paintPlain(model, text, item.created);
        if (item.engine === 'chrome' || model.placeholder) {
          model.block.setAttribute('data-sakutto-pending', '1');
        }
      } else {
        removeTranslationUi(model.block);
        applyTranslation(model, text, item.created);
        model.block.removeAttribute('data-sakutto-pending');
      }
      this.remember(model, item.created);
    });
    this.pageTextWrites += 1;
    if (partial) {
      item.streamed = true;
      this.shown.delete(model.block);
    } else {
      item.lastPaintedAt = performance.now();
      this.recentlyWritten.add(item);
      this.shown.set(model.block, shownAs(text, bilingual));
    }
  }

  private repaintAll(): void {
    this.changingReveal(() => {
      // A display switch retires every paint queued under the old mode. Otherwise a
      // frame already queued by a decode turn runs after resetLive() cleared the shown
      // mark, and paintSentences() -> writeFirstChunk() regrows the stale raw prefix
      // as a bilingual line instead of holding the source until a whole sentence ends.
      this.invalidatePaints();
      this.revealer.clear();
      for (const item of this.live.values()) {
        if (!item.translation) {
          // A display switch removes the old partial paint and starts the hold over:
          // a block that streamed in replace mode must not grow a bilingual line.
          if (item.model) this.resetLive(item);
          continue;
        }
        this.paint(item, false, true);
      }
    });
  }

  private retranslate(): void {
    this.changingReveal(() => this.retranslateNow());
  }

  private retranslateNow(): void {
    this.revealer.clear();
    // What was learned about speed and length belongs to the language it was learned in.
    this.outputRatio = null;
    this.pace = null;
    this.invalidatePaints();
    this.abortRunning(false);
    this.clearCoalescing();
    if (this.active && !this.navigating && !this.pageController) {
      this.pageController = new AbortController();
    }
    if (this.active) this.doc.documentElement.lang = this.prefs.targetLanguage;
    const target = isPlamoOnlyTarget(this.prefs.targetLanguage)
      ? null
      : canonicalPageLanguage(this.prefs.targetLanguage);
    for (const item of [...this.live.values()]) {
      if (item.role !== 'page') continue;
      if (item.lang && target && item.lang === target) {
        this.forgetLive(item, true);
        continue;
      }
      if (item.model) this.resetLive(item);
      item.translation = '';
      item.engine = null;
      item.flatten = false;
      item.attempts = 0;
      item.failures = 0;
      item.reverted = false;
      item.quickReverts = 0;
      delete item.lastPaintedAt;
      item.partText = [];
      item.partFinal = [];
      item.partError = [];
      item.state = 'idle';
      this.enqueue(item, true);
    }
    this.pump();
  }

  private resetLive(item: Live): void {
    this.changingReveal(() => {
      if (!item.model) return;
      const model = item.model;
      const block = model.block;
      this.revealer.forget(block);
      this.shown.delete(block);
      item.streamed = false;
      delete item.sentenceShownParts;
      delete item.abandonedShown;
      delete item.fastFlushAt;
      delete item.fastFlushLength;
      this.cancelFastFlush(item);
      this.editDom(() => {
        restoreSegment(model, item.created);
        removeTranslationUi(block);
        for (const node of item.originalChildren) {
          if (node.parentNode === block) block.appendChild(node);
        }
        this.remember(model, item.created);
      });
    });
  }

  /**
   * Undo only the text this session's partial paint wrote, before a changed source is
   * rebuilt. A full `resetLive` would also overwrite a slot the page changed while the
   * request was running, so those edits are kept. `expected` records the value left by our
   * last paint: a slot still holding it is ours to restore, a different value belongs to
   * the page and must survive into the new segment. The bilingual path already restores
   * its slots before adding the line, so this is a no-op there.
   */
  private restorePaintedSource(item: Live): void {
    const model = item.model;
    if (!model) return;
    this.editDom(() => {
      removeTranslationUi(model.block);
      restoreBlockLanguage(model.block);
      for (const node of item.created) node.remove();
      item.created.length = 0;
      for (const slot of allSlots(model)) {
        const value = slot.node.nodeValue ?? '';
        if (value !== slot.original && this.expected.get(slot.node) === value) {
          slot.node.nodeValue = slot.original;
        }
      }
    });
  }

  /**
   * A page translated by an older build keeps its badge in the DOM. Blocks that already
   * read as the target language are skipped by the scan, so the per-block cleanup never
   * reaches them: this clears the whole page before the first paint instead.
   */
  private sweepLegacyNotes(): void {
    this.editDom(() => {
      for (const document of collectDocuments(this.doc)) {
        stripLegacyNotes(document);
        for (const shadow of collectShadowRoots(document)) stripLegacyNotes(shadow);
      }
    });
  }

  private abortRunning(requeue: boolean): void {
    this.abortBatches(() => true, requeue);
  }

  private releaseBatch(entry: InflightBatch): void {
    if (entry.settled) return;
    entry.settled = true;
    this.inflightBatches.delete(entry);
    this.running = Math.max(0, this.running - 1);
  }

  private abortBatches(
    match: (batch: InflightBatch) => boolean,
    requeue: boolean,
    except: ReadonlySet<Live> = new Set(),
  ): void {
    let released = false;
    for (const batch of [...this.inflightBatches]) {
      if (!match(batch)) continue;
      batch.controller.abort();
      this.releaseBatch(batch);
      released = true;
      for (const item of batch.items) {
        if (except.has(item)) {
          // Its owner drops this item because its source changed mid-flight or its document
          // left the page. Clearing it here stops `pump()` from starting a second request
          // for the old source before the caller can forget it. Invalidating the token makes
          // every chunk the still-open request sends a no-op, so a stale final cannot repaint
          // the newer page text.
          this.removeCoalescedItem(item);
          item.state = 'idle';
          item.batchToken = -1;
          item.partText = [];
          item.partFinal = [];
          item.partError = [];
          delete item.partOutput;
          this.cancelFastFlush(item);
          item.model?.block.removeAttribute('data-sakutto-pending');
          continue;
        }
        if (item.role === 'selection') {
          item.state = 'idle';
          if (this.selection === item) this.selection = null;
          continue;
        }
        if (item.translation.length > 0) {
          item.state = 'done';
          continue;
        }
        if (this.userPaused && item.state !== 'running') continue;
        item.state = 'idle';
        if (
          requeue &&
          !this.userPaused &&
          this.active &&
          !this.navigating &&
          this.live.get(item.id) === item
        ) {
          this.keepFinalShownParts(item);
          item.partText = item.partText.map((text, index) =>
            item.partFinal[index] === true ? text : '',
          );
          item.model?.block.removeAttribute('data-sakutto-pending');
          this.enqueue(item);
          continue;
        }
        item.partText = [];
        item.partFinal = [];
        item.partError = [];
        delete item.partOutput;
        if (batch.streaming) this.restorePaintedSource(item);
        this.keepFinalShownParts(item);
        if ((this.navigating || this.userPaused) && item.model) {
          this.revealer.forget(item.model.block);
        }
        item.model?.block.removeAttribute('data-sakutto-pending');
        if (requeue && this.active && !this.navigating && this.live.get(item.id) === item) {
          this.enqueue(item);
        }
      }
    }
    if (released) this.pump();
  }

  private editDom(fn: () => void): void {
    this.applying += 1;
    try {
      fn();
    } finally {
      queueMicrotask(() => {
        this.applying = Math.max(0, this.applying - 1);
        if (this.applying === 0) this.checkPostApplyReverts();
      });
    }
  }

  private remember(model: SegmentModel, created: readonly Text[]): void {
    for (const slot of allSlots(model)) this.expected.set(slot.node, slot.node.nodeValue ?? '');
    for (const node of created) this.expected.set(node, node.nodeValue ?? '');
  }

  /**
   * Puts the source back on the page before a replacement request is built, keeping any
   * edit the page made while our partial translation was on screen. A replace-mode
   * partial writes the translation into the first slot and empties the rest; rebuilding
   * the source from that DOM would send the translator its own output as source.
   */
  private restoreSourceSlots(item: Live): void {
    const model = item.model;
    if (!model) return;
    this.editDom(() => {
      restoreBlockLanguage(model.block);
      for (const slot of allSlots(model)) {
        const painted = this.expected.get(slot.node);
        const current = slot.node.nodeValue ?? '';
        // A value that still matches what we painted is ours and goes back to the
        // original text. Anything else is the page's newer text and must survive.
        const next = painted === undefined || painted !== current ? current : slot.original;
        if (next !== current) slot.node.nodeValue = next;
      }
      // The undo is our write, not a new page edit. Record the restored values so the
      // observer does not start another retranslation from its own mutation records.
      this.remember(model, []);
    });
  }

  private forgetLive(item: Live, restore: boolean): void {
    this.noteProgressDirty();
    this.markPerfDirty();
    this.removeCoalescedItem(item);
    this.changingReveal(() => {
      if (item.model) {
        if (restore) this.resetLive(item);
        else {
          this.restoreSourceSlots(item);
          this.revealer.forget(item.model.block);
          this.shown.delete(item.model.block);
          removeTranslationUi(item.model.block);
          item.model.block.removeAttribute('data-sakutto-pending');
          item.model.block.removeAttribute('data-sakutto-id');
          item.model.block.removeAttribute('data-sakutto-engine');
          for (const node of item.created) node.remove();
          item.created.length = 0;
        }
        this.liveByBlock.delete(item.model.block);
      }
      this.live.delete(item.id);
      this.queue.remove((candidate) => candidate === item);
      this.dirty.delete(item);
    });
  }

  /**
   * Every block the page is translating. The bar used to count only `prose` blocks, so a
   * page whose text lives in table cells or sidebars reported "2 / 2" while a hundred rows
   * were still pending — and, once the scan started splitting table rows into cells, that
   * silent filter hid nearly all of the work. Coverage is about blocks that got a job, not
   * about how the ranking classified them.
   */
  private trackedPages(): Live[] {
    return [...this.live.values()].filter((item) => item.role === 'page');
  }

  private rates(): PageRates {
    const tracked = this.trackedPages();
    this.noteThroughput(tracked);
    const now = performance.now();
    const measured = pageRates({
      active: this.active,
      nowMs: now,
      samples: this.throughputSamples,
    });
    const tokens = measured.tokensPerSecond ?? this.heldRate('tokens', now);
    const segments = measured.segmentsPerSecond ?? this.heldRate('segments', now);
    if (measured.tokensPerSecond !== null) {
      this.heldRates = { ...this.heldRates, tokensPerSecond: measured.tokensPerSecond };
      this.heldTokensAt = now;
    }
    if (measured.segmentsPerSecond !== null) {
      this.heldRates = { ...this.heldRates, segmentsPerSecond: measured.segmentsPerSecond };
      this.heldSegmentsAt = now;
    }
    return { tokensPerSecond: tokens, segmentsPerSecond: segments };
  }

  /**
   * The last measured rate stays on the bar while a page request is inside the engine. A
   * prompt's prefill produces no tokens, and on the CPU runtime it costs nearly as much per
   * token as decoding, so dropping the rate there made a working engine look stalled.
   */
  private heldRate(kind: 'tokens' | 'segments', now: number): number | null {
    const at = kind === 'tokens' ? this.heldTokensAt : this.heldSegmentsAt;
    if (at === 0) return null;
    if (now - at > RATE_HOLD_MS && !this.pageWorkInFlight()) return null;
    return kind === 'tokens' ? this.heldRates.tokensPerSecond : this.heldRates.segmentsPerSecond;
  }

  private pageWorkInFlight(): boolean {
    for (const batch of this.inflightBatches) {
      if (batch.items.some((item) => item.role === 'page')) return true;
    }
    return false;
  }

  private noteThroughput(tracked: readonly Live[], now = performance.now()): void {
    if (!this.active) return;
    const segments = tracked.reduce((count, item) => {
      if (item.partFinal.some(Boolean)) return count + item.partFinal.filter(Boolean).length;
      return count + (item.state === 'done' ? 1 : 0);
    }, 0);
    const last = this.throughputSamples[this.throughputSamples.length - 1];
    if (last && last.segments === segments && now - last.atMs < 200) return;

    // Counting tokens means walking every translated character on the page. That was done
    // on every completion and every paint frame, which is quadratic on a long page for a
    // number that only needs a few observations per second to produce a rate.
    if (this.tokenCountAt > 0 && now - this.tokenCountAt < TOKEN_RECOUNT_MS) return;
    const tokens = outputTokenCount(
      tracked.map((item) =>
        item.translation.length > 0 ? item.translation : item.partText.join(''),
      ),
    );
    this.tokenCountAt = now;
    if (last && last.tokens === tokens && last.segments === segments) return;
    if (last && last.segments === segments && now - last.atMs < 200) {
      last.tokens = tokens;
      last.atMs = now;
      this.markPerfDirty();
      return;
    }
    this.throughputSamples.push({ atMs: now, tokens, segments });
    this.markPerfDirty();
    const cutoff = now - RATE_HOLD_MS * 2;
    while (this.throughputSamples.length > 2 && (this.throughputSamples[0]?.atMs ?? 0) < cutoff) {
      this.throughputSamples.shift();
    }
  }

  /** Hides normal progress and asks the caller to save the reader's choice. */
  private dismissBar(): void {
    this.prefs = { ...this.prefs, showPageBar: false };
    this.overlay.hideBar();
    this.overlay.showStatus(this.labels.barHidden);
    void this.onBarDismiss?.();
  }

  /**
   * Action and error states stay on the bar even when the reader hid normal progress:
   * the bar is the only place these messages name what the reader has to do.
   */
  private barRequired(view: PageViewState): boolean {
    if (this.modelMissingFault) return true;
    if (this.folderPermissionFault) return true;
    if (this.serverFault && this.labels.engineFailed !== undefined) return true;
    return view.pending === 0 && view.skipped > 0;
  }

  private barText(view: PageViewState): string {
    if (this.modelMissingFault) return this.labels.modelMissing ?? this.labels.barLabel;
    if (this.folderPermissionFault && view.pending === 0) {
      if (!this.overlay.folderEnableVisible()) this.beginFolderGrantWait();
      return this.labels.barLabel;
    }
    if (this.serverFault && this.labels.engineFailed && view.pending === 0) {
      return this.labels.engineFailed;
    }
    const base = this.userPaused
      ? (this.labels.barPaused?.(wholeBlocks(view), view.total) ??
        this.labels.barProgress(wholeBlocks(view), view.total))
      : view.pending > 0
        ? this.labels.barProgress(wholeBlocks(view), view.total)
        : view.skipped > 0
          ? this.labels.barPartial(view.skipped)
          : this.labels.barDone;
    if (this.userPaused || view.tokensPerSecond === null || view.segmentsPerSecond === null) {
      return base;
    }
    return `${base} · ${this.labels.barRate(formatRate(view.tokensPerSecond), formatRate(view.segmentsPerSecond))}`;
  }

  private noteLiveRate(): void {
    const now = performance.now();
    if (now - this.lastRateAt < 500) return;
    this.lastRateAt = now;
    this.noteProgressDirty();
    this.publishState('progress');
  }

  private noteTiming(item?: Live): void {
    if (
      this.firstTextAt === null &&
      (item?.translation || item?.partText.some((part) => part.length > 0))
    ) {
      this.firstTextAt = performance.now();
      this.markPerfDirty();
    }
    if (!item?.translation) return;
    this.samples.push({
      id: item.id,
      ms: Math.round(performance.now() - this.startedAt),
    });
    this.markPerfDirty();
    this.ensurePerf();
    this.writePerf();
  }

  /** The perf hook is created once per session and reused across retranslations. */
  private ensurePerf(): void {
    if (this.perf) return;
    this.perf = this.doc.createElement('sakutto-perf');
    this.perf.hidden = true;
    this.perf.setAttribute('translate', 'no');
    this.doc.documentElement.append(this.perf);
  }

  /**
   * Rewrites the `sakutto-perf` payload. This also runs after a batch's engine time is
   * added, because `noteTiming` is reached from the last `complete()` inside the batch —
   * one statement before that time is counted — so the final batch of every page used to
   * be missing from `engineMs`, which on a single-block page is the whole cost. The three
   * first-* timestamps are absolute (`performance.now`) so the bench can lay the request,
   * token and paint milestones over the harness clock; the *Ms fields are already
   * relative to `startedAt` and add up to the time to the first painted word.
   */
  private writePerf(force = false): void {
    if (!this.perf || !this.perfDirty) return;
    if (!force) {
      const now = performance.now();
      const wait = this.perfWriteAt + PERF_WRITE_MS - now;
      if (this.perfWriteAt !== 0 && wait > 0) {
        if (this.perfWriteTimer === null) {
          this.perfWriteTimer = (this.doc.defaultView ?? globalThis).setTimeout(() => {
            this.perfWriteTimer = null;
            this.writePerf(true);
          }, wait);
        }
        return;
      }
    }
    this.cancelScheduledPerfWrite();
    this.perfWriteAt = performance.now();
    this.writePerfNow();
  }

  private cancelScheduledPerfWrite(): void {
    if (this.perfWriteTimer === null) return;
    clearTimeout(this.perfWriteTimer);
    this.perfWriteTimer = null;
  }

  private writePerfNow(): void {
    if (!this.perf) return;
    const rates = this.rates();
    const { firstRequestAt, firstTokenAt, firstDomWriteAt } = this;
    this.perf.textContent = JSON.stringify({
      startedAt: this.startedAt,
      firstTextAt: this.firstTextAt,
      firstRequestAt,
      firstTokenAt,
      firstDomWriteAt,
      requestMs: firstRequestAt === null ? null : Math.round(firstRequestAt - this.startedAt),
      ttfbMs:
        firstTokenAt === null || firstRequestAt === null
          ? null
          : Math.round(firstTokenAt - firstRequestAt),
      paintMs:
        firstDomWriteAt === null || firstTokenAt === null
          ? null
          : Math.round(firstDomWriteAt - firstTokenAt),
      domWriteMs: firstDomWriteAt === null ? null : Math.round(firstDomWriteAt - this.startedAt),
      tokensPerSecond: rates.tokensPerSecond,
      segmentsPerSecond: rates.segmentsPerSecond,
      segments: this.samples,
      batches: this.work.batches,
      pieces: this.work.pieces,
      engineMs: this.work.engineMs,
      blocks: this.blockTrace(),
    });
    this.perfDirty = false;
  }

  /**
   * Request order and first write of every job, so a bench can tell a block that never
   * got a slot from one that decoded but held its text back. The trace is read from the
   * same clock as the page's own first-* milestones.
   */
  private blockTrace(): BlockPerfEntry[] {
    const relative = (at: number | undefined): number | null =>
      at === undefined ? null : Math.round(at - this.startedAt);
    const items = [...this.live.values()]
      .filter((item) => item.role === 'page')
      .sort((a, b) => a.index - b.index);
    // The same rule as fastVisible, counted once in document order: an eligible block
    // gets a slot while fewer than FAST_VISIBLE_BLOCKS eligible ones came before it.
    let ahead = 0;
    return items.map((item) => {
      const eligible =
        item.band === 'visible' && item.kind === 'prose' && !item.heading && item.bodyProse;
      const fast = eligible && ahead < FAST_VISIBLE_BLOCKS;
      if (eligible) ahead += 1;
      return {
        id: item.id,
        benchId: item.model?.block.getAttribute('data-bench-id') ?? null,
        tag: item.model?.block.localName ?? '',
        index: item.index,
        kind: item.kind,
        band: item.band,
        heading: item.heading,
        fast,
        priority: this.priorityOf(item),
        requestMs: relative(item.traceRequestedAt),
        tokenMs: relative(item.traceTokenAt),
        writeMs: relative(item.traceWriteAt),
      };
    });
  }

  private markPerfDirty(): void {
    this.perfDirty = true;
  }

  private noteProgressDirty(): void {
    this.progressDirty = true;
    this.idlePublished = false;
  }

  private publishState(mode: 'now' | 'progress' = 'now'): void {
    if (this.disposed) return;
    if (mode === 'progress' && !this.progressDirty) return;
    if (mode === 'progress') {
      const now = performance.now();
      const wait = this.statePublishAt + STATE_PUBLISH_MS - now;
      if (this.statePublishAt !== 0 && wait > 0) {
        if (this.statePublishTimer === null) {
          this.statePublishTimer = (this.doc.defaultView ?? globalThis).setTimeout(() => {
            this.statePublishTimer = null;
            this.publishState();
          }, wait);
        }
        return;
      }
    }
    this.cancelScheduledStatePublish();
    this.statePublishAt = performance.now();
    this.publishStateNow();
  }

  private cancelScheduledStatePublish(): void {
    if (this.statePublishTimer === null) return;
    clearTimeout(this.statePublishTimer);
    this.statePublishTimer = null;
  }

  private publishStateNow(): void {
    if (this.disposed) return;
    const root = this.doc.documentElement;
    if (!this.active) {
      this.resetPill();
      delete root.dataset.sakuttoState;
      delete root.dataset.sakuttoProgress;
      this.overlay.hideBar();
      this.progressDirty = false;
      return;
    }
    const view = this.state();
    this.progressDirty = false;
    if (this.userPaused) this.overlay.hideStatus();
    // `translated` is what the popup and the e2e suite read, so it may only appear when
    // the page really is translated. Leftover source prose keeps the page `partial`.
    const scanPending =
      !this.initialScanComplete || this.scanTimer !== null || this.pendingScans > 0;
    const finished = view.pending === 0 && !scanPending;
    if (finished && this.isIdle()) this.idlePublished = true;
    else if (!finished) this.idlePublished = false;
    // The final payload must be complete before the translated marker becomes visible to
    // a bench or an e2e reader. Intermediate snapshots stay on the coalesced path above.
    if (finished) this.writePerf(true);
    root.dataset.sakuttoState = this.userPaused
      ? 'paused'
      : finished
        ? view.skipped > 0
          ? 'partial'
          : 'translated'
        : 'translating';
    root.dataset.sakuttoProgress = `${String(wholeBlocks(view))}/${String(view.total)}`;
    if (view.tokensPerSecond !== null && view.segmentsPerSecond !== null) {
      root.dataset.sakuttoRate = `${formatRate(view.tokensPerSecond)} tok/s, ${formatRate(view.segmentsPerSecond)} seg/s`;
    } else {
      delete root.dataset.sakuttoRate;
    }
    if (this.progressSurface === 'pill') {
      this.overlay.hideBar();
      if (this.folderPermissionFault && view.pending === 0 && !this.overlay.folderEnableVisible()) {
        this.beginFolderGrantWait();
      }
      if (this.overlay.folderEnableVisible()) {
        this.resetPill();
        return;
      }
      const nowMs = performance.now();
      const progressText = this.labels.barProgress(view.done, view.total);
      const formattedRate =
        view.tokensPerSecond !== null && view.segmentsPerSecond !== null
          ? this.labels.barRate(
              formatRate(view.tokensPerSecond),
              formatRate(view.segmentsPerSecond),
            )
          : '';
      const rateText = formattedRate.length > 0 ? formattedRate : null;
      const faultText = this.modelMissingFault
        ? (this.labels.modelMissing ?? this.labels.barLabel)
        : this.serverFault && this.labels.engineFailed && view.pending === 0
          ? this.labels.engineFailed
          : view.pending === 0 && view.skipped > 0
            ? this.labels.barPartial(view.skipped)
            : null;
      this.pillState = stepProgressPill(this.pillState, {
        active: this.active,
        nowMs,
        pending: view.pending,
        progressText,
        rateText,
        faultText,
      });
      const text = progressPillText(this.pillState, { progressText, rateText });
      if (text !== null) this.overlay.showPill(text);
      else this.overlay.hidePill();
      this.clearPillTimer();
      const wakeDelayMs = progressPillWakeDelayMs(this.pillState, nowMs);
      if (wakeDelayMs !== null) {
        this.pillTimer = (this.doc.defaultView ?? globalThis).setTimeout(() => {
          this.pillTimer = null;
          if (this.active && this.progressSurface === 'pill') this.publishState();
        }, wakeDelayMs);
      }
      return;
    }
    const required = this.barRequired(view);
    if (this.prefs.showPageBar === false && !required) {
      this.overlay.hideBar();
      return;
    }
    const canPause = !finished && !this.userPaused && view.pending > 0 && !this.modelMissingFault;
    const canResume = this.userPaused;
    const barView = {
      text: this.barText(view),
      original: this.labels.barOriginal,
      always: view.auto === 'always' ? this.labels.barAlwaysOn : this.labels.barAlways,
      alwaysEnabled: view.auto !== 'always',
      closable: !required,
    };
    if (canPause && this.labels.barPause) {
      this.overlay.showBar({
        ...barView,
        pauseResume: { mode: 'pause', label: this.labels.barPause },
      });
    } else if (canResume && this.labels.barResume) {
      this.overlay.showBar({
        ...barView,
        pauseResume: { mode: 'resume', label: this.labels.barResume },
      });
    } else {
      this.overlay.showBar(barView);
    }
  }

  private showHover(event: Event): void {
    if (
      !this.scope &&
      this.prefs.display !== 'bilingual' &&
      this.prefs.showOriginalOnHover !== true
    )
      return;
    const block = blockFromEvent(event);
    if (!block) return;
    const item = this.hoverableItem(block);
    if (!item) return;
    const point =
      event instanceof PointerEvent ? { x: event.clientX, y: event.clientY } : undefined;
    if (!item.model || !translatesLineByLine(block, item.source)) {
      this.hoverLine = null;
      this.overlay.showOriginal(block, item.plain, item.engine, point);
      return;
    }
    // A line-by-line block (X post copy, a prose `<pre>`) shows the line under the pointer,
    // or the line of the focused link, the way a paragraph shows its own text elsewhere.
    const shown = this.hoverOriginalAt(item, (nodes) => {
      if (event.type === 'focusin') {
        const focused = typeof event.composedPath === 'function' ? event.composedPath()[0] : null;
        if (!(focused instanceof Element) || focused === block) return null;
        return caretInFocusedElement(focused, nodes);
      }
      return point ? caretAtViewportPoint(block, point.x, point.y) : null;
    });
    this.hoverLine = { block, line: shown.line };
    this.overlay.showOriginal(block, shown.text, item.engine, point);
  }

  private hideHover(event: Event): void {
    const block = blockFromEvent(event);
    const next =
      event instanceof PointerEvent || event instanceof FocusEvent ? event.relatedTarget : null;
    if (block && next instanceof Node && block.contains(next)) return;
    this.hideHoverOriginal();
  }

  /** Hides the hover tooltip and forgets the line-by-line block it was following. */
  private hideHoverOriginal(): void {
    this.hoverLine = null;
    this.hoverMovePoint = null;
    this.overlay.hideOriginal();
  }

  /** The block's live item when its original may be shown on hover, otherwise null. */
  private hoverableItem(block: Element): Live | null {
    const item = this.liveByBlock.get(block);
    if (!item?.translation || item.kind === 'chrome') return null;
    if (this.prefs.display === 'bilingual' && this.keepsOriginalVisible(item)) return null;
    return item;
  }

  /**
   * Moves the tooltip of a line-by-line block to the line the pointer moved to. X keeps the
   * lines of a post in one text node, so no `pointerover` fires between them. Nothing
   * changes while the pointer stays on the same line.
   */
  private followHoverLine(): void {
    const hover = this.hoverLine;
    const point = this.hoverMovePoint;
    this.hoverMovePoint = null;
    if (!hover || !point) return;
    const item = this.hoverableItem(hover.block);
    if (!item) return;
    const shown = this.hoverOriginalAt(item, () =>
      caretAtViewportPoint(hover.block, point.x, point.y),
    );
    if (shown.line === hover.line) return;
    this.hoverLine = { block: hover.block, line: shown.line };
    this.overlay.showOriginal(hover.block, shown.text, item.engine, point);
  }

  /**
   * The original of the line at a caret, or the block's whole original when the line cannot
   * be told. `caretAt` gets the text nodes the translation is painted in (the segment's
   * slots and the nodes the paint created), in document order; it is not called when the
   * page has taken one of them out of the block.
   */
  private hoverOriginalAt(
    item: Live,
    caretAt: (nodes: readonly Text[]) => HoverCaret | null,
  ): HoverOriginalChoice {
    const model = item.model;
    const nodes = model
      ? paintedTextNodes(model.block, [
          ...allSlots(model).map((slot) => slot.node),
          ...item.created,
        ])
      : null;
    const caret = nodes ? caretAt(nodes) : null;
    const hit = model && nodes && caret ? translatedLineAtCaret(model.block, nodes, caret) : null;
    return chooseHoverOriginal(hoverOriginalLines(item.source), hit, item.plain);
  }

  /** True when a mutation record can matter to the scope; always true for a whole page. */
  private recordTouchesScope(record: MutationRecord): boolean {
    const scope = this.scope;
    if (!scope) return true;
    if (scope.touches(record.target)) return true;
    for (const node of record.addedNodes) if (scope.touches(node)) return true;
    for (const node of record.removedNodes) if (scope.touches(node)) return true;
    return false;
  }

  private reconcilePausedMutations(): void {
    for (const observer of this.observedRoots.values()) {
      this.onMutations(observer.takeRecords());
    }
  }

  private onMutations(records: MutationRecord[]): void {
    const structural: MutationRecord[] = [];
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.attributeName === 'lang' && record.target instanceof Element) {
          noteLanguageMutation(record.target);
        }
        continue;
      }
      structural.push(record);
    }
    records = structural;
    if (records.length === 0 || !this.active) return;
    if (this.applying > 0 && !this.userPaused) {
      // An X detail page can mount a lazy reply in the same tick our own paint writes the
      // main tweet's translation. Those mutation records reach us while `applying` is set,
      // so editing here would write over a half-finished segment. Queue a scan instead of
      // dropping the mount: the timer runs after the paint has settled.
      const pageMount = records.some(
        (record) =>
          record.type === 'childList' &&
          [...record.addedNodes].some((node) => !this.isOwnNode(node)),
      );
      if (pageMount) this.scheduleScan();
      return;
    }
    if (this.scope) {
      records = records.filter((record) => this.recordTouchesScope(record));
      if (records.length === 0) return;
    }
    let external = false;
    let removed = 0;
    const stale = new Set<Element>();

    for (const record of records) {
      if (record.type === 'characterData') {
        if (this.isExpectedText(record.target)) continue;
        const muted = this.churningAncestor(record.target);
        if (muted) {
          this.armChurnSettle(muted);
          continue;
        }
        external = true;
        const block = this.blockOf(record.target);
        if (block) stale.add(block);
        continue;
      }
      const mutedTarget = this.churningAncestor(record.target);
      if (mutedTarget) {
        const changed =
          [...record.addedNodes].some((node) => !this.isOwnNode(node)) ||
          [...record.removedNodes].some((node) => !this.isOwnNode(node));
        if (changed) this.armChurnSettle(mutedTarget);
        continue;
      }
      for (const node of record.addedNodes) {
        if (this.isOwnNode(node)) continue;
        external = true;
        const block = this.blockOf(node);
        if (block && this.liveByBlock.has(block)) stale.add(block);
      }
      const targetBlock = this.userPaused ? this.blockOf(record.target) : null;
      const targetModel = targetBlock ? this.liveByBlock.get(targetBlock)?.model : undefined;
      for (const node of record.removedNodes) {
        const removedSource =
          targetModel &&
          !targetModel.block.contains(node) &&
          allSlots(targetModel).some((slot) => slot.node === node);
        if (!removedSource && this.isOwnNode(node)) continue;
        external = true;
        if (node instanceof Element && this.liveByBlock.has(node)) removed += 1;
        if (targetBlock) stale.add(targetBlock);
      }
    }

    if (!external) return;
    if (!this.userPaused && removed > 0 && removed * 2 >= this.liveByBlock.size) {
      this.abortRunning(true);
    }
    this.forgetDisconnected();
    for (const block of stale) this.refreshBlock(block);
    if (this.userPaused) this.publishState('progress');
    else this.scheduleScan();
  }

  private isExpectedText(node: Node): boolean {
    return node instanceof Text && this.expected.get(node) === (node.nodeValue ?? '');
  }

  private isOwnNode(node: Node): boolean {
    if (node instanceof Text && this.expected.has(node)) return true;
    const element = node instanceof Element ? node : node.parentElement;
    if (!element) return false;
    if (element.id === PAGE_STYLE_ELEMENT_ID) return true;
    // The bilingual line and the breaks it writes are our own paint, not a page mount.
    if (element.closest(LINE_TAG) !== null) return true;
    return isOwnUi(element);
  }

  private blockOf(node: Node): Element | null {
    const element = node instanceof Element ? node : node.parentElement;
    // A block only gets `data-sakutto-id` when it is first painted. A request that is still
    // running can already have its source replaced, so live blocks are the authoritative
    // index here; the attribute stays the fallback for blocks painted by another session
    // and for the window before a claim is painted or after retranslation clears the marks.
    for (let current: Element | null = element; current; current = current.parentElement) {
      if (this.liveByBlock.has(current)) return current;
    }
    return element?.closest('[data-sakutto-id]') ?? null;
  }

  private shouldPrefetchRange(range: Range): boolean {
    const root = range.commonAncestorContainer;
    if (root.nodeType === Node.TEXT_NODE) return !this.isRenderedText(root as Text);

    const { startContainer, startOffset, endContainer, endOffset } = range;
    const first =
      startContainer.nodeType === Node.TEXT_NODE
        ? startContainer
        : (startContainer.childNodes[startOffset] ?? nextAfterSubtree(startContainer, root));
    const after = endContainer.childNodes[endOffset] ?? nextAfterSubtree(endContainer, root);

    let inspected = 0;
    let foundText = false;
    for (
      let node = first;
      node && node !== after;
      node = node.firstChild ?? nextAfterSubtree(node, root)
    ) {
      // Oversized ranges keep the pre-scan prefetch instead of paying for a full walk.
      if (++inspected > MAX_SELECTION_SCAN_NODES) return true;
      if (node.nodeType !== Node.TEXT_NODE) continue;
      const text = node as Text;
      const start = text === startContainer ? startOffset : 0;
      const end = text === endContainer ? endOffset : text.length;
      if (text.data.slice(start, end).trim() === '') continue;
      if (!this.isRenderedText(text)) return true;
      foundText = true;
    }
    return !foundText;
  }

  private isRenderedText(text: Text): boolean {
    const block = this.blockOf(text);
    const item = block ? this.liveByBlock.get(block) : undefined;
    if (!item || item.state !== 'done' || item.translation.trim() === '') return false;

    if (this.prefs.display === 'bilingual' && this.keepsOriginalVisible(item)) {
      const line = text.parentElement;
      return line?.localName === LINE_TAG && line.parentElement === block;
    }
    // Only text nodes that the renderer touched are recorded, including inline slots.
    return this.expected.get(text) === text.data;
  }

  private refreshBlock(block: Element): void {
    const existing = this.liveByBlock.get(block);
    if (!existing) return;
    if (existing.state === 'running') {
      // The translation is still streaming into this block. A rebuild that kept the same
      // text only needs the new nodes: React replaced the children, or X's Article reader
      // (a Draft.js view) settled. Rebind now so the final paint writes to the live nodes
      // instead of the detached ones the request started with.
      const rebuilt = this.wasRebuilt(existing, block);
      if (rebuilt) this.dropCreated(existing);
      const model = buildSegment(block, this.prefs.githubCodeCommentsOnly);
      if (model && model.source === existing.source) {
        if (!rebuilt) return;
        this.adoptModel(existing, model);
        return;
      }
      if (!rebuilt && !this.pageRewroteText(existing)) return;
      if (this.noteBlockChurn(block, existing)) return;
      // X swapped this tweet's text while its request was in flight — show-more expanded
      // it or the virtual list recycled the cell. The in-flight output belongs to the old
      // source. Abort only that batch, requeue its other items, restore whatever a partial
      // replace paint overwrote, then enqueue the changed source from a clean segment.
      this.abortBatches((batch) => batch.items.includes(existing), true, new Set([existing]));
      this.restorePaintedSource(existing);
      this.forgetLive(existing, false);
      this.addBlock(block, existing.index, existing.scopeRoot);
      this.pump();
      return;
    }
    const pageEditedWhilePaused =
      this.userPaused &&
      existing.state === 'done' &&
      (this.wasRebuilt(existing, block) || this.pageRewroteText(existing));
    this.unpaint(existing, block);
    const model = buildSegment(block, this.prefs.githubCodeCommentsOnly);
    if (model && model.source === existing.source && !pageEditedWhilePaused) {
      if (!existing.scopeRoot) {
        if (existing.reverted) return;
        if (existing.state === 'done' && existing.translation.trim().length > 0) {
          const elapsed =
            existing.lastPaintedAt !== undefined
              ? performance.now() - existing.lastPaintedAt
              : Number.POSITIVE_INFINITY;
          if (elapsed < REVERT_WINDOW_MS) {
            existing.quickReverts = (existing.quickReverts ?? 0) + 1;
            if (existing.quickReverts >= 2) {
              this.markReverted(existing);
              return;
            }
          } else {
            existing.quickReverts = 0;
          }
        }
        // React can replace the children while keeping this block mounted. Rebind the live
        // segment to those new nodes, then put back cached output the reconciliation removed.
        // A later scan would skip this already-known block and leave the source text bare.
        existing.model = model;
        existing.originalChildren = model.order.filter(
          (node) => !(node instanceof Element && isOwnUi(node)),
        );
        if (existing.state === 'done' && existing.translation.trim().length > 0) {
          this.paint(existing, false);
        }
        return;
      }
      this.adoptModel(existing, model);
      return;
    }
    if (this.noteBlockChurn(block, existing)) return;
    const index = existing.index;
    const scopeRoot = existing.scopeRoot;
    // Dropping the old reveal reports it settled. Keep that report back until the
    // replacement is queued, or whenIdle() would see an idle page in between.
    this.changingReveal(() => {
      this.forgetLive(existing, false);
      this.addBlock(block, index, scopeRoot);
    });
  }

  /**
   * Whether the page rewrote a text node the running request writes into, as opposed to the
   * request's own paint: a node whose value is neither its source nor the text this session
   * last wrote into it was changed by the page.
   */
  private pageRewroteText(item: Live): boolean {
    const model = item.model;
    if (!model) return false;
    for (const slot of allSlots(model)) {
      const value = slot.node.nodeValue ?? '';
      if (value === slot.original) continue;
      if (this.expected.get(slot.node) !== value) return true;
    }
    return false;
  }

  /**
   * Takes over the block's current text nodes and paints a translation that still applies
   * into them. A framework can rebuild a translated block with its own source text when it
   * re-renders; X's Article reader (a Draft.js view) does this while it settles after
   * loading, which left translated paragraphs showing the source again. No request goes to
   * the engine for it.
   */
  private adoptModel(item: Live, model: SegmentModel): void {
    item.model = model;
    item.originalChildren = [...model.block.childNodes];
    // A queued block paints the new nodes when its turn comes.
    if (item.state !== 'done' && item.state !== 'running') return;
    if (item.rebuilds >= MAX_REBUILT_REPAINTS) return;
    item.rebuilds += 1;
    this.paint(item, item.state !== 'done');
  }

  /** True when the page replaced text nodes of the block's last model with nodes of its own. */
  private wasRebuilt(item: Live, block: Element): boolean {
    const previous = item.model;
    if (!previous) return false;
    return allSlots(previous).some((slot) => !block.contains(slot.node));
  }

  /** Removes text nodes this session added for its last paint of the block. */
  private dropCreated(item: Live): void {
    const stale = item.created.splice(0);
    if (stale.length === 0) return;
    this.editDom(() => {
      for (const node of stale) node.remove();
    });
  }

  /**
   * Undoes this session's last paint of a block without touching what the page changed:
   * a text node still holding the value this session wrote gets its source text back, and
   * the nodes and the bilingual line this session added are removed.
   */
  private unpaint(item: Live, block: Element): void {
    this.dropCreated(item);
    const model = item.model;
    this.editDom(() => {
      removeTranslationUi(block);
      if (!model) return;
      for (const slot of allSlots(model)) {
        const node = slot.node;
        if (!block.contains(node)) continue;
        if (this.expected.get(node) !== (node.nodeValue ?? '')) continue;
        if (node.nodeValue !== slot.original) node.nodeValue = slot.original;
      }
    });
  }

  /**
   * A frame that navigates takes its document out of the page, yet every element in it stays
   * `isConnected`. Its blocks would keep their place in the progress and be translated for
   * nobody, and in Firefox the old document's `defaultView` is the frame's next window, which
   * throws SecurityError on every style read once it shows another origin.
   */
  private forgetLeftDocuments(shown: ReadonlySet<Document>): void {
    for (const block of [...this.skippedBlocks.keys()]) {
      if (!shown.has(block.ownerDocument)) this.skippedBlocks.delete(block);
    }
    const left = new Set<Live>();
    for (const [block, item] of this.liveByBlock) {
      if (!shown.has(block.ownerDocument)) left.add(item);
    }
    if (left.size === 0) return;
    this.queue.remove((item) => left.has(item));
    this.abortBatches((batch) => batch.items.some((item) => left.has(item)), true, left);
    for (const item of left) this.forgetLive(item, false);
  }

  private noteBlockChurn(block: Element, existing: Live): boolean {
    const now = performance.now();
    const cutoff = now - CHURN_WINDOW_MS;
    const history = (this.blockChanges.get(block) ?? []).filter((at) => at >= cutoff);
    history.push(now);
    this.blockChanges.set(block, history);
    if (history.length < CHURN_THRESHOLD) return false;
    this.muteChurningBlock(block, existing);
    return true;
  }

  private muteChurningBlock(block: Element, existing: Live): void {
    if (existing.state === 'running') {
      this.abortBatches((batch) => batch.items.includes(existing), true, new Set([existing]));
    }
    this.forgetLive(existing, false);
    this.skippedBlocks.delete(block);
    this.armChurnSettle(block);
    this.publishState();
  }

  private armChurnSettle(block: Element): void {
    const existing = this.churningBlocks.get(block);
    if (existing !== undefined) clearTimeout(existing);
    const timer = (this.doc.defaultView ?? globalThis).setTimeout(() => {
      this.churningBlocks.delete(block);
      if (this.active && !this.navigating && block.isConnected) this.scheduleScan();
    }, CHURN_SETTLE_MS);
    this.churningBlocks.set(block, timer);
  }

  private clearChurningBlocks(): void {
    for (const timer of this.churningBlocks.values()) clearTimeout(timer);
    this.churningBlocks.clear();
  }

  private churningAncestor(node: Node): Element | null {
    if (this.churningBlocks.size === 0) return null;
    const start = node instanceof Element ? node : node.parentElement;
    for (let current: Element | null = start; current; current = current.parentElement) {
      if (this.churningBlocks.has(current)) return current;
    }
    return null;
  }

  private checkPostApplyReverts(): void {
    if (this.recentlyWritten.size === 0) return;
    const items = [...this.recentlyWritten];
    this.recentlyWritten.clear();
    if (!this.active) return;
    for (const item of items) {
      if (item.role !== 'page' || item.state !== 'done' || item.translation.trim().length === 0) {
        continue;
      }
      if (!this.ownsBlock(item) || !item.model?.block.isConnected) continue;
      if (this.isBlockReverted(item)) this.markReverted(item);
    }
  }

  private isBlockReverted(item: Live): boolean {
    const model = item.model;
    if (!model || !model.block.isConnected) return false;
    const block = model.block;
    const bilingual = this.prefs.display === 'bilingual' && this.keepsOriginalVisible(item);
    if (bilingual) return block.querySelector(`:scope > ${LINE_TAG}`) === null;
    const intact =
      allSlots(model).every(
        (slot) =>
          slot.node.isConnected && this.expected.get(slot.node) === (slot.node.nodeValue ?? ''),
      ) &&
      item.created.every(
        (node) => node.isConnected && this.expected.get(node) === (node.nodeValue ?? ''),
      );
    if (intact) return false;
    const rebuilt = buildSegment(block, this.prefs.githubCodeCommentsOnly);
    return rebuilt !== null && rebuilt.source === item.source;
  }

  private markReverted(item: Live): void {
    const block = item.model?.block;
    if (block) {
      this.revealer.forget(block);
      this.shown.delete(block);
      this.editDom(() => {
        removeTranslationUi(block);
        restoreBlockLanguage(block);
        block.removeAttribute('data-sakutto-pending');
        block.removeAttribute('data-sakutto-engine');
        block.removeAttribute('data-sakutto-id');
      });
      this.skippedBlocks.set(block, block.textContent ?? '');
    }
    item.reverted = true;
    item.streamed = false;
    item.translation = '';
    item.engine = null;
    item.state = 'done';
    item.partText = [];
    item.partFinal = [];
    item.partError = [];
    this.publishState();
  }

  private forgetDisconnected(): void {
    const gone = new Set<Live>();
    for (const [block, item] of this.liveByBlock) {
      if (!block.isConnected) gone.add(item);
    }
    if (gone.size === 0) return;
    // Forget first, so the aborted requests do not put the removed blocks back in the queue.
    for (const item of gone) this.forgetLive(item, false);
    this.abortBatches((batch) => batch.items.some((item) => gone.has(item)), true);
  }

  private scheduleScan(): void {
    if (this.disposed || this.scanTimer !== null || this.userPaused) return;
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      if (this.disposed) return;
      void this.scanThenPump();
    }, this.debounceMs);
  }

  /**
   * Observers are attached incrementally instead of being rebuilt. Disconnecting them
   * on every scan dropped the mutations that arrived while a scan was walking, which is
   * exactly the window in which a single-page app mounts its sidebar. Only roots that
   * disappeared are dropped, so a long page does not pay for a full teardown per scan.
   *
   * One fresh snapshot of the documents and their shadow roots drives every rebinding
   * on this refresh — mutation, pointer, frame-load and visibility observers — so a
   * refresh costs one document walk and one shadow-root walk per document instead of
   * repeating both in each helper. Standalone visibility rebinds (scroll direction,
   * resize, pace change) still collect fresh documents, as before.
   *
   * Only the just-finished scan passes `scannedDocuments`, the snapshot it walked.
   * A readable document in this refresh's snapshot that the scan never walked
   * appeared while the scan was awaiting (its frame's load event, if any, reached
   * no listener, because rebinds happen here at the end), so one more scan is
   * scheduled through the usual debounce. That scan's start snapshot contains the
   * document, so it cannot retrigger this; every other caller passes nothing.
   */
  private bindObservers(scannedDocuments?: readonly Document[]): void {
    if (this.disposed) return;
    const documents = collectDocuments(this.doc);
    this.forgetLeftDocuments(new Set(documents));
    const roots = new Set<Node>();
    const workRoots = new Set<Document | ShadowRoot>(documents);
    for (const document of documents) {
      roots.add(document.body ?? document.documentElement);
      for (const shadow of collectShadowRoots(document)) {
        roots.add(shadow);
        workRoots.add(shadow);
      }
    }

    for (const [root, observer] of this.observedRoots) {
      if (roots.has(root)) continue;
      observer.disconnect();
      this.observedRoots.delete(root);
    }

    for (const root of roots) {
      if (this.observedRoots.has(root)) continue;
      try {
        const observer = new MutationObserver((records) => this.onMutations(records));
        observer.observe(root, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['lang'],
        });
        this.observedRoots.set(root, observer);
      } catch {
        // Documents without MutationObserver still translate the tree captured at start.
      }
    }

    this.keyWindows.sync(documents);
    // Release pointer roots that left the page (detached hosts, navigated frames), so
    // the set cannot keep their subtrees alive; reattachment rebinds them below.
    for (const root of this.pointerRoots) {
      if (workRoots.has(root)) continue;
      this.unbindPointerRoot(root);
      this.pointerRoots.delete(root);
    }
    for (const root of workRoots) this.bindPointerRoot(root);
    this.watchFrames(workRoots);
    this.bindVisibility(documents);
    if (scannedDocuments !== undefined && this.active) {
      const scanned = new Set(scannedDocuments);
      if (documents.some((document) => !scanned.has(document))) this.scheduleScan();
    }
  }

  private invalidatePaints(): void {
    // A finished translation that waits to be shown is written now: its block counts as done
    // and nothing would translate it again.
    try {
      this.revealer.flush();
    } finally {
      this.paintGeneration += 1;
      this.dirty.clear();
      this.frameQueued = false;
      for (const item of this.live.values()) this.cancelFastFlush(item);
    }
  }

  private keepsOriginalVisible(item: Live): boolean {
    const block = item.model?.block;
    if (block === undefined || item.heading || !isBodyCopy(block)) return false;
    // A short X post ranks with the UI in the queue, but it is still copy the reader reads.
    return item.kind === 'prose' || isXPostText(block);
  }

  private bindPointerRoot(root: Document | ShadowRoot): void {
    if (this.pointerRoots.has(root)) return;
    root.addEventListener('pointerover', this.onPointerOver);
    root.addEventListener('pointerout', this.onPointerOut);
    root.addEventListener('pointermove', this.onPointerMove, { passive: true });
    root.addEventListener('pointerdown', this.onPointerDown);
    root.addEventListener('pointerup', this.onPointerUp);
    root.addEventListener('pointercancel', this.onPointerUp);
    root.addEventListener('focusin', this.onFocusIn);
    root.addEventListener('focusout', this.onFocusOut);
    if (isSelectionRoot(root)) root.addEventListener('selectionchange', this.onSelectionChange);
    this.pointerRoots.add(root);
  }

  private unbindPointerRoot(root: Document | ShadowRoot): void {
    root.removeEventListener('pointerover', this.onPointerOver);
    root.removeEventListener('pointerout', this.onPointerOut);
    root.removeEventListener('pointermove', this.onPointerMove);
    root.removeEventListener('pointerdown', this.onPointerDown);
    root.removeEventListener('pointerup', this.onPointerUp);
    root.removeEventListener('pointercancel', this.onPointerUp);
    root.removeEventListener('focusin', this.onFocusIn);
    root.removeEventListener('focusout', this.onFocusOut);
    if (isSelectionRoot(root)) {
      root.removeEventListener('selectionchange', this.onSelectionChange);
    }
  }

  private unbindPointers(): void {
    for (const root of this.pointerRoots) this.unbindPointerRoot(root);
    this.pointerRoots.clear();
  }

  /**
   * `roots` is the document+shadow-root snapshot `bindObservers` just collected
   * (own-UI shadow roots already excluded), so each root is queried for iframes
   * exactly once and never re-walked with `querySelectorAll('*')` here.
   */
  private watchFrames(roots: ReadonlySet<Document | ShadowRoot>): void {
    const current = new Set<HTMLIFrameElement>();
    for (const root of roots) {
      for (const frame of root.querySelectorAll('iframe')) {
        if (frame instanceof HTMLIFrameElement) current.add(frame);
      }
    }

    // A frame that left the page swaps its normal listener for the shared weak
    // one, so its next load reaches us wherever it is reinserted — even a new
    // shadow root no observer watches yet, or while inactive (when mutations
    // never refresh). The weak listener stays until a refresh finds the frame
    // again and rebinds the normal one below.
    for (const [frame, onLoad] of this.frameLoads) {
      if (current.has(frame)) continue;
      frame.removeEventListener('load', onLoad);
      this.frameLoads.delete(frame);
      frame.addEventListener('load', this.detachedFrameLoad);
    }

    for (const frame of current) {
      if (this.frameLoads.has(frame)) continue;
      frame.removeEventListener('load', this.detachedFrameLoad);
      const onLoad = (): void => {
        this.bindObservers();
        if (this.active) this.scheduleScan();
      };
      frame.addEventListener('load', onLoad);
      this.frameLoads.set(frame, onLoad);
    }
  }

  private static makeDetachedFrameLoad(sessionRef: WeakRef<PageSession>): (event: Event) => void {
    return function detachedFrameLoad(event: Event): void {
      const frame = event.currentTarget as HTMLIFrameElement | null;
      if (!frame) return;
      const session = sessionRef.deref();
      if (!session || session.disposed) {
        frame.removeEventListener('load', detachedFrameLoad);
        return;
      }
      if (!frame.isConnected) return;
      session.bindObservers();
      if (session.active && session.frameLoads.has(frame)) session.scheduleScan();
    };
  }

  private bindHistory(): void {
    const view = this.doc.defaultView;
    const history = view?.history;
    if (!view || !history) return;
    const pushState = history.pushState;
    const replaceState = history.replaceState;
    const notify = (before: string, url: string | URL | null | undefined): void => {
      if (!this.active || !locationChanged(before, url)) return;
      this.invalidatePaints();
      this.abortRunning(true);
      this.scheduleScan();
    };
    history.pushState = function (this: History, ...args: Parameters<History['pushState']>) {
      const before = view.location.href;
      pushState.apply(this, args);
      notify(before, args[2]);
    };
    history.replaceState = function (this: History, ...args: Parameters<History['replaceState']>) {
      const before = view.location.href;
      replaceState.apply(this, args);
      notify(before, args[2]);
    };
    this.historyUnpatch = () => {
      history.pushState = pushState;
      history.replaceState = replaceState;
    };
  }

  /**
   * With `documents`, reuses the snapshot a just-finished `bindObservers` collected.
   * Without it (scroll direction change, resize, pace change) collects fresh documents
   * and re-evaluates margins and every block exactly as before.
   */
  private bindVisibility(documents?: readonly Document[]): void {
    if (this.disposed) return;
    for (const observer of this.visibilities.values()) observer.disconnect();
    this.visibilities.clear();

    const view = this.doc.defaultView;
    const height = this.doc.documentElement.clientHeight || view?.innerHeight || 800;
    const screens = lookaheadScreens(this.prefs.tier, this.prefs.pace, this.prefs.engineSource);
    const ahead = Math.round(height * screens);
    const behind = Math.round(ahead * 0.25);
    const top = this.direction === 'down' ? behind : ahead;
    const bottom = this.direction === 'down' ? ahead : behind;
    const rootMargin = `${String(top)}px 0px ${String(bottom)}px 0px`;
    const callback = (entries: IntersectionObserverEntry[]): void => {
      let changed = false;
      for (const entry of entries) {
        if (!(entry.target instanceof Element)) continue;
        const item = this.liveByBlock.get(entry.target);
        if (!item) continue;
        const rect = entry.boundingClientRect;
        if (rect.width === 0 && rect.height === 0) continue;
        const viewport = entry.rootBounds?.height || height;
        const onScreen = rect.bottom > 0 && rect.top < viewport;
        const band: VisibilityBand = onScreen ? 'visible' : entry.isIntersecting ? 'near' : 'far';
        if (band === item.band) continue;
        item.band = band;
        changed = true;
      }
      if (changed) this.reprioritize();
    };

    for (const document of documents ?? collectDocuments(this.doc)) {
      const Observer = document.defaultView?.IntersectionObserver;
      if (!Observer) continue;
      try {
        this.visibilities.set(
          document,
          new Observer(callback, { root: null, rootMargin, threshold: 0 }),
        );
      } catch {
        // This document cannot host an observer. Its blocks stay in document order.
      }
    }

    for (const block of this.liveByBlock.keys()) this.observeBlock(block);
  }

  private observeBlock(block: Element): void {
    const observer = this.visibilities.get(block.ownerDocument);
    if (!observer) return;
    try {
      observer.observe(block);
    } catch {
      // A block from another document is observed with that document's observer.
    }
  }

  private reprioritize(): void {
    const queued: Live[] = [];
    this.queue.clear();
    const eco = this.isReaderScopedEco();
    for (const item of this.live.values()) {
      if (this.coalesceLeaderOf.has(item)) continue;
      if (eco && item.role === 'page') {
        if (item.state === 'deferred' && !this.shouldDeferFar(item)) {
          if (this.tryCoalesce(item)) continue;
          item.state = 'queued';
          this.noteProgressDirty();
        } else if (item.state === 'queued' && this.shouldDeferFar(item)) {
          this.removeCoalescedItem(item);
          item.state = 'deferred';
          this.noteProgressDirty();
          continue;
        }
      } else if (!eco && item.state === 'deferred') {
        if (item.role === 'page' && this.tryCoalesce(item)) continue;
        item.state = 'queued';
        this.noteProgressDirty();
      }
      if (item.state === 'queued') queued.push(item);
    }
    if (this.selection?.state === 'queued') queued.push(this.selection);
    let hasQueuedVisible = false;
    for (const item of queued) {
      if (item.role === 'page' && item.band === 'visible') hasQueuedVisible = true;
      this.queue.enqueue(item, this.priorityOf(item));
    }
    if (hasQueuedVisible) {
      // When scrolling or jumping brings untranslated text into view, cancel running
      // far-only batches immediately so llama.cpp releases their slots for the viewport.
      this.abortBatches(
        (batch) => batch.items.every((item) => item.role === 'page' && item.band === 'far'),
        true,
      );
    }
    this.pump();
  }

  private isIdle(): boolean {
    return (
      this.running === 0 &&
      this.queue.size === 0 &&
      this.revealer.size === 0 &&
      this.scanTimer === null &&
      this.selectionTimer === null &&
      this.pendingScans === 0
    );
  }

  /**
   * Reveal removal reports `settled` before the replacement work is registered. Hold that
   * report until the caller is done: an `whenIdle()` waiter must still see the new work.
   */
  private changingReveal<T>(change: () => T): T {
    this.revealChanging += 1;
    try {
      return change();
    } finally {
      this.revealChanging -= 1;
      if (this.revealChanging === 0) {
        const settled = this.revealSettled;
        const deferred = this.idleDeferred;
        this.revealSettled = false;
        this.idleDeferred = false;
        if (settled || deferred) this.resolveIdle();
      }
    }
  }

  private resolveIdle(): void {
    // A change can look idle after tearing work down but before its replacement is
    // enqueued: abortRunning(false) pumps before retranslateNow() queues the new jobs.
    // Re-check when the change is over instead of releasing waiters in that gap.
    if (this.revealChanging > 0) {
      this.idleDeferred = true;
      return;
    }
    if (!this.isIdle()) return;
    // Idle is the final state transition. Publish it outside the progress throttle so
    // waiters and DOM readers never observe completion before its final progress marker.
    // Once that idle snapshot is out, visibility reprioritization alone must not publish
    // (and serialize the final trace) again.
    if (this.active && (this.progressDirty || !this.idlePublished)) {
      this.publishState();
      this.idlePublished = true;
    }
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}

/** The next node in document order after all descendants, within the range's root. */
function nextAfterSubtree(node: Node, root: Node): Node | null {
  for (let current: Node | null = node; current && current !== root; current = current.parentNode) {
    if (current.nextSibling) return current.nextSibling;
  }
  return null;
}

export function isBodyCopy(block: Element): boolean {
  return (
    block.matches('p, li, blockquote, dd, figcaption, [data-testid="tweetText"]') ||
    shouldPreserveNewlines(block)
  );
}

/**
 * True when a block shows prose a reader would notice staying in the source language.
 *
 * `buildSegment` keeps a great deal of text out of a segment on purpose: citations and
 * pronunciation in frozen inlines, inline icon glyphs, screen-reader-only labels, and text
 * that is already in the target language. None of that is a coverage gap, so counting it
 * reported every Wikipedia article as "partial" — its interlanguage links, IPA cells and
 * ward names in Japanese are all source text the builder correctly leaves alone.
 */
function ownProse(block: Element, target: string | null): boolean {
  for (const child of block.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      const value = child.nodeValue ?? '';
      if (value.trim().length > 0 && /\p{L}/u.test(value)) return true;
      continue;
    }
    if (!(child instanceof Element)) continue;
    if (isBlockElement(child)) continue;
    // Everything the segment builder drops from the source text. A <style> or <script>
    // inside a block is excluded the same way; its CSS is not prose the reader sees.
    if (isTranslationExcluded(child)) continue;
    if (isFrozenInline(child) && !isSubSuperscript(child)) continue;
    if (isScreenReaderOnly(child)) continue;
    if (isAriaHiddenLeaf(child)) continue;
    if (target !== null && isAlreadyTargetLanguage(child, target, null)) continue;
    if (ownProse(child, target)) return true;
  }
  return false;
}

/**
 * `pushState` / `replaceState` fire for query and hash updates that leave the
 * article in place. Restarting there aborts the current completion and the
 * bar stays at zero until that wasted generation ends.
 */
function locationChanged(before: string, url: string | URL | null | undefined): boolean {
  if (url === undefined || url === null || url === '') return false;
  try {
    const next = new URL(String(url), before);
    const previous = new URL(before);
    return next.origin !== previous.origin || next.pathname !== previous.pathname;
  } catch {
    return false;
  }
}

function openPlaceholderCount(source: string): number {
  return [...source.matchAll(/<(?:i\d+|b|i|u|s|span|strong|small|sub|sup)>/g)].length;
}

/**
 * The tags a request leaves out and its answer gets back, see `compactPlaceholders`. Null for
 * a block that is sent as it is: one without tags, or one whose tags all carry something.
 */
function wireOf(item: Live): PlaceholderWire | null {
  if (item.flatten || item.role !== 'page' || !item.model?.placeholder) return null;
  if (item.wire?.source !== item.source) {
    item.wire = {
      source: item.source,
      codec: compactPlaceholders(item.source, item.model, { aliasInlineTags: !item.scopeRoot }),
    };
  }
  return item.wire.codec;
}

/** Where piece `index` sits among the pieces of its block's request. */
function wirePiece(item: Live, index: number, final: boolean): WirePiece {
  return { first: index === 0, last: index === item.partText.length - 1, final };
}

function expandSource(item: Live): { id: string; text: string }[] {
  if (item.selectionBlockInputs) {
    return item.selectionBlockInputs
      .flatMap((block) => block.pieces)
      .map((text, index) => ({ id: `${item.id}#${String(index)}`, text }));
  }
  const source = item.flatten
    ? stripPlaceholderTokens(item.source)
    : (wireOf(item)?.text ?? item.source);
  // How the text is cut into requests is decided on the source with all of its tags, so that
  // leaving tags out does not move the cuts, and a pre-wrap body goes line by line even when
  // its only breaks were just inside a tag.
  const whole = item.flatten ? source : item.source;
  if (item.model && translatesLineByLine(item.model.block, whole)) {
    // X paints paragraph breaks as raw newlines under pre-wrap. Ask for one answer per
    // line so the model cannot glue the lines into a single paragraph.
    const lines = splitSourceRequestLines(source);
    item.linePieces = lines.map((line) => ({ lineBreak: line.lineBreak }));
    return lines.map((line, index) => ({ id: `${item.id}#${String(index)}`, text: line.text }));
  }
  delete item.linePieces;
  const wire = item.flatten ? null : wireOf(item);
  const chunkSource =
    item.role === 'selection' ? chunkPlainTextForTranslation : chunkForTranslation;
  let pieces = chunkSource(whole);
  if (pieces.length > 1) {
    if (wire) {
      pieces = pieces.map((piece) => wire.strip(piece)).filter((piece) => piece.length > 0);
    }
  } else if (wire && (wire.head.length > 0 || wire.tail.length > 0)) {
    // The tag around the whole text kept it in one request. Without that tag it is cut like
    // any other long text, so a piece that fails takes only itself back to the source.
    pieces = chunkSource(source);
  }
  if (pieces.length <= 1) return [{ id: item.id, text: source }];
  return pieces.map((text, index) => ({ id: `${item.id}#${String(index)}`, text }));
}

/**
 * The answers of a finished page block, with its source in place of a piece that came back
 * empty. An empty answer is not a translation: a block whose whole answer is empty is not
 * painted and keeps its source, and a piece of a longer block keeps its own source the same
 * way, as `settleFailed` does for a piece that never finished. Joined without it, the piece
 * vanished under the translation painted over the whole block: a line of a line-by-line body
 * went blank, and the sentences of one piece of a long paragraph went missing. When every
 * piece is empty the parts are left as they are, so the block keeps its source unpainted.
 */
function partsWithSourceForEmpty(item: Live): readonly string[] {
  const parts = item.partText;
  if (item.role !== 'page' || parts.length < 2) return parts;
  const empty = parts.map((part) => part.trim().length === 0);
  if (!empty.includes(true) || empty.every(Boolean)) return parts;
  const pieces = expandSource(item);
  if (pieces.length !== parts.length) return parts;
  const wire = wireOf(item);
  return parts.map((part, index) => {
    if (empty[index] !== true) return part;
    // The source of the piece, with the tags its request left out.
    const piece = pieces[index]?.text ?? '';
    return wire?.expand(piece, wirePiece(item, index, true)) ?? piece;
  });
}

/** Rebuilds one translated line per request, with the source's own break bytes. */
function joinLinePieces(item: Live, parts: readonly string[]): string {
  // The tags a request left out are back on the first and the last part, with the breaks that
  // were just inside them. Those breaks are the source's own, like the ones between the lines,
  // so they stay as they are; only the breaks the model wrote become spaces.
  const wire = item.flatten ? null : wireOf(item);
  let output = '';
  for (let index = 0; index < parts.length; index += 1) {
    let part = parts[index] ?? '';
    let head = '';
    let tail = '';
    if (wire && wire.head.length > 0 && index === 0 && part.startsWith(wire.head)) {
      head = wire.head;
      part = part.slice(head.length);
    }
    if (
      wire &&
      wire.tail.length > 0 &&
      index === item.partText.length - 1 &&
      part.endsWith(wire.tail)
    ) {
      tail = wire.tail;
      part = part.slice(0, part.length - tail.length);
    }
    output += head + part.trim().replace(/\r\n?|\n/gu, ' ') + tail;
    if (index < parts.length - 1) output += item.linePieces?.[index]?.lineBreak ?? '';
  }
  return output;
}

/**
 * Joins the parts a sentence-mode partial paint has reached. A pre-wrap X body is
 * translated one source line per request: keep the source's line breaks instead of
 * gluing the answers into one paragraph. The bilingual renderer then leaves the
 * unanswered lines empty rather than spreading the first answer over the whole block.
 */
function joinSentenceParts(item: Live, parts: readonly string[], target: string): string {
  if (item.linePieces && item.model && shouldPreserveNewlines(item.model.block)) {
    return joinLinePieces(item, parts);
  }
  return joinTranslatedSentences(parts, target);
}

function placeholderGlossary(
  batch: readonly Live[],
  glossary: readonly GlossaryEntry[],
): GlossaryEntry[] {
  const ids = new Set<string>();
  for (const item of batch) {
    if (item.flatten || item.role === 'selection') continue;
    // Only the tags that are sent: the model has nothing to keep of the ones left out.
    for (const match of (wireOf(item)?.text ?? item.source).matchAll(/<\/?(i\d+)>/g)) {
      const id = match[1];
      if (id) ids.add(id);
    }
  }
  const locked = [...ids].flatMap((id) => [
    { source: `<${id}>`, target: `<${id}>` },
    { source: `</${id}>`, target: `</${id}>` },
  ]);
  return [...glossary, ...locked];
}

function viewportHeight(element: Element): number {
  const view = element.ownerDocument.defaultView;
  return view?.innerHeight || element.ownerDocument.documentElement.clientHeight || 800;
}

function partIndex(id: string): number {
  const marker = id.lastIndexOf('#');
  if (marker === -1) return 0;
  const index = Number(id.slice(marker + 1));
  return Number.isInteger(index) ? index : 0;
}

/**
 * A few words are short enough that going out of focus would read as a flicker. The limit is
 * in Latin letters; a character of a wide script counts as two.
 */
const REVEAL_LABEL_MAX_WIDTH = 28;

function revealKind(item: Live): RevealKind {
  if (item.heading) return 'heading';
  let width = 0;
  for (const character of item.plain) {
    width += (character.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
    if (width > REVEAL_LABEL_MAX_WIDTH) return 'body';
  }
  return 'label';
}

/** What `shown` remembers for a finished translation: the text, and how it was put there. */
function shownAs(text: string, bilingual: boolean): string {
  return `${bilingual ? 'line' : 'text'}:${text}`;
}

/** A block's speed can be told this long after its first piece. */
const REVEAL_FORECAST_AFTER_MS = 250;
/** A block that took less than this says too little about the speed. */
const PACE_MIN_SPAN_MS = 25;
/** Less text than this says too little about the speed. */
const REVEAL_FORECAST_MIN_CHARS = 8;
/**
 * Pieces of one block that are decoded side by side have all started this long after the
 * first of them. A piece that has not is waiting for its turn.
 */
const REVEAL_PIECES_START_MS = 1200;
/**
 * A block that is decoded by itself is streamed when it takes longer than this: no other
 * block is swapped in meanwhile, so the screen would show no sign of progress.
 */
const REVEAL_STREAM_ALONE_MS = 3000;

/**
 * Whether the block is taking, or will take, longer than a reader should look at the source
 * without a sign of progress. `ratio` is how long a translation is for its source on this
 * page, `pace` how many letters a millisecond its finished blocks came at (null before the
 * first one has finished), `alone` whether no other block has got text beside it.
 */
function decodesSlowly(item: Live, ratio: number, pace: number | null, alone: boolean): boolean {
  if (item.firstPieceAt === null) return false;
  const elapsed = performance.now() - item.firstPieceAt;
  // While other blocks are swapped in around it, a block can keep its source for longer than
  // on a screen where nothing else happens.
  const limit = alone ? REVEAL_STREAM_ALONE_MS : REVEAL_STREAM_AFTER_MS;
  if (elapsed > limit) return true;
  if (elapsed < REVEAL_FORECAST_AFTER_MS) return false;
  let have = 0;
  for (const part of item.partText) have += part.length;
  const expected = item.source.length * ratio;
  if (have >= expected) return false;
  // Blocks are decoded many at a time: one often gets a few letters, waits while others are
  // started, and then comes quickly. Its own first pieces would say it takes far longer than
  // it does. The speed at which finished blocks came on this page has those waits in it.
  // A block that is decoded by itself has no such waits, and its own speed says more than
  // that of the blocks before it, which may have been much shorter.
  if (pace !== null && !alone) {
    // A long block is sent as several pieces. Where many requests are decoded at a time the
    // pieces come side by side, and the block is finished when the piece that lacks the most
    // is. Where one is decoded at a time they come one after another, and the block takes
    // the sum of them. Which it is shows in the pieces themselves: side by side they have
    // all started soon after the first one.
    let most = 0;
    let all = 0;
    let started = 0;
    let waiting = 0;
    for (let index = 0; index < item.partSource.length; index += 1) {
      if (item.partFinal[index] === true) continue;
      const got = item.partText[index]?.length ?? 0;
      const part = Math.max(0, (item.partSource[index] ?? 0) * ratio - got);
      most = Math.max(most, part);
      all += part;
      if (got > 0) started += 1;
      else waiting += 1;
    }
    const inTurn = waiting > 0 && elapsed >= REVEAL_PIECES_START_MS;
    const lacking = inTurn ? Math.max(most, all / Math.max(1, started)) : most;
    return elapsed + lacking / pace > REVEAL_STREAM_AFTER_MS;
  }
  // Decoded by itself, or nothing has finished on this page yet: the block's own speed.
  if (have < REVEAL_FORECAST_MIN_CHARS) return false;
  return (elapsed * expected) / have > limit;
}

function partialText(item: Live, target: string): string {
  if (item.linePieces && item.partText.length > 0) {
    let last = -1;
    for (let index = 0; index < item.partText.length; index += 1) {
      if ((item.partText[index] ?? '').trim().length > 0) last = index;
    }
    return last < 0 ? '' : joinLinePieces(item, item.partText.slice(0, last + 1));
  }
  const parts = item.partText.filter((part) => part.trim().length > 0);
  if (parts.length === 0) return '';
  return joinTranslatedSentences(parts, target);
}

/**
 * The decoded text of a visible block, piece by piece. A piece that has not started yet
 * stops the read, so a later piece is never shown before the one before it — filtering
 * empty pieces away, as partialText() does for the other paths, would show it alone.
 * Indexes line up with partText so the high-water can be applied before joining.
 */
function visiblePartialParts(item: Live): string[] {
  const parts: string[] = [];
  for (const part of item.partText) {
    const stripped = stripPlaceholderTokens(part).trim();
    if (stripped.length === 0) break;
    parts.push(stripped);
  }
  return parts;
}

/**
 * Clause marks where a partial translation reads well on its own. Commas, semicolons and
 * colons are the early ones in both scripts; a sentence terminator is a clause boundary
 * too, but the fast path never has to wait for one.
 */
const CLAUSE_MARKS: ReadonlySet<string> = new Set([
  ',',
  '、',
  ';',
  '；',
  ':',
  '：',
  '.',
  '。',
  '!',
  '！',
  '?',
  '？',
  '…',
]);
const CLAUSE_CLOSERS: ReadonlySet<string> = new Set([
  '"',
  "'",
  '”',
  '’',
  ')',
  ']',
  '}',
  '）',
  '］',
  '】',
  '」',
  '』',
  '〉',
  '》',
]);

function endsOnClause(text: string): boolean {
  const trimmed = text.trimEnd();
  let end = trimmed.length - 1;
  while (end >= 0 && CLAUSE_CLOSERS.has(trimmed[end] ?? '')) end -= 1;
  return end >= 0 && CLAUSE_MARKS.has(trimmed[end] ?? '');
}

/**
 * The finished sentences of each piece of a decoded translation, indexed by piece. A
 * piece is still being decoded unless it ends on a sentence boundary (or has its final
 * answer), so its last span stays behind — and every later piece waits for it, because
 * a terminator in a later piece says nothing about where the earlier one ended.
 */
function finishedSentenceParts(
  parts: readonly string[],
  final: readonly boolean[],
  target: string,
): string[] {
  const ready: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]?.trim() ?? '';
    if (part.length === 0) break;
    const spans = sentenceSpans(part);
    const done = spans.filter((span) => hasSentenceTerminator(span.text)).map((span) => span.text);
    if (final[index] === true && spans.length > done.length) {
      // A finished piece needs no terminator: its whole text is ready.
      const tail = spans.at(-1);
      if (tail) done.push(tail.text);
    }
    ready[index] = joinTranslatedSentences(done, target);
    if (final[index] !== true && done.length < spans.length) break;
  }
  return ready;
}

/**
 * High-water mark per piece of the text already written to the page. A restart may shorten
 * one piece while a later piece grows: the joined text is then longer than before although
 * a sentence the reader already saw has vanished. Only a candidate that continues a
 * piece's mark may replace it, so every partial paint extends the text on the page; a
 * corrected answer takes over at the final settle, which bypasses this guard. Returns the
 * text to join and the new marks, or null when no piece grew.
 */
function extendShownParts(
  candidates: readonly string[],
  shown: readonly string[] | undefined,
): { parts: string[]; shown: string[] } | null {
  const count = Math.max(candidates.length, shown?.length ?? 0);
  const parts: string[] = [];
  let grew = false;
  for (let index = 0; index < count; index += 1) {
    const mark = shown?.[index] ?? '';
    const candidate = candidates[index] ?? '';
    const next = candidate.length > mark.length && candidate.startsWith(mark) ? candidate : mark;
    parts.push(next);
    if (next !== mark) grew = true;
  }
  return grew ? { parts, shown: parts } : null;
}

/**
 * A frame document fails `instanceof Document` when `Document` comes from another
 * window. selectionchange is dispatched on each document, not on its shadow roots.
 */
function isSelectionRoot(root: EventTarget): root is Document {
  return 'nodeType' in root && (root as Node).nodeType === Node.DOCUMENT_NODE;
}

function selectionViewportRect(range: Range, source: Document, page: Document): DOMRect {
  const local = endClientRect(range);
  let left = local.left;
  let topPx = local.top;
  let current: Document | null = source;
  const seen = new Set<Document>();
  while (current && current !== page && !seen.has(current)) {
    seen.add(current);
    const frameElement: Element | null = current.defaultView?.frameElement ?? null;
    if (!(frameElement instanceof HTMLElement)) break;
    const frameRect = frameElement.getBoundingClientRect();
    left += frameRect.left;
    topPx += frameRect.top;
    current = frameElement.ownerDocument;
  }
  return new DOMRect(left, topPx, local.width, local.height);
}

function endClientRect(range: Range): DOMRect {
  if (typeof range.getClientRects === 'function') {
    const rects = range.getClientRects();
    for (let index = rects.length - 1; index >= 0; index -= 1) {
      const rect = rects.item(index);
      if (!rect || (rect.width <= 0 && rect.height <= 0)) continue;
      return new DOMRect(rect.left, rect.top, rect.width, rect.height);
    }
  }
  const box = range.getBoundingClientRect();
  return new DOMRect(box.left, box.top, box.width, box.height);
}

function blockFromEvent(event: Event): Element | null {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const nodes = path.length > 0 ? path : event.target ? [event.target] : [];
  for (const node of nodes) {
    if (!(node instanceof Element)) continue;
    if (node.matches('[data-sakutto-id]')) return node;
    const closest = node.closest('[data-sakutto-id]');
    if (closest) return closest;
  }
  return null;
}

/** Finished blocks as a whole count; `done` also carries half credit for text on screen. */
function wholeBlocks(view: PageViewState): number {
  return Math.min(view.total, Math.floor(view.done));
}
