import { fitText, growBudgetFor, HINTING_WRAP, MIN_FONT_SIZE, type FitResult } from './fit';
import { boxBottom, boxRight, intersectionArea, type Box } from './geometry';
import {
  verticalWriting,
  type AnyBlockRole,
  type BlockAlign,
  type LayoutBlock,
  type PageLayout,
} from './layout';

/** Space kept clear at the foot of a page, in points, so a last paragraph cannot run off it. */
export const PAGE_FOOT_MARGIN = 28;

/** Two boxes that share this much area, in square points, are treated as overlapping. */
export const OVERLAP_AREA = 1;
/** White space kept at a box's right edge so two columns never touch, in points. */
const GUTTER_CLEARANCE = 4;
const GUTTER_PAGE_FRACTION = 0.49;
const COVER_LINE_PAD_X = 2;

// Reserve one point for the border and one for the fitter's rounding allowance.
const WIDTH_SLACK = 1;
const BORDER_PAD = 1;
const FRAME_INSET = BORDER_PAD + WIDTH_SLACK;

function framedTop(block: LayoutBlock): number {
  return block.frame ? Math.max(block.box.y, block.frame.y + BORDER_PAD) : block.box.y;
}

function framedCoverBudget(block: LayoutBlock): number {
  return block.frame
    ? Math.max(0, boxBottom(block.frame) - framedTop(block) - BORDER_PAD)
    : Infinity;
}

function leftColumnPaintCap(gutter: number): number {
  return gutter + COVER_LINE_PAD_X;
}

/**
 * A central gap at most this wide can be ordinary justified word spacing. Using the OCR
 * splitter's 6pt physical floor here turned a legal single-column line's 7pt word space into
 * a false cross-column cover; a merged column row leaves a gap at least this wide.
 */
const MERGED_COLUMN_GUTTER = 10;
/**
 * A full-width heading or caption can have a generous 12pt word space exactly on the page
 * gutter, so it needs a clearly wider white gap before it counts as two fused columns.
 */
const MERGED_HEADING_GUTTER = 16;
/**
 * Extra cover below the source box, as a fraction of em, to hide Latin descenders.
 *
 * 0.22em covers `g`/`p`/`y` without the 0.32em pad that grew covers into the next block.
 */
export const COVER_DESCENDER_EM = 0.22;
/** Tiny extra above the source box, as a fraction of em. Keep small so covers do not collide. */
export const COVER_PAD_TOP_EM = 0.02;
/**
 * How much a CSS line at `fontSize * scale` px can grow past the canvas measure at the
 * source point size, as a fraction. Font hinting at the painted size is the usual cause.
 */
export const HINTING_GROWTH = 1.015;
/** Extra cover width, in CSS pixels, so a hinted last glyph is not clipped. */
export const HINTING_PAD_PX = 2;
/** Largest scale the reader uses; the layout-only clip check assumes this worst case. */
export const DEFAULT_PAINT_SCALE = 1.6;

/** Hinting pad in page points at the given paint scale. */
export function hintingPadPt(scale = DEFAULT_PAINT_SCALE): number {
  return HINTING_PAD_PX / Math.max(0.4, scale);
}

export function descenderPad(fontSize: number): number {
  return fontSize * COVER_DESCENDER_EM;
}

export interface PlaceRequest {
  layout: PageLayout;
  translationOf: (block: LayoutBlock) => string;
  target: 'ja' | 'en' | 'other';
  measure: (block: LayoutBlock, text: string, fontSize: number) => number;
  /** Page height in points. 0 means "unknown": growth then uses the default allowance. */
  pageHeight: number;
  /** Page width in points. 0 means wrapping stays inside the block's own room. */
  pageWidth?: number;
}

interface DrawnBox extends Box {
  tableCellRight?: number | undefined;
}

export interface PlacedBlock {
  block: LayoutBlock;
  translation: string;
  fit: FitResult | null;
  /**
   * False when the translation must not be drawn: it did not fit, it would cover another
   * block, or restoring an inline formula failed. The original typesetting stays visible.
   */
  paint: boolean;
  /**
   * True when a translation exists but is not painted in place. The reader shows a marker
   * that opens the full translation, so the page never displays a cut sentence.
   */
  overflow: boolean;
  /** The box that would be drawn, in page points, or null when `paint` is false. */
  drawn: DrawnBox | null;
}

/**
 * Fits every translated block of a page and drops any that would cover another.
 *
 * This is the layout-only path the tests run: no engine, no DOM. The reader uses the same
 * grow and overlap rules so a green unit test is the same decision a painted page makes.
 */
/** Painted blocks whose cover stops short of the source box bottom (original glyphs show through). */
export function underCoveredProse(placed: readonly PlacedBlock[]): number {
  let count = 0;
  for (const entry of placed) {
    if (!entry.paint || !entry.drawn) continue;
    if (
      entry.block.role !== 'prose' &&
      entry.block.role !== 'heading' &&
      entry.block.role !== 'caption'
    ) {
      continue;
    }
    const sourceBottom = entry.block.box.y + entry.block.box.height;
    const coverBottom = entry.drawn.y + entry.drawn.height;
    if (coverBottom + 1.5 < sourceBottom) count += 1;
  }
  return count;
}

export function placePage(request: PlaceRequest): PlacedBlock[] {
  const obstacles = pageObstacles(request.layout);
  const pageWidth = request.pageWidth ?? request.layout.pageWidth ?? 0;

  const placed: PlacedBlock[] = request.layout.blocks.map((block) => {
    const translation = request.translationOf(block).trim();
    if (translation.length === 0) {
      return { block, translation: '', fit: null, paint: false, overflow: false, drawn: null };
    }
    const measureAt = (text: string, size: number) => request.measure(block, text, size);
    const fit = fitTranslation(
      block,
      translation,
      request.target,
      measureAt,
      obstacles,
      pageWidth,
      request.pageHeight,
    );
    // A translation that does not fit is not shown in place. Cutting it short would be a
    // wrong translation. The full text is kept for a marker the reader can open.
    if (!fit.fits || lineOverflows(fit, fit.width, (text) => measureAt(text, fit.fontSize))) {
      return { block, translation, fit, paint: false, overflow: true, drawn: null };
    }
    const drawn = drawnBox(block, fit, fit.width, pageWidth);
    if (exceedsPage(drawn, pageWidth, request.pageHeight)) {
      return { block, translation, fit, paint: false, overflow: true, drawn: null };
    }
    return {
      block,
      translation,
      fit,
      paint: true,
      overflow: false,
      drawn,
    };
  });

  return resolveOverlaps(placed, pageWidth);
}

/** Fits a translation to the same bounds in the reader and in layout-only checks. */
export function fitTranslation(
  block: LayoutBlock,
  translation: string,
  target: PlaceRequest['target'],
  measure: (text: string, size: number) => number,
  obstacles: readonly PlacementObstacle[],
  pageWidth: number,
  pageHeight: number,
): FitResult {
  const availableGrowth =
    verticalWriting(block) || block.role === 'label'
      ? 0
      : pageGrowBudget(block, obstacles, pageHeight);
  const growBudget = block.frame
    ? Math.max(
        0,
        Math.min(availableGrowth, boxBottom(block.frame) - boxBottom(block.box) - FRAME_INSET) -
          (framedTop(block) - block.box.y),
      )
    : availableGrowth;
  const width = wrapWidth(block, obstacles, pageWidth);
  const columnCap =
    pageWidth > 0 && block.column !== undefined
      ? columnInteriorCap(block, obstacles, pageWidth)
      : null;
  const room = block.room.width > 0 ? block.room.width : block.box.width;
  const expandedWidth =
    pageWidth > 0 && columnCap === null && width > Math.min(room, block.box.width);
  const maxCoverHeight = framedCoverBudget(block);
  const minCoverHeight = block.frame ? block.box.height + descenderPad(block.fontSize) : 0;
  const fitAt = (width: number, singleLine = block.singleLine, compactLabel = false): FitResult => {
    const fitted: FitResult = {
      ...fitText(
        {
          box: fitBox(block, width),
          growBudget,
          fontSize: block.fontSize,
          lineHeight: block.lineHeight,
          width,
          measure,
          role: block.role,
          singleLine,
          ...(compactLabel ? { compactLabel } : {}),
          ...(block.floatInset ? { floatInset: block.floatInset } : {}),
        },
        translation,
        target,
      ),
      expandedWidth,
    };
    if (!fitted.fits || Math.max(minCoverHeight, fitted.height) <= maxCoverHeight) {
      return fitted;
    }
    const visibleCount =
      minCoverHeight <= maxCoverHeight && fitted.lineHeight > 0
        ? Math.max(0, Math.min(fitted.lines.length, Math.floor(maxCoverHeight / fitted.lineHeight)))
        : 0;
    return {
      fits: false,
      fontSize: fitted.fontSize,
      lineHeight: fitted.lineHeight,
      lines: fitted.lines,
      height: fitted.height,
      visibleLines: fitted.lines.slice(0, visibleCount),
      width: fitted.width,
      ...(fitted.indentedLines !== undefined ? { indentedLines: fitted.indentedLines } : {}),
      ...(fitted.indentWidth !== undefined ? { indentWidth: fitted.indentWidth } : {}),
      ...(fitted.expandedWidth !== undefined ? { expandedWidth: fitted.expandedWidth } : {}),
    };
  };
  let fit = fitAt(width);
  const drawnX =
    block.frame || inlineProseFragment(block) ? block.box.x : Math.min(block.box.x, block.room.x);
  const limit = columnRefitEligible(block, pageWidth)
    ? paintLineLimit(block, width, drawnX, pageWidth, expandedWidth)
    : width;
  if (
    limit + WIDTH_SLACK < width &&
    lineOverflows(fit, limit, (text) => measure(text, fit.fontSize))
  ) {
    fit = fitAt(Math.max(1, limit));
  }

  // Small diagram labels already span two source rows. A more compact retry can use those
  // rows without borrowing space from the drawing or shrinking a neighbouring table cell.
  if (
    !fit.fits &&
    target === 'ja' &&
    block.role === 'label' &&
    block.tableCell !== true &&
    block.writing === 0 &&
    block.singleLine !== true &&
    block.lines.length === 2 &&
    block.fontSize <= 9
  ) {
    // The source ink already occupies this width. A gutter estimate may shave off the
    // last part of the label even when the actual neighbouring boxes leave it clear.
    const compactWidth = block.box.width;
    const compactLimit = columnRefitEligible(block, pageWidth)
      ? paintLineLimit(block, compactWidth, drawnX, pageWidth, false)
      : compactWidth;
    const compact = {
      ...fitAt(Math.max(1, Math.min(compactWidth, compactLimit)), false, true),
      expandedWidth: false,
    };
    if (
      compact.fits &&
      !lineOverflows(compact, compact.width, (text) => measure(text, compact.fontSize))
    ) {
      const drawn = drawnBox(block, compact, compact.width, pageWidth);
      const core = { ...drawn, height: Math.max(block.box.height, compact.height) };
      if (
        !obstacles.some((obstacle) => {
          if (obstacle === block.box || intersectionArea(core, obstacle) < OVERLAP_AREA) {
            return false;
          }
          // The artwork behind an existing label is safe to cover inside the same frame.
          return !(
            obstacle.artwork === true &&
            obstacle.x <= Math.min(block.box.x, core.x) &&
            obstacle.y <= core.y &&
            boxRight(obstacle) >= Math.max(boxRight(block.box), boxRight(core)) &&
            boxBottom(obstacle) >= boxBottom(core)
          );
        })
      ) {
        return compact;
      }
    }
  }

  if (
    block.tableCellRight === undefined ||
    block.role !== 'label' ||
    block.align !== 'left' ||
    block.writing !== 0 ||
    block.singleLine === true ||
    (fit.fits && !lineOverflows(fit, fit.width, (text) => measure(text, fit.fontSize)))
  )
    return fit;

  // The table's next column and its rules bound the retry. Also respect any artwork or
  // other page content that sits beside the cell but was not a member of its text row.
  let right = block.tableCellRight;
  if (pageWidth > 0) right = Math.min(right, pageWidth - GUTTER_CLEARANCE);
  for (const obstacle of obstacles) {
    if (
      obstacle.x >= boxRight(block.box) - 0.5 &&
      obstacle.x < right &&
      obstacle.y < boxBottom(block.box) &&
      boxBottom(obstacle) > block.box.y
    )
      right = obstacle.x - GUTTER_CLEARANCE;
  }
  const available = right - block.box.x;
  if (available <= Math.max(fit.width + WIDTH_SLACK, block.box.width + COVER_LINE_PAD_X)) {
    return fit;
  }
  let wider = fitAt(available, true);
  let compactWider = false;
  if (!wider.fits && target === 'ja') {
    const compact = fitAt(available, true, true);
    if (compact.fits) {
      wider = compact;
      compactWider = true;
    }
  }
  if (!wider.fits || (!compactWider && wider.fontSize < MIN_FONT_SIZE)) return fit;
  const ink = measure(wider.lines[0] ?? '', wider.fontSize) / HINTING_WRAP;
  if (ink > available) return fit;
  // Keep the cover tight to the translated ink so it leaves the rest of the cell visible.
  return {
    ...wider,
    width: Math.max(block.box.width + COVER_LINE_PAD_X, ink),
    tableCellRight: right,
  };
}

/** A page obstacle skipped by translation. It occupies space, but unlike a translated block it cannot grow downward. */
export interface PlacementObstacle extends Box {
  fixed?: boolean | undefined;
  /** A figure or image area, as opposed to text that must stay visible. */
  artwork?: true;
}

/** Every box that occupies space on the page: translatable blocks, skipped blocks, figures. */
export function pageObstacles(layout: PageLayout): PlacementObstacle[] {
  return [
    ...layout.blocks.map((block) => block.box),
    ...layout.skipped.map((block) => ({ ...block.box, fixed: true })),
    ...(layout.obstacles ?? []).map((box) => ({ ...box, artwork: true as const })),
  ];
}

/** Room below a block on its page, in points. Cells and labels do not grow; they use a marker. */
export function pageGrowBudget(
  block: Pick<LayoutBlock, 'box' | 'room' | 'role' | 'fontSize'>,
  neighbours: readonly Box[],
  pageHeight: number,
): number {
  const foot = pageHeight > 0 ? Math.max(0, pageHeight - PAGE_FOOT_MARGIN) : Infinity;
  const others = neighbours.filter((candidate) => candidate !== block.box);
  const room = growBudgetFor(block.box, others, block.room.x + block.room.width, foot);
  if (block.role === 'prose' || block.role === 'caption') return room;
  // A title that wraps to one extra line is still the title; longer than that opens a marker.
  if (block.role === 'heading') return Math.min(room, Math.max(block.fontSize * 1.4, 12));
  return 0;
}

const GUTTER_BAND = 0.14;
const GUTTER_ROW_REACH = 2;
const GUTTER_EDGE_TOLERANCE = 2;

/**
 * Side of the printed gutter a block belongs to, taken from its own box rather than from
 * `column` alone. OCR can label a right-column paragraph `0`, and native XY-cut can label a
 * full-width title `0`; neither is a reliable wall on its own. A box that actually crosses
 * the gutter is a genuinely spanning row and keeps its own measure.
 */
function columnSideFromBox(
  block: Pick<LayoutBlock, 'box' | 'column' | 'writing'>,
  pageWidth: number,
): 0 | 1 | null {
  if (pageWidth <= 0 || verticalWriting(block)) return null;
  if (block.column !== 0 && block.column !== 1) return null;
  const gutter = pageWidth * GUTTER_PAGE_FRACTION;
  // A wide column measure can end a point or two past the page midpoint. Only a box that
  // reaches well into the other half is a genuine spanning title.
  const tolerance = Math.max(6, pageWidth * 0.08);
  if (block.box.x < gutter && block.box.x + block.box.width <= gutter + tolerance) return 0;
  if (block.box.x + block.box.width > gutter && block.box.x >= gutter - tolerance) return 1;
  return null;
}

/**
 * Side of a body column the block really occupies. A full-width title or a fragment of one
 * can still carry `column: 0`; its box crosses the gutter, so there is no interior wall to
 * wrap or refit to. Gutter integrity checks use `columnSideFromBox` instead: a mis-grouped
 * right-column block must still be caught when it paints over the left column.
 */
function columnInteriorSide(
  block: Pick<LayoutBlock, 'box' | 'column' | 'writing'>,
  pageWidth: number,
): 0 | 1 | null {
  const side = columnSideFromBox(block, pageWidth);
  if (side === null || pageWidth <= 0) return null;
  const gutter = pageWidth * GUTTER_PAGE_FRACTION;
  if (
    block.box.x + GUTTER_CLEARANCE < gutter &&
    block.box.x + block.box.width > gutter + GUTTER_CLEARANCE
  ) {
    return null;
  }
  return side;
}

/** Whether the pre-paint wrap may be narrowed to a body column's wall. */
export function columnRefitEligible(
  block: Pick<LayoutBlock, 'box' | 'column' | 'writing'>,
  pageWidth: number,
): boolean {
  return columnInteriorSide(block, pageWidth) !== null;
}

/**
 * Physical gutter edge of a two-column page, from the boxes on the other side of the sheet.
 * Real column walls repeat across rows; a lone box near the middle is ordinary whitespace
 * unless it shares this row's vertical band. `null` means the page gives no column evidence
 * and the legacy free-space search may still be used.
 */
function gutterEdgeFor(
  side: 0 | 1,
  block: Pick<LayoutBlock, 'box' | 'onFirstPage'> & {
    role?: AnyBlockRole | undefined;
    fontSize?: number | undefined;
    lines?: LayoutBlock['lines'] | undefined;
  },
  obstacles: readonly Box[],
  pageWidth: number,
): number | null {
  const { box, role, lines } = block;
  const midpoint = pageWidth / 2;
  const band = pageWidth * GUTTER_BAND;
  const reach = Math.max(4, box.height * GUTTER_ROW_REACH);
  const top = box.y;
  const bottom = top + box.height;
  const sourceRight = boxRight(box);
  const multilineLabel = role === 'label' && (lines?.length ?? 0) > 1;
  // Repeated source lines establish the right edge. A single full line followed by a short
  // last line is not enough evidence to override a nearby boundary.
  const establishedProseWidth =
    side === 0 &&
    role === 'prose' &&
    (lines?.filter((line) => boxRight(line.box) >= sourceRight - GUTTER_EDGE_TOLERANCE).length ??
      0) >= 2;
  // Allow asymmetric margins on the title page. Later pages can have running headers.
  const bylineCenterTolerance = block.onFirstPage
    ? Math.max(GUTTER_EDGE_TOLERANCE, Math.min(6, (block.fontSize ?? 0) / 2))
    : GUTTER_EDGE_TOLERANCE;
  const candidates: { edge: number; top: number; onRow: boolean; needsSupport: boolean }[] = [];
  for (const obstacle of obstacles) {
    if (obstacle === box || obstacle.width <= 0) continue;
    // Skipped equations and artwork can bound their own row, but they are not evidence of a
    // text column on a neighbouring row.
    if ((obstacle as PlacementObstacle).fixed === true) continue;
    const edge = side === 0 ? obstacle.x : boxRight(obstacle);
    if (side === 0 ? edge <= box.x + 2 : edge >= box.x - 2) continue;
    if (Math.abs(edge - midpoint) > band) continue;
    const obstacleBottom = obstacle.y + obstacle.height;
    const overlapsRow = obstacle.y < bottom && obstacleBottom > top;
    const remoteIntrusion =
      !overlapsRow && side === 0 && edge < sourceRight - GUTTER_EDGE_TOLERANCE;
    // A centred box above that edge can be title-area metadata spanning the body columns.
    // Its left edge gives no evidence of a narrow right-hand column.
    if (
      establishedProseWidth &&
      remoteIntrusion &&
      obstacleBottom <= top &&
      Math.abs(obstacle.x + obstacle.width / 2 - midpoint) <= bylineCenterTolerance
    ) {
      continue;
    }
    const onRow = obstacle.y < bottom + reach && obstacleBottom > top - reach;
    candidates.push({
      edge,
      top: obstacle.y,
      onRow,
      needsSupport: multilineLabel && remoteIntrusion,
    });
  }
  // A remote edge inside the source needs evidence of a column on another row.
  // This keeps repeated table cells as walls while ignoring isolated equations and artwork.
  const supported = candidates.filter(
    (candidate) =>
      !candidate.needsSupport ||
      candidates.some(
        (other) =>
          Math.abs(other.edge - candidate.edge) <= GUTTER_EDGE_TOLERANCE &&
          Math.abs(other.top - candidate.top) > GUTTER_EDGE_TOLERANCE,
      ),
  );
  const onRow = supported.filter((candidate) => candidate.onRow);
  const pool = onRow.length > 0 ? onRow : supported.length >= 2 ? supported : [];
  if (pool.length === 0) return null;
  const edges = pool.map((candidate) => candidate.edge);
  return side === 0 ? Math.min(...edges) : Math.max(...edges);
}

/**
 * Width of a body column's interior, in points. Prose must wrap here rather than into the
 * free space beyond the source line: a cover is capped at the gutter, so a wider wrap is
 * clipped under `overflow: hidden` instead of being shown to the reader.
 */
function columnInteriorCap(
  block: Pick<LayoutBlock, 'box' | 'room' | 'column' | 'writing' | 'onFirstPage'> & {
    role?: AnyBlockRole | undefined;
    fontSize?: number | undefined;
    lines?: LayoutBlock['lines'] | undefined;
  },
  obstacles: readonly Box[],
  pageWidth: number,
): number | null {
  const side = columnInteriorSide(block, pageWidth);
  if (side === null) return null;
  const room = block.room.width > 0 ? block.room.width : block.box.width;
  const measure = Math.min(room, block.box.width);
  // A single-column paragraph can be assigned to column 0 too; its measure and its box
  // reach across the sheet, so there is no body column to stay inside.
  if (measure <= 0 || measure > pageWidth * 0.55) return null;
  const edge = gutterEdgeFor(side, block, obstacles, pageWidth);
  if (edge === null) return null;
  const wall =
    side === 0 ? edge - GUTTER_CLEARANCE - block.box.x : pageWidth - GUTTER_CLEARANCE - block.box.x;
  const capMeasure =
    block.role === 'heading'
      ? Math.max(measure, Math.min(measure * 2.4, (block.fontSize ?? 10) * 18))
      : measure;
  return Math.max(1, Math.min(capMeasure, wall));
}

/**
 * Width the translation wraps to. A little narrower than the room, so a canvas measurement
 * that disagrees with the CSS shaper by a hair still lands inside the painted box instead of
 * overflowing it and being clipped. `fitText` then wraps to `HINTING_WRAP` of this width so
 * font hinting at the painted CSS size cannot clip the last glyph.
 *
 * A block that belongs to a body column wraps to that column's interior, never to the free
 * space beyond it: the painted cover stops at the gutter, so a wider wrap would be cut off.
 * On a page without column evidence, body text may still use unused space to the right —
 * the side of a short last line — up to the next obstacle.
 */
export function wrapWidth(
  block: Pick<
    LayoutBlock,
    'box' | 'room' | 'role' | 'advance' | 'writing' | 'onFirstPage' | 'frame'
  > & {
    singleLine?: boolean | undefined;
    lines?: LayoutBlock['lines'] | undefined;
    column?: number | undefined;
    fontSize?: number | undefined;
  },
  obstacles: readonly Box[] = [],
  pageWidth = 0,
): number {
  if (verticalWriting(block)) return Math.max(1, block.advance);

  const columnCap =
    pageWidth > 0 && block.column !== undefined
      ? columnInteriorCap(
          {
            box: block.box,
            room: block.room,
            column: block.column,
            writing: block.writing,
            role: block.role,
            fontSize: block.fontSize,
            lines: block.lines,
            ...(block.onFirstPage ? { onFirstPage: true } : {}),
          },
          obstacles,
          pageWidth,
        )
      : null;
  // A figure box label is fitted to the rectangle drawn on the page. Growing it into the
  // artwork (or into a neighbouring column) would paint over the drawing it names.
  if (block.singleLine === true) {
    return Math.max(1, Math.min(block.box.width, columnCap ?? Infinity));
  }
  // A frame is an upper bound, never evidence for expanding a short line.
  const frameLimit = block.frame
    ? Math.max(block.box.width, boxRight(block.frame) - block.box.x - FRAME_INSET - hintingPadPt())
    : Infinity;
  let base = Math.max(1, block.room.width, block.box.width, block.advance);
  // A short standalone line does not measure its column; a wider aligned text row does.
  for (const obstacle of obstacles) {
    if (obstacle === block.box || (obstacle as PlacementObstacle).fixed === true) continue;
    if (Math.abs(obstacle.x - block.box.x) <= GUTTER_EDGE_TOLERANCE) {
      base = Math.max(base, obstacle.width);
    }
  }
  const tight = Math.max(1, base * 0.96);
  if (block.role !== 'prose' && block.role !== 'caption' && block.role !== 'heading') {
    return Math.max(1, Math.min(tight, columnCap ?? Infinity, frameLimit));
  }
  // The painted cover stops at the column wall. Wrapping even one word past it would put
  // translated text under the neighbouring column or clip it under `overflow: hidden`.
  // No free-space growth is allowed once the page proves the block sits in a body column.
  if (columnCap !== null) return Math.min(columnCap, frameLimit);

  let right = pageWidth > 0 ? pageWidth - GUTTER_CLEARANCE : Infinity;
  let boundedByObstacle = false;
  const top = block.box.y;
  const bottom = block.box.y + block.box.height;
  // A neighbouring block just above can still grow down into this row, so it also bounds
  // the unused space to the right. Looking only at boxes that already overlap vertically
  // let a paragraph widen into the next column and then lose the overlap pass to a larger
  // block on the other side.
  const reach = Math.max(1, block.box.height * 2);
  for (const obstacle of obstacles) {
    if (obstacle === block.box) continue;
    if (obstacle.x + 1 < block.box.x + block.box.width) continue;
    const obstacleBottom = obstacle.y + obstacle.height;
    const overlapsRow = obstacle.y < bottom && obstacleBottom > top;
    if ((obstacle as PlacementObstacle).fixed === true && !overlapsRow) continue;
    if (obstacleBottom < top - reach) continue;
    if (obstacle.y > bottom - 1) continue;
    right = Math.min(right, obstacle.x);
    boundedByObstacle = true;
  }
  const extra = right - GUTTER_CLEARANCE - block.box.x;
  if (!Number.isFinite(extra) || extra <= tight) {
    return capToPage(Math.min(frameLimit, Math.max(1, base * 0.98)), block.box.x, pageWidth);
  }
  // Never take more than a modest share past the source measure, so a paragraph cannot
  // walk into the next column when that column's first line happens to sit lower.
  const maxExpand =
    block.role === 'heading' ? Math.max(base * 2.4, (block.fontSize ?? 10) * 18) : base * 1.28;
  const grown = Math.max(1, Math.min(extra, maxExpand, frameLimit));
  const capped = capToPage(grown, block.box.x, pageWidth);
  // `drawnBox` caps a cover at the column wall, and wrapping even one word wider than that
  // cap clips the last glyph at the gutter. When an obstacle actually bounds this row, wrap
  // to the width that can be painted instead of the width the free-space search allowed.
  if (boundedByObstacle && pageWidth > 0 && block.column !== undefined) {
    return Math.max(
      1,
      capToColumn(
        capped,
        block.box.x,
        {
          box: block.box,
          room: block.room,
          column: block.column,
          writing: block.writing,
          role: block.role,
          fontSize: block.fontSize,
          lines: block.lines,
        },
        pageWidth,
      ),
    );
  }
  return capped;
}

/** True when body text is only part of a line and must not paint across the full column. */
export function inlineProseFragment(
  block: Pick<LayoutBlock, 'box' | 'room' | 'role' | 'fontSize' | 'text'>,
): boolean {
  if (block.role !== 'prose' && block.role !== 'heading' && block.role !== 'caption') {
    return false;
  }
  if (block.room.width <= 0) return false;
  const inset = block.box.x - block.room.x;
  if (
    (block.box.width < block.room.width * 0.6 && inset > 6) ||
    (inset > block.fontSize && block.box.width < block.room.width * 0.85)
  ) {
    return true;
  }
  // Room was trimmed to the token; treat short runs beside a line as inline fragments.
  return (
    block.box.width < block.fontSize * 14 &&
    block.text.length < 48 &&
    block.box.height <= block.fontSize * 2.5
  );
}

export function drawnBox(block: LayoutBlock, fit: FitResult, wrap = 0, pageWidth = 0): DrawnBox {
  if (verticalWriting(block)) {
    const descender = descenderPad(block.fontSize);
    const cross = Math.max(block.box.width, fit.height) + descender;
    const along = Math.max(block.box.height, wrap, block.advance);
    return { x: block.box.x, y: block.box.y, width: cross, height: along };
  }
  const descender = descenderPad(block.fontSize);
  const height = fit.fits
    ? Math.max(block.box.height + descender, fit.height)
    : Math.max(block.box.height + descender, fit.visibleLines.length * fit.lineHeight);
  if (fit.fits && fit.tableCellRight !== undefined) {
    return {
      x: block.box.x,
      y: block.box.y,
      width: fit.width,
      height,
      tableCellRight: fit.tableCellRight,
    };
  }
  if (block.singleLine === true) {
    return {
      x: block.box.x,
      y: framedTop(block),
      width: capToPage(block.box.width, block.box.x, pageWidth),
      height,
    };
  }
  const fragment = block.frame !== undefined || inlineProseFragment(block);
  const x = fragment ? block.box.x : Math.min(block.box.x, block.room.x);
  const baseWidth = block.frame
    ? Math.max(block.box.width, wrap)
    : fragment
      ? Math.max(block.box.width, wrap, block.advance)
      : Math.max(block.room.width, block.box.width, wrap, block.advance);
  const width = capToColumn(baseWidth, x, block, pageWidth, fit.expandedWidth === true);
  return {
    x,
    y: framedTop(block),
    width,
    height,
  };
}

/** Box `fitText` measures against: for a page-rotated line the em is the height budget. */
export function fitBox(block: LayoutBlock, wrap: number): Box {
  if (block.frame) {
    const y = framedTop(block);
    return {
      ...block.box,
      y,
      height: Math.max(0, Math.min(block.box.height, boxBottom(block.frame) - y - FRAME_INSET)),
    };
  }
  if (!verticalWriting(block)) return block.box;
  const em = Math.min(block.box.width, block.box.height);
  return { x: block.box.x, y: block.box.y, width: wrap, height: Math.max(0.1, em) };
}

/** True when a fitted line is wider than the width wrapping was asked to honour. */
export function lineOverflows(
  fit: FitResult,
  width: number,
  measure: (text: string) => number,
): boolean {
  const lines = fit.fits ? fit.lines : fit.visibleLines;
  const indented = fit.indentedLines ?? 0;
  const indent = fit.indentWidth ?? 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const lineBudget = index < indented ? Math.max(1, width - indent) : width;
    if (measure(line) > lineBudget + WIDTH_SLACK) return true;
  }
  return false;
}

/**
 * CSS width of a horizontally-written cover, in page points.
 *
 * `drawnBox` may come out a fraction of a point narrower than the wrap after `capToPage`.
 * Painting to that trimmed width with `overflow: hidden` clips the last glyph, so the cover
 * is at least as wide as the wrap, plus a small hinting pad for the CSS size.
 */
export function coverPaintWidth(
  fitWidth: number,
  drawnWidth: number,
  scale = DEFAULT_PAINT_SCALE,
): number {
  return Math.max(fitWidth, drawnWidth) + hintingPadPt(scale);
}

/**
 * Left edge of a widened cover, in page points, so centre/right alignment stays on the
 * original box. Extra width from the wrap or the hinting pad hangs off the opposite side.
 */
export function coverPaintOriginX(
  drawnX: number,
  drawnWidth: number,
  paintWidth: number,
  align: BlockAlign,
): number {
  const extra = paintWidth - drawnWidth;
  if (align === 'right') return drawnX - extra;
  if (align === 'center') return drawnX - extra / 2;
  return drawnX;
}

/**
 * Painted cover in page points: wrap width, hinting pad, and alignment offset, capped to
 * the page so a pad cannot walk into the next column's gutter.
 */
export function coverPaintLayout(
  block: Pick<LayoutBlock, 'align' | 'writing' | 'column' | 'box' | 'room' | 'lines' | 'frame'> & {
    role?: AnyBlockRole | undefined;
    fontSize?: number | undefined;
  },
  fitWidth: number,
  drawn: DrawnBox,
  scale = DEFAULT_PAINT_SCALE,
  pageWidth = 0,
  allowExpandedInterior = false,
): { x: number; width: number } {
  if (verticalWriting(block)) return { x: drawn.x, width: drawn.width };
  if (drawn.tableCellRight !== undefined) {
    return {
      x: drawn.x,
      width: Math.min(
        drawn.tableCellRight - drawn.x,
        coverPaintWidth(fitWidth, drawn.width, scale),
      ),
    };
  }
  const fitCap =
    pageWidth > 0
      ? capToColumn(fitWidth, drawn.x, block, pageWidth, allowExpandedInterior)
      : fitWidth;
  const width =
    drawn.width + 0.5 < fitCap * 0.75
      ? drawn.width + hintingPadPt(scale)
      : coverPaintWidth(fitCap, drawn.width, scale);
  const x = coverPaintOriginX(drawn.x, drawn.width, width, block.align);
  let left = Math.max(0, x);
  let painted = width + Math.min(0, x);
  if (pageWidth > 0) {
    painted = capToColumn(painted, left, block, pageWidth, allowExpandedInterior);
    if (left < drawn.x && left + painted < drawn.x + drawn.width) {
      left = Math.min(drawn.x, drawn.x + drawn.width - painted);
    }
  }
  if (block.frame) {
    const right = Math.min(
      left + painted,
      Math.max(boxRight(block.box), boxRight(block.frame) - BORDER_PAD),
    );
    left = Math.max(left, Math.min(block.box.x, block.frame.x + BORDER_PAD));
    painted = right - left;
  }
  return { x: left, width: painted };
}

/**
 * Extra width painted lines occupy beyond the box they are drawn in, in points.
 *
 * Horizontal writing is clipped by the painted cover width (wrap, plus hinting pad). A line
 * is compared at `HINTING_GROWTH` so a canvas measure at the source point size is not treated
 * as identical to CSS at `fontSize * scale` px. Vertical writing is wrapped to `fit.width`
 * and then rotated, so that wrap width is the edge that must not be crossed.
 */
export function clippedPaintWidth(
  entry: PlacedBlock,
  measure: (text: string, fontSize: number) => number,
  scale = DEFAULT_PAINT_SCALE,
  pageWidth = 0,
): number {
  if (!entry.paint || !entry.fit || entry.fit.lines.length === 0) return 0;
  const along = verticalWriting(entry.block)
    ? entry.fit.width + hintingPadPt(scale)
    : coverPaintLayout(
        entry.block,
        entry.fit.width,
        entry.drawn ?? { x: 0, y: 0, width: entry.fit.width, height: 0 },
        scale,
        pageWidth,
      ).width;
  let extra = 0;
  const core = verticalWriting(entry.block)
    ? entry.fit.width
    : Math.max(entry.fit.width, entry.drawn?.width ?? entry.fit.width);
  if (along + 1e-9 < core) extra += core - along;
  for (const line of entry.fit.lines) {
    const hinted = measure(line, entry.fit.fontSize) * HINTING_GROWTH;
    extra += Math.max(0, hinted - along);
  }
  return extra;
}

function capToPage(width: number, x: number, pageWidth: number): number {
  if (pageWidth <= 0) return width;
  return Math.max(1, Math.min(width, pageWidth - x - GUTTER_CLEARANCE));
}

/** True when source lines cross the column gutter (title, author, byline rows). */
export function blockSpansGutter(
  block: Pick<LayoutBlock, 'box' | 'lines'>,
  pageWidth: number,
): boolean {
  if (pageWidth <= 0) return false;
  const gutter = pageWidth * GUTTER_PAGE_FRACTION;
  const left =
    block.lines.length > 0 ? Math.min(...block.lines.map((line) => line.box.x)) : block.box.x;
  const right =
    block.lines.length > 0
      ? Math.max(...block.lines.map((line) => line.box.x + line.box.width))
      : block.box.x + block.box.width;
  return left + 4 < gutter && right > gutter + GUTTER_CLEARANCE;
}

/**
 * A short, centred one-line title described without OCR's explicit title marker.
 *
 * Native layout and hand-built blocks can only be recognised from geometry: a fused body row
 * fills both column measures, while a centred title is a narrow line whose middle gap is word
 * spacing. Requiring both the narrow measure and title-like text keeps a genuine fused row a
 * cross-column cover. Longer OCR titles carry the titleRow marker instead.
 */
function spanningTitleRow(block: LayoutBlock, pageWidth: number): boolean {
  if (block.column > 0 || block.lines.length !== 1) return false;
  const pieces = [...(block.lines[0]?.pieces ?? [])].sort((a, b) => a.box.x - b.box.x);
  if (pieces.length !== 2) return false;
  const left = pieces[0]!;
  const right = pieces[1]!;
  if (
    Math.abs(left.box.y - right.box.y) >
    Math.max(2, Math.min(left.box.height, right.box.height) * 0.3)
  ) {
    return false;
  }
  const text = block.text.trim();
  if (text.length === 0 || text.length > 48 || /[.!?。]$/u.test(text)) return false;
  const words = text.split(/\s+/u).filter(Boolean);
  if (words.length < 2 || words.length > 8 || !/^\p{Lu}/u.test(text)) return false;
  const lineWidth =
    Math.max(left.box.x + left.box.width, right.box.x + right.box.width) -
    Math.min(left.box.x, right.box.x);
  if (lineWidth >= pageWidth * 0.7) return false;
  const gapCentre = (left.box.x + left.box.width + right.box.x) / 2;
  return Math.abs(gapCentre - pageWidth / 2) <= pageWidth * 0.12;
}

/**
 * A `titleRow` marker alone is not enough to excuse a gutter-wide gap: the OCR title heuristic
 * can keep a short capitalised body row whole. Only a single printed line whose second fragment
 * starts a title-like piece is unambiguous title whitespace.
 */
function markedTitleRow(block: LayoutBlock): boolean {
  if (block.titleRow !== true || block.lines.length !== 1) return false;
  const pieces = [...(block.lines[0]?.pieces ?? [])].sort((a, b) => a.box.x - b.box.x);
  if (pieces.length < 2) return false;
  const second =
    pieces
      .slice(1)
      .find((piece) => piece.text.trim().length > 0)
      ?.text.trim() ?? '';
  return /^(\p{Lu}|\d|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/u.test(second);
}

/**
 * True when one source line holds text from both columns.
 *
 * A title or byline also spans the page, but its word gaps are ordinary spacing and its pieces
 * share one baseline. A merged reading line either leaves a white gutter between two column
 * chunks or combines two source rows at slightly different y. A cover for such a block paints
 * over the neighbouring column even though `blockSpansGutter` reports a legitimate span.
 */
function blockMergesColumns(block: LayoutBlock, pageWidth: number): boolean {
  if (pageWidth <= 0) return false;
  // A narrow centred title's middle gap is title whitespace, not a fused body row.
  if (spanningTitleRow(block, pageWidth)) return false;
  // A heading or caption that spans the page is usually a full-width title, not a row of
  // two columns fused together. OCR splits such titles into two text regions with a word
  // gap near the gutter, so they need a wider gap than prose before counting as a merge.
  const spanningTitle =
    block.column <= 0 &&
    (block.role === 'heading' || block.role === 'caption' || markedTitleRow(block));
  const minimumGutter = spanningTitle ? MERGED_HEADING_GUTTER : MERGED_COLUMN_GUTTER;
  const gutter = pageWidth * GUTTER_PAGE_FRACTION;
  const gapAtPrintedGutter = (leftEnd: number, rightStart: number): boolean => {
    const centre = (leftEnd + rightStart) / 2;
    return Math.abs(centre - pageWidth / 2) <= pageWidth * 0.12;
  };
  return block.lines.some((line) => {
    const pieces = line.pieces;
    if (pieces.length < 2) return false;
    const left = pieces.filter((piece) => piece.box.x + piece.box.width / 2 < gutter);
    const right = pieces.filter((piece) => piece.box.x + piece.box.width / 2 >= gutter);
    if (left.length > 0 && right.length > 0) {
      const leftEnd = Math.max(...left.map((piece) => piece.box.x + piece.box.width));
      const rightStart = Math.min(...right.map((piece) => piece.box.x));
      const gutterWidth = rightStart - leftEnd;
      // A full-width title can have an ordinary 6-12pt word gap exactly at the page gutter.
      // A merged column row's gutter is wider than any word gap inside either column, and
      // a spanning heading must clear the stricter title threshold as well.
      const widestInnerGap = (group: typeof pieces): number => {
        const ordered = [...group].sort((a, b) => a.box.x - b.box.x);
        let widest = 0;
        for (let index = 1; index < ordered.length; index += 1) {
          const previous = ordered[index - 1]!;
          widest = Math.max(
            widest,
            (ordered[index]?.box.x ?? 0) - (previous.box.x + previous.box.width),
          );
        }
        return widest;
      };
      if (
        gutterWidth >= minimumGutter &&
        gutterWidth > Math.max(widestInnerGap(left), widestInnerGap(right)) + 0.001 &&
        // Native XY-cut assigns a full-width heading to its parent column (0), not -1. Its wide
        // word gap can be far from the printed gutter, so every column needs this check: a real
        // two-column merge leaves its white gutter near the middle of the page.
        gapAtPrintedGutter(leftEnd, rightStart)
      ) {
        return true;
      }
    }
    if (pieces.length < 4) return false;
    const height = pieces.reduce((sum, piece) => sum + piece.box.height, 0) / pieces.length;
    const tops = pieces.map((piece) => piece.box.y).sort((a, b) => a - b);
    let step = 0;
    let boundary = -1;
    for (let index = 1; index < tops.length; index += 1) {
      const gap = (tops[index] ?? 0) - (tops[index - 1] ?? 0);
      if (gap > step) {
        step = gap;
        boundary = index;
      }
    }
    if (boundary < 0 || step <= Math.max(0.5, height * 0.08)) return false;
    const splitAt = ((tops[boundary - 1] ?? 0) + (tops[boundary] ?? 0)) / 2;
    const upper = pieces.filter((piece) => piece.box.y < splitAt);
    const lower = pieces.filter((piece) => piece.box.y >= splitAt);
    if (upper.length < 2 || lower.length < 2) return false;
    const centre = (group: typeof pieces): number =>
      (Math.min(...group.map((piece) => piece.box.x)) +
        Math.max(...group.map((piece) => piece.box.x + piece.box.width))) /
      2;
    return Math.abs(centre(upper) - centre(lower)) > pageWidth * 0.2;
  });
}

/** Caps cover width so a translation cannot paint over the neighbour column. */
function capToColumn(
  width: number,
  x: number,
  block: Pick<LayoutBlock, 'box' | 'room' | 'column' | 'writing'> & {
    role?: AnyBlockRole | undefined;
    fontSize?: number | undefined;
    lines?: readonly { box: Box }[] | undefined;
  },
  pageWidth: number,
  allowExpandedInterior = false,
): number {
  const capped = capToPage(width, x, pageWidth);
  const side = columnInteriorSide(block, pageWidth);
  if (side === null) return capped;
  // The column interior is the wall both the wrap and the cover respect. Taking it from
  // the block's own measure (and not from `column`) keeps a right-column paragraph whose
  // region tree reported `0` from being cut to a gutter sliver.
  const room = block.room.width > 0 ? block.room.width : block.box.width;
  const baseInterior = Math.min(room, block.box.width);
  const interior =
    block.role === 'heading'
      ? Math.max(baseInterior, Math.min(baseInterior * 2.4, (block.fontSize ?? 10) * 18))
      : baseInterior;
  const sourceRight =
    block.lines && block.lines.length > 0
      ? Math.max(...block.lines.map((line) => line.box.x + line.box.width))
      : block.box.x + block.box.width;
  const gutter = pageWidth * GUTTER_PAGE_FRACTION;
  const leftLimit = Math.min(
    leftColumnPaintCap(gutter),
    Math.max(gutter - GUTTER_CLEARANCE, sourceRight + COVER_LINE_PAD_X),
  );
  const wall = side === 0 ? leftLimit - x : pageWidth - GUTTER_CLEARANCE - x;
  if (allowExpandedInterior) return capped;
  return Math.max(1, Math.min(capped, interior, wall));
}

/**
 * Line width the painted cover can actually honour. Called before painting so a wrap that
 * the column wall would clip is refused (and offered as overflow) instead of being drawn
 * with a truncated last glyph.
 */
export function paintLineLimit(
  block: Pick<LayoutBlock, 'box' | 'room' | 'column' | 'writing'> & {
    role?: AnyBlockRole | undefined;
    fontSize?: number | undefined;
    lines?: readonly { box: Box }[] | undefined;
  },
  width: number,
  x: number,
  pageWidth: number,
  allowExpandedInterior = false,
): number {
  return capToColumn(width, x, block, pageWidth, allowExpandedInterior);
}

const PAINT_MISMATCH_PT = 3;

/** Recover source ink just past the left-column cap without giving the translation more width. */
export function sourceEdgePatches(
  block: LayoutBlock,
  paint: { x: number; width: number },
  drawn: Box,
  layout: PageLayout,
): Box[] {
  if (
    block.role !== 'prose' ||
    block.tableCell ||
    block.floatInset ||
    columnInteriorSide(block, layout.pageWidth) !== 0
  ) {
    return [];
  }
  const right = paint.x + paint.width;
  const columnCap = leftColumnPaintCap(layout.pageWidth * GUTTER_PAGE_FRACTION);
  if (Math.abs(right - columnCap) > 0.05) return [];

  const clippedLines = block.lines.filter((line) => boxRight(line.box) > right);
  if (
    clippedLines.length === 0 ||
    clippedLines.some((line) => boxRight(line.box) - right > COVER_LINE_PAD_X)
  ) {
    return [];
  }

  const clearance = 0.5;
  const neighbours = [
    ...[...layout.blocks, ...layout.skipped]
      .filter((other) => other !== block)
      .map((other) => other.box),
    ...layout.obstacles,
  ].filter((box) => boxRight(box) > right && box.x < right + COVER_LINE_PAD_X + 2 * clearance);
  const patches: Box[] = [];
  for (const { box: line } of clippedLines) {
    const lineBottom = boxBottom(line);
    let top = Math.max(drawn.y - block.fontSize * COVER_PAD_TOP_EM, line.y - clearance);
    let bottom = Math.min(boxBottom(drawn), lineBottom + descenderPad(block.fontSize));
    let limit = Math.min(layout.pageWidth, boxRight(line) + clearance);
    for (const box of neighbours) {
      const edge = boxBottom(box);
      if (box.x >= limit + clearance || box.y >= bottom || edge <= top) continue;
      if (box.y >= lineBottom) bottom = Math.min(bottom, box.y - clearance);
      else if (edge <= line.y) top = Math.max(top, edge + clearance);
      else limit = Math.min(limit, box.x - clearance);
    }
    if (limit > right && bottom > top) {
      // Overlap the base fill slightly so fractional canvas coordinates leave no seam.
      const left = right - clearance;
      patches.push({ x: left, y: top, width: limit - left, height: bottom - top });
    }
  }
  return patches;
}

export interface PaintIntegrityMetrics {
  uncoveredSourceLines: number;
  crossColumnCovers: number;
  drawnPaintMismatches: number;
}

/**
 * Column side used by the gutter integrity checks. A left-labelled box crossing the gutter
 * is a full-width row and may paint across it; a right-labelled one is a mis-grouping and
 * must still be reported when its cover reaches into the left column.
 */
function integrityColumnSide(
  block: Pick<LayoutBlock, 'box' | 'column' | 'writing'>,
  pageWidth: number,
): 0 | 1 | null {
  const side = columnSideFromBox(block, pageWidth);
  return side === 0 && columnInteriorSide(block, pageWidth) === null ? null : side;
}

/** Layout-only checks for painted covers vs source lines and column bounds. */
export function crossColumnViolation(
  entry: PlacedBlock,
  pageWidth: number,
  scale = DEFAULT_PAINT_SCALE,
): boolean {
  if (!entry.paint || !entry.fit || !entry.drawn) return false;
  const block = entry.block;
  if (verticalWriting(block)) return false;
  const paint = coverPaintLayout(
    block,
    entry.fit.width,
    entry.drawn,
    scale,
    pageWidth,
    entry.fit.expandedWidth,
  );
  return paintCrossesColumn(block, entry.drawn, paint, pageWidth);
}

function paintCrossesColumn(
  block: LayoutBlock,
  drawn: DrawnBox,
  paint: { x: number; width: number },
  pageWidth: number,
): boolean {
  if (drawn.tableCellRight !== undefined) {
    return paint.x + paint.width > drawn.tableCellRight + 0.5;
  }
  const gutter = pageWidth * GUTTER_PAGE_FRACTION;
  const mergesColumns = blockMergesColumns(block, pageWidth);
  const side = integrityColumnSide(block, pageWidth);
  if (side === 0 && paint.x + paint.width > leftColumnPaintCap(gutter)) return true;
  if (side !== null && side > 0 && paint.x < gutter - 2) return true;
  if (
    side === null &&
    mergesColumns &&
    paint.x < gutter - 2 &&
    paint.x + paint.width > gutter + 2
  ) {
    return true;
  }
  return false;
}

export function paintIntegrityMetrics(
  placed: readonly PlacedBlock[],
  pageWidth: number,
  scale = DEFAULT_PAINT_SCALE,
): PaintIntegrityMetrics {
  let uncoveredSourceLines = 0;
  let crossColumnCovers = 0;
  let drawnPaintMismatches = 0;
  if (pageWidth <= 0) {
    return { uncoveredSourceLines: 0, crossColumnCovers: 0, drawnPaintMismatches: 0 };
  }
  for (const entry of placed) {
    if (!entry.paint || !entry.fit || !entry.drawn) continue;
    const block = entry.block;
    if (verticalWriting(block)) continue;
    const paint = coverPaintLayout(
      block,
      entry.fit.width,
      entry.drawn,
      scale,
      pageWidth,
      entry.fit.expandedWidth,
    );
    if (
      (entry.drawn.width < 8 && entry.fit.width > 24) ||
      paint.width > entry.drawn.width + PAINT_MISMATCH_PT
    ) {
      drawnPaintMismatches += 1;
    }
    if (paintCrossesColumn(block, entry.drawn, paint, pageWidth)) crossColumnCovers += 1;
    for (const line of block.lines) {
      const needLeft = line.box.x - COVER_LINE_PAD_X;
      const needRight = line.box.x + line.box.width + COVER_LINE_PAD_X;
      if (paint.x > needLeft + 0.5 || paint.x + paint.width < needRight - 0.5) {
        uncoveredSourceLines += 1;
      }
    }
  }
  return { uncoveredSourceLines, crossColumnCovers, drawnPaintMismatches };
}

export function exceedsPage(box: Box, pageWidth: number, pageHeight: number): boolean {
  if (pageWidth > 0 && box.x + box.width > pageWidth + 1) return true;
  if (pageHeight > 0 && box.y + box.height > pageHeight + 1) return true;
  return false;
}

const ROLE_PRIORITY: Record<AnyBlockRole, number> = {
  heading: 10,
  prose: 20,
  caption: 30,
  cell: 40,
  label: 50,
  equation: 0,
  'figure-label': 0,
  code: 0,
  furniture: 0,
  identity: 0,
};

/**
 * When two painted boxes overlap, keep the larger block and leave the smaller fragment in
 * the source typesetting. A reference list or a table can produce a short fragment whose
 * grown translation lands on the paragraph beside it; dropping the fragment to a marker
 * keeps the page readable without withholding both translations. The dropped translation is
 * kept as overflow so the reader can still open it.
 */
/** True when overlap is only a sliver across the column gutter between neighbours. */
export function gutterSliverOverlap(
  firstCore: Box,
  secondCore: Box,
  firstColumn: number,
  secondColumn: number,
  pageWidth: number,
): boolean {
  if (pageWidth <= 0 || firstColumn === secondColumn) return false;
  const gutter = pageWidth * GUTTER_PAGE_FRACTION;
  const x1 = Math.max(firstCore.x, secondCore.x);
  const x2 = Math.min(boxRight(firstCore), boxRight(secondCore));
  const y1 = Math.max(firstCore.y, secondCore.y);
  const y2 = Math.min(firstCore.y + firstCore.height, secondCore.y + secondCore.height);
  if (x2 <= x1 || y2 <= y1) return false;
  return x1 >= gutter - 8 && x2 <= gutter + 12;
}

/** Same-row inline fragment beside a full-width line: the wide cover must not hide it. */
function ignoreInlineOverlap(left: PlacedBlock, right: PlacedBlock): boolean {
  const fragment = inlineProseFragment(left.block)
    ? left
    : inlineProseFragment(right.block)
      ? right
      : null;
  const wide = fragment === left ? right : fragment === right ? left : null;
  if (!fragment?.paint || !wide?.paint || !fragment.drawn || !wide.drawn) return false;
  const fragBase = fragment.block.lines[0]?.baseline ?? fragment.block.box.y;
  const sharedRow = wide.block.lines.some(
    (line) => Math.abs(line.baseline - fragBase) <= Math.max(fragment.block.fontSize * 0.4, 0.5),
  );
  if (!sharedRow) return false;
  if (fragment.block.box.x + 1 <= wide.block.box.x + wide.block.box.width * 0.55) {
    return false;
  }
  return intersectionArea(overlapRegion(wide) ?? wide.drawn, fragment.block.box) >= OVERLAP_AREA;
}

/**
 * Two stacked covers that only graze each other's top and bottom edge.
 *
 * A paragraph split inside a printed line leaves the head's box reaching a hair into the tail's
 * first line; a subscript also makes one line a little taller than its neighbours. Neither
 * collides with any translated text, yet an overlap this thin used to drop the smaller block to
 * a marker. A penetration of at most 0.3em, where one box starts in the lower half of the
 * other, is the same line gap measured twice, not two paragraphs on top of each other.
 */
export function stackedSliverOverlap(first: Box, second: Box, fontSize: number): boolean {
  const upper = first.y <= second.y ? first : second;
  const lower = upper === first ? second : first;
  const depth = upper.y + upper.height - lower.y;
  if (depth <= 0) return false;
  if (depth > fontSize * 0.3) return false;
  return lower.y >= upper.y + upper.height * 0.5;
}

export function resolveOverlaps(placed: readonly PlacedBlock[], pageWidth = 0): PlacedBlock[] {
  const next = placed.map((entry) => ({ ...entry }));
  const normal = next.filter((entry) => entry.drawn?.tableCellRight === undefined);
  for (let left = 0; left < normal.length; left += 1) {
    const first = normal[left];
    if (!first?.paint || !first.drawn) continue;
    for (let right = left + 1; right < normal.length; right += 1) {
      const second = normal[right];
      if (!second?.paint || !second.drawn) continue;
      if (ignoreInlineOverlap(first, second)) {
        const fragment = inlineProseFragment(first.block) ? first : second;
        const wide = fragment === first ? second : first;
        if (wide.drawn && fragment.block.box.x > wide.drawn.x + 1) {
          wide.drawn = {
            ...wide.drawn,
            width: Math.max(fragment.block.box.x - wide.drawn.x - GUTTER_CLEARANCE, 1),
          };
        }
        continue;
      }
      const firstCore = overlapRegion(first);
      const secondCore = overlapRegion(second);
      if (!firstCore || !secondCore) continue;
      if (
        gutterSliverOverlap(
          firstCore,
          secondCore,
          first.block.column,
          second.block.column,
          pageWidth,
        )
      ) {
        continue;
      }
      if (intersectionArea(firstCore, secondCore) < OVERLAP_AREA) continue;
      if (
        stackedSliverOverlap(
          firstCore,
          secondCore,
          Math.min(first.block.fontSize, second.block.fontSize),
        )
      ) {
        continue;
      }
      const drop = whichToHide(first, second);
      if (drop === 'left') {
        first.paint = false;
        first.drawn = null;
        first.overflow = first.translation.trim().length > 0;
        break;
      }
      second.paint = false;
      second.drawn = null;
      second.overflow = second.translation.trim().length > 0;
    }
  }
  if (normal.length === next.length) return next;

  // Place newly widened table labels after the regular text. A retry must never
  // displace a translation that already fits or introduce a new overlap.
  const occupied = normal.filter((entry) => entry.paint).map(overlapRegion);
  for (const entry of next) {
    if (!entry.paint || entry.drawn?.tableCellRight === undefined) continue;
    const core = overlapRegion(entry);
    if (!core) continue;
    if (occupied.some((box) => box && intersectionArea(core, box) >= OVERLAP_AREA)) {
      entry.paint = false;
      entry.drawn = null;
      entry.overflow = true;
    } else {
      occupied.push(core);
    }
  }
  return next;
}

/**
 * Box the reader paints, including the tiny pad above the source and the painted width.
 */
export function paintedCoverBox(block: LayoutBlock, fit: FitResult, wrap = 0, pageWidth = 0): Box {
  const drawn = drawnBox(block, fit, wrap, pageWidth);
  if (verticalWriting(block)) return drawn;
  const padTop = block.fontSize * COVER_PAD_TOP_EM;
  return {
    x: drawn.x,
    y: drawn.y - padTop,
    width: coverPaintWidth(fit.width, drawn.width),
    height: drawn.height + padTop,
  };
}

/**
 * Count of painted covers that sit on top of each other, ignoring descender padding.
 *
 * The hang below a line that hides `g`/`p` is supposed to overlap the gap, not the next
 * cover's type. `overlapRegion` leaves that pad out so a 0.22em descender does not fail
 * a page whose cores do not collide. Width follows the painted cover, not the capped box.
 */
export function paintedCoverOverlaps(placed: readonly PlacedBlock[], pageWidth = 0): number {
  void pageWidth;
  const boxes: { box: Box; fontSize: number }[] = [];
  for (const entry of placed) {
    if (!entry.paint || !entry.fit || !entry.drawn) continue;
    const region = overlapRegion(entry);
    if (!region) continue;
    boxes.push({
      box: {
        x: region.x,
        y: region.y,
        // Hinting pad hangs into the gutter; it must not count as two covers colliding.
        width: region.width,
        height: region.height,
      },
      fontSize: entry.block.fontSize,
    });
  }
  let count = 0;
  for (let left = 0; left < boxes.length; left += 1) {
    const first = boxes[left];
    if (!first) continue;
    for (let right = left + 1; right < boxes.length; right += 1) {
      const second = boxes[right];
      if (!second) continue;
      if (intersectionArea(first.box, second.box) < OVERLAP_AREA) continue;
      if (stackedSliverOverlap(first.box, second.box, Math.min(first.fontSize, second.fontSize))) {
        continue;
      }
      count += 1;
    }
  }
  return count;
}

/**
 * Box used to decide whether two covers collide. Descender padding is left out so a cover
 * that only hangs below its source line to hide `g`/`p` does not knock out the row under it.
 */
export function overlapRegion(entry: PlacedBlock): Box | null {
  if (!entry.drawn) return null;
  if (verticalWriting(entry.block)) return entry.drawn;
  const core = Math.max(entry.block.box.height, entry.fit?.height ?? 0);
  return { ...entry.drawn, height: Math.max(0.1, Math.min(entry.drawn.height, core)) };
}

/** How far a painted cover falls short of hiding the source line box, including descenders. */
export function verticalCut(entry: PlacedBlock): number {
  if (!entry.paint || !entry.drawn) return 0;
  const descender = descenderPad(entry.block.fontSize);
  if (verticalWriting(entry.block)) {
    const need = Math.max(entry.block.box.width, entry.fit?.height ?? 0) + descender;
    return Math.max(0, need - entry.drawn.width);
  }
  const need = entry.block.box.height + descender;
  return Math.max(0, need - entry.drawn.height);
}

function whichToHide(left: PlacedBlock, right: PlacedBlock): 'left' | 'right' {
  const leftArea = left.block.box.width * left.block.box.height;
  const rightArea = right.block.box.width * right.block.box.height;
  if (leftArea !== rightArea) return leftArea < rightArea ? 'left' : 'right';
  const leftPainted = overlapRegion(left);
  const rightPainted = overlapRegion(right);
  const leftPaintArea = (leftPainted?.width ?? 0) * (leftPainted?.height ?? 0);
  const rightPaintArea = (rightPainted?.width ?? 0) * (rightPainted?.height ?? 0);
  if (leftPaintArea !== rightPaintArea) {
    return leftPaintArea < rightPaintArea ? 'left' : 'right';
  }
  const leftGrown = (left.fit?.fits === true && left.fit.grown) || false;
  const rightGrown = (right.fit?.fits === true && right.fit.grown) || false;
  if (leftGrown !== rightGrown) return leftGrown ? 'left' : 'right';
  const leftRank = ROLE_PRIORITY[left.block.role] ?? 80;
  const rightRank = ROLE_PRIORITY[right.block.role] ?? 80;
  if (leftRank !== rightRank) return leftRank > rightRank ? 'left' : 'right';
  return 'right';
}
