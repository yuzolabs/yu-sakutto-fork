import {
  STATUS_ORIGINAL_SELECTOR,
  X_ARTICLE_COVER_SELECTOR,
  X_ARTICLE_READ_VIEW_SELECTOR,
  X_GROK_BODY_SELECTOR,
  X_NOTE_SELECTOR,
  X_POST_SELECTOR,
  X_POST_TEXT_SELECTOR,
  articleIdFor,
  noteTextElement,
  statusIdFor,
  type XBodyKind,
} from './locate';

/**
 * Turning off X's Grok translation means pressing X's own "Show original" control for an
 * item, in this tab only. Nothing here calls X's API or changes the reader's X settings.
 *
 * X gives the control no stable test id, so it is found by its accessible name in the two
 * interface languages this supports, and only where the surrounding markup says which item
 * it belongs to. The same control reads "Show translation" once the original is shown; that
 * label confirms success but is never pressed.
 */
const SHOW_ORIGINAL_LABELS: Readonly<Record<'ja' | 'en', string>> = {
  ja: '原文を表示',
  en: 'Show original',
};

const SHOW_TRANSLATION_LABELS = { ja: '翻訳を表示', en: 'Show translation' };

/** The label of X's "Show original" control for X's interface language, or null if unknown. */
export function showOriginalLabel(uiLanguage: string | null | undefined): string | null {
  const tag = (uiLanguage ?? '').trim().toLowerCase();
  if (tag === 'ja' || tag.startsWith('ja-')) return SHOW_ORIGINAL_LABELS.ja;
  if (tag === 'en' || tag.startsWith('en-')) return SHOW_ORIGINAL_LABELS.en;
  return null;
}

export interface ShowOriginalControl {
  /** Unique per item for the life of the tab: `post:<status>`, `note:<status>`, … */
  id: string;
  kind: XBodyKind;
  control: HTMLElement;
}

function isControl(element: Element): element is HTMLElement {
  return (
    'click' in element &&
    (element.localName === 'button' || element.getAttribute('role') === 'button')
  );
}

function controlLabel(element: Element): string {
  const aria = element.getAttribute('aria-label');
  if (aria !== null) return aria.trim();
  return (element.textContent ?? '').trim();
}

/**
 * The item a "Show original" control belongs to, or null when the markup does not say.
 *
 * - Post: the control's row sits right before the post text.
 * - Note: the row's wrapper is a direct child of the note, and the note's text follows it.
 * - Article: the control is inside the Article page and not inside a post embedded in it.
 * - Article preview: the control is in the same card as the preview's cover image.
 */
function ownerOf(
  control: HTMLElement,
  pageUrl: string,
  statusBodySelector = X_GROK_BODY_SELECTOR,
): ShowOriginalControl | null {
  const row = control.parentElement;
  if (!row) return null;

  if (row.nextElementSibling?.matches(X_POST_TEXT_SELECTOR)) {
    const status = statusIdFor(row.nextElementSibling);
    return status ? { id: `post:${status}`, kind: 'post', control } : null;
  }

  const wrapper = row.parentElement;
  const translated = wrapper?.nextElementSibling;
  if (
    control.localName === 'button' &&
    wrapper &&
    translated?.matches(statusBodySelector) &&
    !control.closest(X_POST_SELECTOR)
  ) {
    const status = statusIdFor(translated);
    if (!status || statusIdFor(row) !== status) return null;
    for (const button of wrapper.querySelectorAll('button')) {
      if (button !== control && controlLabel(button) === controlLabel(control)) return null;
    }
    return { id: `post:${status}`, kind: 'post', control };
  }

  const note = control.closest(X_NOTE_SELECTOR);
  if (note) {
    const text = noteTextElement(note);
    if (!wrapper || wrapper.parentElement !== note || !text) return null;
    if (!(wrapper.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING)) return null;
    const status = statusIdFor(note);
    return status ? { id: `note:${status}`, kind: 'note', control } : null;
  }

  const readView = control.closest(X_ARTICLE_READ_VIEW_SELECTOR);
  if (readView && !control.closest(X_POST_SELECTOR)) {
    const article = articleIdFor(readView, pageUrl);
    return article ? { id: `article:${article}`, kind: 'article', control } : null;
  }

  const card = control.closest(X_POST_SELECTOR);
  if (card) {
    for (const cover of card.querySelectorAll(X_ARTICLE_COVER_SELECTOR)) {
      const preview = cover.parentElement;
      if (!preview?.contains(control)) continue;
      const status = statusIdFor(cover);
      return status ? { id: `article-preview:${status}`, kind: 'article-preview', control } : null;
    }
  }
  return null;
}

/** Every "Show original" control on the page that belongs to an identifiable X item. */
export function findShowOriginalControls(
  container: ParentNode,
  label: string,
  pageUrl: string,
): ShowOriginalControl[] {
  const found: ShowOriginalControl[] = [];
  const seen = new Set<Element>();
  const candidates = container.querySelectorAll(
    `button[aria-label=${JSON.stringify(label)}], [role="button"][aria-label=${JSON.stringify(label)}], button:not([aria-label]), [role="button"]:not([aria-label])`,
  );
  for (const candidate of candidates) {
    if (seen.has(candidate) || !isControl(candidate)) continue;
    seen.add(candidate);
    if (controlLabel(candidate) !== label) continue;
    const owner = ownerOf(candidate, pageUrl);
    if (owner) found.push(owner);
  }
  return found;
}

export interface GrokUnlockerOptions {
  /** True while Sakutto can translate what the press reveals; nothing is pressed otherwise. */
  canUnlock: () => boolean;
  /** X's interface language. Defaults to the page's `<html lang>`. */
  uiLanguage?: () => string | null;
  /** Called after a press, for logging and tests. */
  onUnlock?: (control: ShowOriginalControl) => void;
  /** How long to wait for X to finish a burst of DOM changes before looking again. */
  debounceMs?: number;
  /** How long after a press to check whether X switched to the original and retry if not. */
  retryDelayMs?: number;
  /** Maximum presses per item, including replacements of the same item. */
  maxPressAttempts?: number;
  /**
   * Whether an item is on screen or about to be. X keeps a few screens of a timeline
   * mounted; only what the reader is about to see is pressed. Defaults to
   * `nearViewport`.
   */
  isNearViewport?: (control: HTMLElement) => boolean;
}

const DEFAULT_DEBOUNCE_MS = 60;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const DEFAULT_MAX_PRESS_ATTEMPTS = 5;
/** How far past the viewport, in viewport heights, an item may be and still be pressed. */
const LOOKAHEAD_SCREENS = 1;

/** True for a laid-out control within one viewport height above or below the screen. */
export function nearViewport(control: HTMLElement): boolean {
  const doc = control.ownerDocument;
  const height = doc.defaultView?.innerHeight || doc.documentElement.clientHeight || 0;
  const rect = control.getBoundingClientRect();
  // A control with no box is hidden or not laid out yet; it is not on screen.
  if (rect.width === 0 && rect.height === 0) return false;
  const margin = height * LOOKAHEAD_SCREENS;
  return rect.bottom >= -margin && rect.top <= height + margin;
}

interface PendingUnlock {
  attempts: number;
  retryAt: number;
}

/**
 * X can ignore a press before hydration. Only unconfirmed IDs with attempts left can
 * retry, even when X replaces their DOM. A confirmed ID stays pressed for this tab.
 */
export class GrokUnlocker {
  private readonly pressed = new Set<string>();
  private readonly pending = new Map<string, PendingUnlock>();
  private observer: MutationObserver | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly onScroll = (): void => this.schedule();
  // A reader can switch back before the debounced observer sees the original.
  private readonly onClick = (event: MouseEvent): void => {
    if (!this.pending.size || !(event.target instanceof Element)) return;
    const control = event.target.closest('button, [role="button"]');
    if (!control || !isControl(control)) return;
    const label = controlLabel(control);
    if (label !== SHOW_TRANSLATION_LABELS.ja && label !== SHOW_TRANSLATION_LABELS.en) return;
    const owner = ownerOf(
      control,
      this.doc.defaultView?.location.href ?? '',
      STATUS_ORIGINAL_SELECTOR,
    );
    if (owner) this.pending.delete(owner.id);
  };
  private readonly debounceMs: number;
  private readonly retryDelayMs: number;
  private readonly maxPressAttempts: number;
  private readonly isNearViewport: (control: HTMLElement) => boolean;

  constructor(
    private readonly doc: Document,
    private readonly options: GrokUnlockerOptions,
  ) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.maxPressAttempts = options.maxPressAttempts ?? DEFAULT_MAX_PRESS_ATTEMPTS;
    this.isNearViewport = options.isNearViewport ?? nearViewport;
  }

  get running(): boolean {
    return this.observer !== null;
  }

  /** IDs pressed in this tab so far. */
  pressedIds(): ReadonlySet<string> {
    return this.pressed;
  }

  start(): void {
    if (this.observer) return;
    const root = this.doc.body ?? this.doc.documentElement;
    const View = this.doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
    this.observer = new View(() => this.schedule());
    this.observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-label', 'lang'],
    });
    this.doc.addEventListener('scroll', this.onScroll, { capture: true, passive: true });
    this.doc.addEventListener('click', this.onClick, true);
    this.sweep();
  }

  stop(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.doc.removeEventListener('scroll', this.onScroll, { capture: true });
    this.doc.removeEventListener('click', this.onClick, true);
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** Looks for controls to press now. Presses items not yet confirmed unlocked when due. */
  sweep(): void {
    if (!this.observer || !this.options.canUnlock()) return;
    const language = this.options.uiLanguage?.() ?? this.doc.documentElement.lang;
    const label = showOriginalLabel(language);
    if (!label) return;
    const pageUrl = this.doc.defaultView?.location.href ?? '';
    const targets = findShowOriginalControls(this.doc, label, pageUrl);
    const reverse =
      label === SHOW_ORIGINAL_LABELS.ja ? SHOW_TRANSLATION_LABELS.ja : SHOW_TRANSLATION_LABELS.en;

    if (this.pending.size) {
      const missing = new Set(this.pending.keys());
      for (const target of targets) missing.delete(target.id);
      if (missing.size) this.confirmOriginals(missing, pageUrl, reverse);
    }

    let nextRetryAt = Infinity;
    for (const target of targets) {
      const prior = this.pending.get(target.id);
      if (!prior && this.pressed.has(target.id)) continue;
      if (!this.isNearViewport(target.control)) continue;
      const now = Date.now();
      if (prior && prior.retryAt > now) {
        nextRetryAt = Math.min(nextRetryAt, prior.retryAt);
        continue;
      }

      const attempts = (prior?.attempts ?? 0) + 1;
      const retryAt = now + this.retryDelayMs;
      this.pressed.add(target.id);
      this.pending.delete(target.id);
      target.control.click();
      this.options.onUnlock?.(target);
      if (attempts < this.maxPressAttempts && controlLabel(target.control) !== reverse) {
        this.pending.set(target.id, { attempts, retryAt });
        nextRetryAt = Math.min(nextRetryAt, retryAt);
      }
    }
    this.scheduleRetry(nextRetryAt === Infinity ? null : Math.max(0, nextRetryAt - Date.now()));
  }

  private confirmOriginals(missing: Set<string>, pageUrl: string, reverse: string): void {
    const originals = this.doc.querySelectorAll(
      `${X_POST_TEXT_SELECTOR}[lang], ${STATUS_ORIGINAL_SELECTOR}`,
    );
    for (const body of originals) {
      const status = statusIdFor(body);
      if (!status) continue;
      const id = `post:${status}`;
      if (missing.delete(id)) this.pending.delete(id);
      if (!missing.size) return;
    }
    for (const { id } of findShowOriginalControls(this.doc, reverse, pageUrl)) {
      if (missing.has(id)) this.pending.delete(id);
    }
  }

  private scheduleRetry(delayMs: number | null): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (delayMs === null || !this.observer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.sweep();
    }, delayMs);
  }

  private schedule(): void {
    if (!this.observer || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.sweep();
    }, this.debounceMs);
  }
}
