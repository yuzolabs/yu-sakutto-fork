import { fontStack } from './fonts';
import type { Box } from './geometry';
import type { BlockTraits } from './session';

/**
 * The measurement a fit depends on.
 *
 * A canvas is used rather than the DOM because a fit is computed for many candidate sizes
 * before anything is drawn, and laying text out in a detached element for each candidate
 * would force a style recalculation per block. The context is the same text shaper the
 * renderer uses, so a measured line breaks where the drawn one does.
 */
export class TextMeasurer {
  private readonly context: CanvasRenderingContext2D | null;
  private readonly cache = new Map<string, number>();

  constructor() {
    const canvas = typeof document === 'undefined' ? null : document.createElement('canvas');
    this.context = canvas?.getContext('2d') ?? null;
  }

  /** Width of `text` at `fontSize` points, in points. */
  measure(
    text: string,
    fontSize: number,
    traits: BlockTraits,
    target: 'ja' | 'en' | 'other',
  ): number {
    const key = `${traits.family}|${traits.bold ? 'b' : ''}${traits.italic ? 'i' : ''}|${target}|${fontSize.toFixed(2)}|${text}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    let width: number;
    if (this.context) {
      this.context.font = cssFont(fontSize, traits, target);
      width = this.context.measureText(text).width;
    } else {
      // No canvas (a unit test, or a document that refused one): a rough width is enough to
      // make the fit's search terminate, and the renderer re-fits what it draws.
      let cjk = 0;
      for (const character of text) {
        if (
          /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(character)
        ) {
          cjk += 1;
        }
      }
      width = cjk * fontSize + (text.length - cjk) * fontSize * 0.5;
    }

    // The cache is keyed per size, so it would grow without bound on a long document. A cap
    // keeps the memory flat; an entry is cheap to recompute.
    if (this.cache.size > 20_000) this.cache.clear();
    this.cache.set(key, width);
    return width;
  }

  clear(): void {
    this.cache.clear();
  }
}

/** The CSS `font` shorthand for one trait set, which is what a canvas measures with. */
export function cssFont(
  fontSize: number,
  traits: BlockTraits,
  target: 'ja' | 'en' | 'other' = 'en',
): string {
  const style = traits.italic ? 'italic ' : '';
  const weight = traits.bold ? '700 ' : '400 ';
  return `${style}${weight}${String(fontSize)}px ${fontStack(traits, target)}`;
}

/** The inline style for one translated block, in pixels of the rendered page. */
export function coverStyle(
  box: Box,
  fontSize: number,
  lineHeight: number,
  traits: BlockTraits,
  align: 'left' | 'center' | 'right',
  target: 'ja' | 'en' | 'other' = 'en',
): string {
  return [
    `left:${box.x.toFixed(2)}px`,
    // The box sits where the source's first line was, and grows downwards from there.
    `top:${box.y.toFixed(2)}px`,
    `width:${box.width.toFixed(2)}px`,
    `font-size:${fontSize.toFixed(2)}px`,
    `line-height:${lineHeight.toFixed(2)}px`,
    `font-family:${fontStack(traits, target)}`,
    `font-weight:${traits.bold ? '700' : '400'}`,
    `font-style:${traits.italic ? 'italic' : 'normal'}`,
    `text-align:${align === 'left' ? 'start' : align}`,
  ].join(';');
}

/**
 * Horizontal ink that overflowed a painted cover, in CSS pixels.
 *
 * `scrollWidth > clientWidth` is the check Chromium uses when `white-space: pre` and
 * `overflow: hidden` clip a last glyph that canvas `measureText` thought would fit.
 */
export function coverInkOverflowPx(node: Pick<HTMLElement, 'scrollWidth' | 'clientWidth'>): number {
  return Math.max(0, node.scrollWidth - node.clientWidth);
}

/**
 * The smallest a cover may shrink below its fitted size to correct a clipped last glyph.
 *
 * Below this the translation is much smaller than the source it replaces, so accepting the
 * clip is better than shrinking further.
 */
export const COVER_INK_MIN_SCALE = 0.75;

export const PDF_PAPER_COLOR = '#ffffff';

/**
 * The stylesheet the reader injects for its pages and the boxes over them.
 *
 * Colours are literal rather than custom properties: the reader page owns its own palette,
 * and a translated box must paint the paper colour exactly, or a second or two after a
 * translation lands the source glyphs underneath would show through it. A custom property
 * that failed to resolve is invisible in review and very visible on screen.
 */
export const READER_STYLE = `
.sakutto-page {
  position: relative;
  background: ${PDF_PAPER_COLOR};
  box-shadow: 0 1px 2px rgb(15 23 32 / 12%), 0 8px 24px rgb(15 23 32 / 10%);
}

.sakutto-page__pane--translated {
  position: absolute;
  inset: 0;
}

.sakutto-page__pane--original {
  display: none;
}

.sakutto-page__stage {
  position: relative;
  width: 100%;
  height: 100%;
}

.sakutto-page__caption {
  display: none;
  margin: 0 0 6px;
  color: #4b5563;
  font: 600 11px/1.3 "Segoe UI", "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif;
}

.sakutto-page__canvas {
  display: block;
  width: 100%;
  height: 100%;
}

[data-compare="true"] .sakutto-page,
[data-bilingual="true"] .sakutto-page {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
  background: transparent;
  box-shadow: none;
}

[data-compare="true"] .sakutto-page__pane--original,
[data-compare="true"] .sakutto-page__pane--translated,
[data-bilingual="true"] .sakutto-page__pane--original,
[data-bilingual="true"] .sakutto-page__pane--translated {
  position: relative;
  inset: auto;
  display: flex;
  flex-direction: column;
  background: #ffffff;
  box-shadow: 0 1px 2px rgb(15 23 32 / 12%), 0 8px 24px rgb(15 23 32 / 10%);
}

[data-compare="true"] .sakutto-page__caption,
[data-bilingual="true"] .sakutto-page__caption {
  display: block;
}

[data-compare="true"] .sakutto-page__stage,
[data-bilingual="true"] .sakutto-page__stage {
  height: auto;
  flex: none;
}

/*
 * The selectable text layer. The glyphs are transparent, not hidden: a reader drags over this
 * layer to copy a phrase or to translate only that part, and visibility: hidden would take
 * the spans out of selection entirely. The ::selection rule paints the highlight the browser
 * would have drawn over real text.
 */
.sakutto-page__text {
  position: absolute;
  inset: 0;
  z-index: 3;
  overflow: hidden;
  user-select: text;
  -webkit-user-select: text;
  line-height: 1;
}

.sakutto-page__text span {
  position: absolute;
  display: block;
  overflow: hidden;
  white-space: pre;
  color: transparent;
  cursor: text;
  transform-origin: 0 0;
}

.sakutto-page__text ::selection {
  background: color-mix(in srgb, var(--accent, #2563eb) 32%, transparent);
  color: transparent;
}

/*
 * A selection's translation, shown beside the selection rather than over it: a reader who
 * asked for one paragraph wants to compare it with the original.
 */
.sakutto-select {
  position: absolute;
  z-index: 5;
  max-height: 45%;
  padding: 10px 12px;
  overflow: auto;
  border: 1px solid color-mix(in srgb, var(--accent, #2563eb) 35%, #d5dbe4);
  border-radius: 8px;
  background: #ffffff;
  box-shadow: 0 6px 22px rgb(15 23 32 / 16%);
  color: #111111;
  font: 13px/1.65 "Hiragino Sans", "Noto Sans JP", "Yu Gothic", system-ui, sans-serif;
  white-space: pre-wrap;
}

.sakutto-select[hidden] {
  display: none;
}

.sakutto-select[data-state="failed"] {
  color: #8a1f1f;
}

.sakutto-page__layer {
  position: absolute;
  inset: 0;
  z-index: 2;
  overflow: hidden;
}

/*
 * Paint over the original glyphs below all translated text. Adjacent covers can share a
 * narrow strip around descenders and superscripts.
 */
.sakutto-cover-background {
  position: absolute;
  z-index: 0;
  background: ${PDF_PAPER_COLOR};
  pointer-events: none;
}

.sakutto-cover {
  position: absolute;
  z-index: 1;
  margin: 0;
  padding: 0;
  color: #111111;
  overflow: hidden;
  /* Wrapping is done in script against a measured width. Letting CSS wrap again is what
     made a line that fitted in the canvas overflow the box and vanish under overflow:hidden. */
  white-space: pre;
  overflow-wrap: normal;
  word-break: keep-all;
  font-kerning: normal;
  text-align: start;
}

/* A figure box label is a single fitted line over the drawing's own box. Its cover must stay
   inside that rectangle: a wrapped or blurred line would sit on the arrows and box rules. */
.sakutto-cover[data-figure-label="true"] {
  white-space: pre;
  overflow: hidden;
  word-break: keep-all;
}

.sakutto-cover sup,
.sakutto-cover sub {
  font-size: 0.75em;
  line-height: 0;
  position: relative;
  vertical-align: baseline;
}

.sakutto-cover sup {
  top: -0.4em;
}

.sakutto-cover sub {
  top: 0.15em;
}

/* The clipped case: the box is capped and its last line fades, so a reader can tell there is
   more text without the page gaining a scrollbar. */
.sakutto-cover[data-clipped="true"]::after {
  content: "";
  position: absolute;
  inset: auto 0 0 0;
  height: 1.2em;
  background: linear-gradient(to bottom, rgb(255 255 255 / 0%), ${PDF_PAPER_COLOR});
  pointer-events: none;
}

.sakutto-page__missing {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: none;
  place-content: center;
  padding: 24px;
  background: rgb(255 255 255 / 82%);
  color: #1f2937;
  font: 13px/1.55 "Segoe UI", "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif;
  text-align: center;
}

/* A page with no text layer shows the notice, and so does a page whose OCR pass failed: even
   with native fallback blocks the reader needs to know the scan was never transcribed. Every
   other page keeps the node out of the way, and a page that sets neither flag cannot leave a
   stale notice on screen. */
.sakutto-page[data-page-empty="true"] .sakutto-page__missing,
.sakutto-page[data-ocr-failed="true"] .sakutto-page__missing {
  display: grid;
}

/* Only a page whose OCR pass found no bundle gets an action: the reader never offers to
   download a model for a page that already has readable text. */
.sakutto-ocr-prompt {
  display: grid;
  gap: 10px;
  justify-items: center;
  max-width: 320px;
}

.sakutto-ocr-download {
  padding: 7px 12px;
  border: 1px solid #3157c8;
  border-radius: 6px;
  background: #3157c8;
  color: #ffffff;
  font: inherit;
  cursor: pointer;
}

.sakutto-ocr-download:disabled {
  opacity: 0.6;
  cursor: default;
}

.sakutto-ocr-progress {
  color: #536173;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.sakutto-ocr-progress[hidden] {
  display: none;
}

.sakutto-page__render-failed {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: none;
  place-content: center;
  padding: 24px;
  background: rgb(255 255 255 / 82%);
  color: #1f2937;
  font: 13px/1.55 "Segoe UI", "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif;
  text-align: center;
}

.sakutto-page[data-render-failed="true"]:not([data-page-empty="true"]) .sakutto-page__render-failed {
  display: grid;
}

/*
 * Reflowed bilingual reading: the left pane keeps the page as drawn, the right pane reads as
 * ordinary text with the source shown above each translated block. The two panes share the
 * page row and therefore the same scroll, so no scroll synchronisation is needed.
 */
.sakutto-bilingual {
  display: none;
}

[data-bilingual="true"] .sakutto-page {
  aspect-ratio: auto !important;
}

[data-bilingual="true"] .sakutto-page__pane--original .sakutto-page__canvas {
  height: auto;
}

[data-bilingual="true"] .sakutto-page__pane--translated .sakutto-page__canvas,
[data-bilingual="true"] .sakutto-page__pane--translated .sakutto-page__layer,
[data-bilingual="true"] .sakutto-page__pane--translated .sakutto-page__text {
  display: none;
}

/* A page with no text, a failed OCR pass or a failed render still needs a visible message in
   the reading pane; hiding it left a blank column with no explanation. */
[data-bilingual="true"] .sakutto-page__pane--translated .sakutto-page__missing,
[data-bilingual="true"] .sakutto-page__pane--translated .sakutto-page__render-failed {
  position: static;
  inset: auto;
  grid-auto-flow: row;
  background: none;
  padding: 16px 18px;
}

[data-bilingual="true"] .sakutto-bilingual {
  display: block;
  padding: 16px 18px;
  font: 15px/1.7 "Hiragino Sans", "Noto Sans JP", "Segoe UI", system-ui, sans-serif;
}

.sakutto-bilingual__row {
  margin: 0 0 18px;
  padding: 0 0 14px;
  border-bottom: 1px solid rgb(148 163 184 / 30%);
}

.sakutto-bilingual__row:last-child {
  border-bottom: 0;
}

.sakutto-bilingual__source {
  margin: 0 0 6px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.55;
}

.sakutto-bilingual__translation {
  margin: 0;
  color: #1f2937;
  overflow-wrap: anywhere;
}

.sakutto-bilingual__row[data-state="kept"] .sakutto-bilingual__translation {
  color: #94a3b8;
  font-style: italic;
}

.sakutto-bilingual__row[data-role="heading"] .sakutto-bilingual__translation {
  font-weight: 700;
}

/*
 * Marker for a translation that did not fit in place. It sits on the source box so a reader
 * can open the full text without the page painting a cut sentence over the original.
 */
.sakutto-overflow {
  position: absolute;
  z-index: 5;
  padding: 0 3px;
  border: 1px solid rgb(100 116 139 / 55%);
  border-radius: 6px;
  background: rgb(255 255 255 / 88%);
  color: #64748b;
  font: 600 10px/1 system-ui, sans-serif;
  cursor: pointer;
}
.sakutto-overflow:hover,
.sakutto-overflow[aria-expanded="true"] {
  border-color: #475569;
  color: #334155;
}
.sakutto-overflow:focus-visible {
  outline: 2px solid #64748b;
  outline-offset: 2px;
}
`;
