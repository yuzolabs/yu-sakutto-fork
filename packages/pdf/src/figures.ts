import { boxBottom, boxRight, intersectionArea, unionBox, type Box } from './geometry';
import type { TextLine } from './lines';
import { isCaptionLine } from './layout';

export interface PdfOperatorList {
  fnArray: number[];
  argsArray: unknown[][];
}

/**
 * Where a page's drawings are, so the text inside them can be left alone.
 *
 * A figure in a paper is not one object: it is a raster image, a few hundred vector paths, and
 * text drawn in the page's own coordinates. pdf.js reports all of it as one flat operator
 * list, so the only way to know that a caption-like line sits *inside* a diagram rather than
 * beside it is to reconstruct where the drawing painted.
 *
 * The area a figure occupies is taken from two things: images, whose drawn rectangle is exact,
 * and paths, whose union is an over-estimate (a path can be a rule or an underline). Text is
 * only treated as figure text when it sits inside the image area, which is the case that
 * matters — a diagram's boxes and axis labels — and never for a rule that happens to run under
 * a paragraph.
 */
export interface FigureAreas {
  /** Individual painted frames that bound text, separate from clustered figure obstacles. */
  frames?: Box[];
  /** Rects a raster image was painted into, in page units with the origin top-left. */
  images: Box[];
  /**
   * The raster-only part of images, when the caller can tell the two apart.
   *
   * figureAreas() fills this because images also holds vector path clusters: a page of
   * large vector drawings must never look like a scanned background. Hand-built areas may
   * omit it, in which case every images box is treated as a raster.
   */
  rasters?: Box[];
  /** Thin painted paths that can bound a detected table cell. */
  verticalRules?: Box[];
  /** Solid PDF fills and rules that can be replayed under translated table cells. */
  tableDecorations?: TableDecoration[];
}

export interface TableDecoration {
  box: Box;
  color: string;
  kind: 'fill' | 'rule';
}

/** A 2D affine transform in pdf.js's `[a, b, c, d, e, f]` order. */
type Matrix = readonly [number, number, number, number, number, number];

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

interface DecorationStyle {
  fill: { color: string; light: boolean } | null;
  stroke: string | null;
  lineWidth: number;
  dashed: boolean;
  supported: boolean;
}

const DEFAULT_DECORATION_STYLE: DecorationStyle = {
  fill: { color: 'rgb(0 0 0)', light: false },
  stroke: 'rgb(0 0 0)',
  lineWidth: 1,
  dashed: false,
  supported: true,
};

function solidRGB(value: unknown): DecorationStyle['fill'] {
  if (!Array.isArray(value) && !(value instanceof Uint8ClampedArray)) return null;
  const [r, g, b]: unknown[] = [...value];
  if (
    typeof r !== 'number' ||
    typeof g !== 'number' ||
    typeof b !== 'number' ||
    ![r, g, b].every((channel) => Number.isInteger(channel) && channel >= 0 && channel <= 255)
  ) {
    return null;
  }
  return {
    color: `rgb(${r} ${g} ${b})`,
    light: 0.2126 * r + 0.7152 * g + 0.0722 * b >= 140,
  };
}

function multiply(left: Matrix, right: Matrix): Matrix {
  return [
    left[0] * right[0] + left[2] * right[1],
    left[1] * right[0] + left[3] * right[1],
    left[0] * right[2] + left[2] * right[3],
    left[1] * right[2] + left[3] * right[3],
    left[0] * right[4] + left[2] * right[5] + left[4],
    left[1] * right[4] + left[3] * right[5] + left[5],
  ];
}

function apply(matrix: Matrix, x: number, y: number): { x: number; y: number } {
  return {
    x: matrix[0] * x + matrix[2] * y + matrix[4],
    y: matrix[1] * x + matrix[3] * y + matrix[5],
  };
}

/** The axis-aligned box of a transformed unit square, in PDF space. */
function unitSquare(matrix: Matrix): Box {
  const corners = [
    apply(matrix, 0, 0),
    apply(matrix, 1, 0),
    apply(matrix, 0, 1),
    apply(matrix, 1, 1),
  ];
  const xs = corners.map((corner) => corner.x);
  const ys = corners.map((corner) => corner.y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return { x: left, y: top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
}

/**
 * Reads where the page paints its pictures.
 *
 * A figure in a paper is usually vector art: hundreds of `constructPath` operations, each in
 * page coordinates, with its labels drawn as ordinary text. There is no single object that
 * says "this is the figure", so the areas are inferred from what the page actually draws:
 *
 * - a raster image's drawn rectangle, which is exact;
 * - the union of path rectangles and explicit `rectangle` operators that are large enough to
 *   be part of a drawing rather than a rule, a table border or an underline. A rule is one
 *   path that is thin in one direction; a diagram is many paths that overlap in both.
 *
 * A single large path does not count on purpose: a table's outer border is one rectangle
 * drawn round a block of prose, and treating it as a figure would hide the table's text. A
 * figure is recognised by having *many* large paths in the same neighbourhood.
 *
 * The transform is tracked through `save`/`restore`/`transform` exactly as a renderer would,
 * so the rectangles are the ones finally drawn on the page.
 */
/**
 * A path cluster larger than this share of the page is a background, a rule grid or a
 * full-page frame, not a figure. Treating it as a figure would mark the title and the body
 * as labels with no room to grow.
 */
export const MAX_FIGURE_PAGE_SHARE = 0.35;

export function figureAreas(
  operators: PdfOperatorList | null,
  ops: Record<string, number> | null,
  pageHeight: number,
  pageWidth = 0,
  lines: readonly TextLine[] = [],
  viewportTransform?: number[],
): FigureAreas {
  if (!operators || !ops) return { images: [] };

  const rasters: Box[] = [];
  const paths: Box[] = [];
  const frames: Box[] = [];
  const verticalRules: Box[] = [];
  const forms: Box[] = [];
  const tableDecorations: TableDecoration[] = [];
  const viewport = toMatrix(viewportTransform);
  const stack: { ctm: Matrix; style: DecorationStyle }[] = [];
  let ctm: Matrix = IDENTITY;
  let style = DEFAULT_DECORATION_STYLE;

  const save = ops.save;
  const restore = ops.restore;
  const transform = ops.transform;
  const paintImage = ops.paintImageXObject;
  const paintInline = ops.paintInlineImageXObject;
  const paintJpeg = ops.paintImageMaskXObject;
  const constructPath = ops.constructPath;
  const rectangle = ops.rectangle;
  const formBegin = ops.paintFormXObjectBegin;
  const formEnd = ops.paintFormXObjectEnd;
  const clip = ops.clip;
  const eoClip = ops.eoClip;
  const endPath = ops.endPath;

  const paintCodes = new Set(
    [
      ops.fill,
      ops.eoFill,
      ops.stroke,
      ops.closeStroke,
      ops.fillStroke,
      ops.eoFillStroke,
      ops.closeFillStroke,
      ops.closeEOFillStroke,
    ].filter((code): code is number => typeof code === 'number'),
  );
  const clipCodes = new Set(
    [clip, eoClip, endPath].filter((code): code is number => typeof code === 'number'),
  );

  // A path is only a drawing when it is painted. The same operators also build clipping
  // regions, which usually cover the whole page or the column; treating one as a figure made
  // every prose block on the page look like figure text. Path construction can be split over
  // several operators before one paint, so the pending pieces are committed together only
  // when a paint operator arrives, and discarded when the path is used as a clip.
  let pendingPaths: Box[] = [];
  let pendingFrame: Box | null = null;
  let rounded = false;
  let pendingDecoration: { box: Box; sizeX: number; sizeY: number; rectangle: boolean } | null =
    null;
  let pathCount = 0;
  const discardPaths = () => {
    pendingPaths = [];
    pendingFrame = null;
    pendingDecoration = null;
    pathCount = 0;
  };
  const commitPaths = (operation: number) => {
    // Solid rectangles alone are often table shading or bars. A rounded panel may
    // instead be built from two nested fills (border, then background).
    if (
      pendingFrame &&
      pendingPaths.length === 1 &&
      (rounded || (operation !== ops.fill && operation !== ops.eoFill)) &&
      pendingFrame.width >= MIN_PATH_SIZE &&
      pendingFrame.height >= MIN_PATH_SIZE &&
      (pageWidth <= 0 ||
        pendingFrame.width < pageWidth * 0.98 ||
        pendingFrame.height < pageHeight * 0.98)
    ) {
      frames.push(pendingFrame);
    }
    for (const box of pendingPaths) {
      if (box.width >= MIN_PATH_SIZE && box.height >= MIN_PATH_SIZE) paths.push(box);
      if (box.width <= 1 && box.height >= 4) verticalRules.push(box);
    }
    if (style.supported && pathCount === 1 && pendingDecoration !== null) {
      const { box, sizeX, sizeY, rectangle } = pendingDecoration;
      if (
        rectangle &&
        style.fill !== null &&
        (operation === ops.fill || operation === ops.eoFill) &&
        box.width > 0 &&
        box.height > 0
      ) {
        // TeX can draw a rule as a narrow rectangle with the default black fill.
        const short = Math.min(box.width, box.height);
        const long = Math.max(box.width, box.height);
        if (short <= 3 && long >= Math.max(4, short * 3)) {
          tableDecorations.push({ box, color: style.fill.color, kind: 'rule' });
        } else if (style.fill.light && box.width >= 3) {
          // The reader's black text needs a light background.
          tableDecorations.push({ box, color: style.fill.color, kind: 'fill' });
        }
      }
      if (!rectangle && style.stroke !== null && !style.dashed && operation === ops.stroke) {
        const horizontal = box.height === 0;
        const thickness = style.lineWidth * (horizontal ? sizeY : sizeX);
        if (thickness > 0 && thickness <= 3 && Math.max(box.width, box.height) >= 4) {
          const rule = horizontal
            ? { ...box, y: box.y - thickness / 2, height: thickness }
            : { ...box, x: box.x - thickness / 2, width: thickness };
          tableDecorations.push({ box: rule, color: style.stroke, kind: 'rule' });
        }
      }
    }
    discardPaths();
  };

  const codes = new Set(
    [
      save,
      restore,
      transform,
      paintImage,
      paintInline,
      paintJpeg,
      constructPath,
      rectangle,
      formBegin,
      formEnd,
      ...paintCodes,
      ...clipCodes,
    ].filter((code): code is number => typeof code === 'number'),
  );

  for (let index = 0; index < operators.fnArray.length; index += 1) {
    const fn = operators.fnArray[index];
    if (fn === undefined) continue;
    const args = operators.argsArray[index];
    if (viewport !== null) {
      if (fn === ops.setFillRGBColor) style = { ...style, fill: solidRGB(args) };
      if (fn === ops.setStrokeRGBColor) style = { ...style, stroke: solidRGB(args)?.color ?? null };
      if (fn === ops.setLineWidth && typeof args?.[0] === 'number') {
        style = { ...style, lineWidth: args[0] };
      }
      if (fn === ops.setDash)
        style = { ...style, dashed: Boolean((args?.[0] as number[] | undefined)?.length) };
      // PDF.js normally emits RGB for solid colors. Other color operators must not reuse it.
      if (
        fn === ops.setFillGray ||
        fn === ops.setFillCMYKColor ||
        fn === ops.setFillColor ||
        fn === ops.setFillColorN ||
        fn === ops.setFillColorSpace ||
        fn === ops.setFillTransparent
      ) {
        style = { ...style, fill: null };
      }
      if (
        fn === ops.setStrokeGray ||
        fn === ops.setStrokeCMYKColor ||
        fn === ops.setStrokeColor ||
        fn === ops.setStrokeColorN ||
        fn === ops.setStrokeColorSpace ||
        fn === ops.setStrokeTransparent
      ) {
        style = { ...style, stroke: null };
      }
      if (fn === ops.setGState || fn === ops.beginGroup) {
        style = { ...style, supported: false };
      }
      if (fn === clip || fn === eoClip) {
        const box = pendingDecoration?.box;
        // A single rectangle that covers the viewport cannot hide any decoration on the page.
        const coversPage =
          pendingDecoration?.rectangle === true &&
          box !== undefined &&
          pathCount === 1 &&
          pageWidth > 0 &&
          box.x <= 0.01 &&
          box.y <= 0.01 &&
          boxRight(box) >= pageWidth - 0.01 &&
          box.y + box.height >= pageHeight - 0.01;
        if (!coversPage) style = { ...style, supported: false };
      }
    }
    if (paintCodes.has(fn)) {
      commitPaths(fn);
      continue;
    }
    if (clipCodes.has(fn)) {
      discardPaths();
      continue;
    }
    if (!codes.has(fn)) continue;

    if (fn === save) {
      stack.push({ ctm, style });
      continue;
    }
    if (fn === restore) {
      const previous = stack.pop();
      ctm = previous?.ctm ?? IDENTITY;
      style = previous?.style ?? DEFAULT_DECORATION_STYLE;
      continue;
    }
    if (fn === transform) {
      const next = toMatrix(operators.argsArray[index]);
      if (next) ctm = multiply(ctm, next);
      continue;
    }
    if (fn === formBegin) {
      // A form XObject starts its own graphics state. Its matrix is part of that state, and
      // its bbox is the one place the page states where the drawing is, rather than leaving
      // it to be inferred from a cluster of paths.
      stack.push({ ctm, style });
      style = { ...style, supported: false };
      const matrix = toMatrix(operators.argsArray[index]?.[0]);
      if (matrix) ctm = multiply(ctm, matrix);
      const bbox = formBounds(operators.argsArray[index]?.[1], ctm);
      if (bbox && bbox.width >= MIN_PATH_SIZE && bbox.height >= MIN_PATH_SIZE) {
        forms.push(flip(bbox, pageHeight));
      }
      continue;
    }
    if (fn === formEnd) {
      const previous = stack.pop();
      ctm = previous?.ctm ?? IDENTITY;
      style = previous?.style ?? DEFAULT_DECORATION_STYLE;
      continue;
    }
    if (viewport !== null && style.supported && (fn === constructPath || fn === rectangle)) {
      pathCount += 1;
      const matrix = multiply(viewport, ctm);
      // The bounds of a skewed or slanted stroke would be the wrong shape to replay.
      if (pathCount === 1 && Math.abs(matrix[1]) < 1e-7 && Math.abs(matrix[2]) < 1e-7) {
        const commands = args?.[0];
        const isRect =
          fn === rectangle ||
          (Array.isArray(commands) && commands.length === 1 && commands[0] === rectangle);
        const isLine =
          fn === constructPath &&
          Array.isArray(commands) &&
          commands.length === 2 &&
          commands[0] === ops.moveTo &&
          commands[1] === ops.lineTo;
        const bounds = fn === rectangle ? rectangleBounds(args, matrix) : pathBounds(args, matrix);
        if (bounds && (isRect || (isLine && (bounds.width === 0 || bounds.height === 0)))) {
          pendingDecoration = {
            box: bounds,
            sizeX: Math.abs(matrix[0]),
            sizeY: Math.abs(matrix[3]),
            rectangle: isRect,
          };
        }
      }
    }
    if (fn === rectangle || fn === constructPath) {
      const bounds = fn === rectangle ? rectangleBounds : pathBounds;
      const rect = bounds(args, ctm);
      if (rect) {
        pendingPaths.push(flip(rect, pageHeight));
        // A bounding box alone cannot distinguish a frame from a graph or a connector.
        const commands = args?.[0];
        const matrix = viewport ? multiply(viewport, ctm) : ctm;
        if (
          pendingPaths.length === 1 &&
          Math.abs(matrix[1]) < 1e-7 &&
          Math.abs(matrix[2]) < 1e-7 &&
          (fn === rectangle || isFramePath(commands, ops))
        ) {
          rounded = fn === constructPath && Array.isArray(commands) && commands.length > 1;
          pendingFrame = viewport ? bounds(args, matrix) : flip(rect, pageHeight);
        }
      }
      continue;
    }

    // An image is drawn as the unit square under the CTM in force at that point.
    const rect = unitSquare(ctm);
    if (rect.width < 4 || rect.height < 4) continue;
    rasters.push(flip(rect, pageHeight));
  }

  // Decide whether a cluster is a figure from the drawing it actually paints. Shrinking a
  // caption off the box first made a column-spanning cluster look small enough to accept; the
  // right column's body text then sat inside the shrunken area and was classified as labels.
  const raw = [...figureClusters(paths), ...shrinkFormsToPaths(forms, paths)];
  const clusters = raw
    .filter((box) => isPlausibleFigure(box, pageWidth, pageHeight) && !coversMostText(box, lines))
    .map((box) => withoutCaptionLines(box, lines));
  const rasterPictures = rasters.map((box) => withoutCaptionLines(box, lines));
  // Keep a drawing even when a page-sized raster covers it: when that raster is later
  // discarded as the scan background, the drawing must still protect its native labels.
  return {
    images: [...rasterPictures, ...mergeContained(clusters)],
    ...(frames.length ? { frames } : {}),
    rasters: rasterPictures,
    ...(tableDecorations.length > 0 ? { tableDecorations } : {}),
    ...(verticalRules.length > 0 ? { verticalRules } : {}),
  };
}

/**
 * Uses the painted paths inside a form as its area when there are any.
 *
 * A Form XObject's bbox is the coordinate space its content was written in, not a promise
 * that the drawing fills it. A figure form often reserves room for a caption or a margin,
 * and taking the full bbox painted that empty band as figure text. The paths are the drawing
 * that was actually painted; the bbox remains the fallback for a form whose art is an image
 * or whose paths this extractor did not see.
 */
function shrinkFormsToPaths(forms: readonly Box[], paths: readonly Box[]): Box[] {
  return forms.map((form) => {
    const painted = paths.filter((path) => {
      const centreX = path.x + path.width / 2;
      const centreY = path.y + path.height / 2;
      return (
        centreX >= form.x &&
        centreX <= boxRight(form) &&
        centreY >= form.y &&
        centreY <= boxBottom(form)
      );
    });
    return unionBox(painted) ?? form;
  });
}

/**
 * Pulls a caption line out of a figure's area.
 *
 * A path cluster can include the rule under a caption, and a form bbox can reserve the
 * caption's row. The caption is prose the reader translates; leaving it inside the figure
 * area paints its translation onto the drawing's area and reports it as a figure-interior
 * paint. The drawing is shrunk to the side of the caption that actually holds its paths.
 */
function withoutCaptionLines(box: Box, lines: readonly TextLine[]): Box {
  let result = box;
  for (const line of lines) {
    if (!isCaptionLine(line.text)) continue;
    const centreX = line.box.x + line.box.width / 2;
    const centreY = line.box.y + line.box.height / 2;
    if (centreX < result.x || centreX > boxRight(result)) continue;
    if (centreY < result.y || centreY > boxBottom(result)) continue;
    if (centreY >= result.y + result.height / 2) {
      const height = line.box.y - result.y;
      result = { ...result, height: Math.max(1, height) };
    } else {
      const bottom = boxBottom(result);
      const y = boxBottom(line.box);
      result = { ...result, y, height: Math.max(1, bottom - y) };
    }
  }
  return result;
}

/** True when a cluster is small enough to be a drawing rather than the page itself. */
export function isPlausibleFigure(box: Box, pageWidth: number, pageHeight: number): boolean {
  if (pageWidth > 0 && box.width > pageWidth * 1.05) return false;
  if (pageHeight > 0 && box.height > pageHeight * 1.05) return false;
  const pageArea = pageWidth * pageHeight;
  if (pageArea > 0 && box.width * box.height > pageArea * MAX_FIGURE_PAGE_SHARE) return false;
  return true;
}

/**
 * True when a box contains most of the page's text. A cluster that large is a frame around
 * the article, not a figure, and the body inside it must stay prose.
 */
export function coversMostText(box: Box, lines: readonly TextLine[]): boolean {
  const readable = lines.filter((line) => line.text.trim().length > 0);
  if (readable.length < 4) return false;
  let inside = 0;
  for (const line of readable) {
    const centreX = line.box.x + line.box.width / 2;
    const centreY = line.box.y + line.box.height / 2;
    if (
      centreX >= box.x &&
      centreX <= box.x + box.width &&
      centreY >= box.y &&
      centreY <= box.y + box.height
    ) {
      inside += 1;
    }
  }
  return inside > readable.length * 0.5;
}

/** A path smaller than this in either direction is a rule, a tick or a glyph outline. */
const MIN_PATH_SIZE = 12;
/** A figure needs at least this many large paths in one neighbourhood. */
const MIN_CLUSTER_PATHS = 6;
/** Two paths are in the same neighbourhood when their boxes come this close, in points. */
const CLUSTER_GAP = 24;

/**
 * Groups large path rectangles into figures, and returns one box per group.
 *
 * A diagram's shapes overlap, so the groups fall out of a simple overlap test widened by
 * `CLUSTER_GAP`. A table's border cells also overlap, but a table has its text inside the
 * same rows, and the reader separately recognises a table and reads it cell by cell; a box
 * that ended up covering the table would leave its numbers untranslated, which is a smaller
 * error than painting over the drawing.
 */
function figureClusters(paths: readonly Box[]): Box[] {
  if (paths.length < MIN_CLUSTER_PATHS) return [];

  const remaining = [...paths];
  const groups: Box[] = [];
  while (remaining.length >= MIN_CLUSTER_PATHS) {
    const seed = remaining.shift();
    if (!seed) break;
    let group = seed;
    let grew = true;
    while (grew) {
      grew = false;
      for (let index = remaining.length - 1; index >= 0; index -= 1) {
        const candidate = remaining[index];
        if (!candidate) continue;
        if (!nearby(group, candidate, CLUSTER_GAP)) continue;
        group = union(group, candidate);
        remaining.splice(index, 1);
        grew = true;
      }
    }
    if (group.width >= 40 && group.height >= 40) groups.push(group);
  }
  return groups;
}

function nearby(left: Box, right: Box, gap: number): boolean {
  return (
    left.x - gap <= boxRight(right) &&
    boxRight(left) + gap >= right.x &&
    left.y - gap <= boxBottom(right) &&
    boxBottom(left) + gap >= right.y
  );
}

function union(left: Box, right: Box): Box {
  const x = Math.min(left.x, right.x);
  const y = Math.min(left.y, right.y);
  return {
    x,
    y,
    width: Math.max(boxRight(left), boxRight(right)) - x,
    height: Math.max(boxBottom(left), boxBottom(right)) - y,
  };
}

/** A path's bounds from two opposite corners, after the transform in force. */
function boundsOfCorners(x1: number, y1: number, x2: number, y2: number, ctm: Matrix): Box {
  const first = apply(ctm, x1, y1);
  const second = apply(ctm, x2, y2);
  const left = Math.min(first.x, second.x);
  const top = Math.min(first.y, second.y);
  return {
    x: left,
    y: top,
    width: Math.abs(second.x - first.x),
    height: Math.abs(second.y - first.y),
  };
}

function isFramePath(commands: unknown, ops: Record<string, number>): boolean {
  if (!Array.isArray(commands)) return false;
  if (commands.length === 1) return commands[0] === ops.rectangle;
  // Rounded rectangles alternate four straight sides with four cubic corners.
  // Some PDF writers leave a final move after closing the outline.
  if (commands.length !== 10 && commands.length !== 11) return false;
  if (
    commands[0] !== ops.moveTo ||
    commands[9] !== ops.closePath ||
    (commands.length === 11 && commands[10] !== ops.moveTo)
  )
    return false;
  for (let i = 1; i < 9; i += 2) {
    if (commands[i] !== ops.lineTo || commands[i + 1] !== ops.curveTo) return false;
  }
  return true;
}

/**
 * The box a path's coordinates cover, after the transform in force.
 *
 * pdf.js passes the path's own min/max as the third argument. Prefer it when present: it is
 * the bounds of the painted path, whereas the coordinate list can contain control points and
 * points from a clip that extend past the visible drawing.
 */
function pathBounds(value: unknown, ctm: Matrix): Box | null {
  if (!Array.isArray(value)) return null;
  const minMax = value[2];
  if (Array.isArray(minMax) && minMax.length >= 4) {
    const [x1, y1, x2, y2] = minMax.slice(0, 4).map(Number);
    if ([x1, y1, x2, y2].every((entry) => Number.isFinite(entry))) {
      return boundsOfCorners(x1 as number, y1 as number, x2 as number, y2 as number, ctm);
    }
  }

  const coords = value[1];
  if (!Array.isArray(coords) || coords.length < 4) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let index = 0; index + 1 < coords.length; index += 2) {
    const x = Number(coords[index]);
    const y = Number(coords[index + 1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const point = apply(ctm, x, y);
    minX = Math.min(minX, point.x);
    maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y);
    maxY = Math.max(maxY, point.y);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** An explicit rectangle operator, whose arguments are `x, y, width, height`. */
function rectangleBounds(value: unknown, ctm: Matrix): Box | null {
  if (!Array.isArray(value) || value.length < 4) return null;
  const [x, y, width, height] = value.slice(0, 4).map(Number);
  if (![x, y, width, height].every((entry) => Number.isFinite(entry) && entry !== undefined)) {
    return null;
  }
  return boundsOfCorners(
    x as number,
    y as number,
    (x as number) + (width as number),
    (y as number) + (height as number),
    ctm,
  );
}

/** A form XObject's bbox, whose arguments are `x0, y0, x1, y1` after its matrix. */
function formBounds(value: unknown, ctm: Matrix): Box | null {
  if (!Array.isArray(value) || value.length < 4) return null;
  const [x0, y0, x1, y1] = value.slice(0, 4).map(Number);
  if (![x0, y0, x1, y1].every((entry) => Number.isFinite(entry) && entry !== undefined)) {
    return null;
  }
  return boundsOfCorners(x0 as number, y0 as number, x1 as number, y1 as number, ctm);
}

function toMatrix(value: unknown): Matrix | null {
  if (!Array.isArray(value) || value.length < 6) return null;
  const numbers = value.slice(0, 6).map(Number);
  if (numbers.some((entry) => !Number.isFinite(entry))) return null;
  return numbers as unknown as Matrix;
}

/** pdf.js draws in bottom-left space; the reader works top-left. */
function flip(box: Box, pageHeight: number): Box {
  return { x: box.x, y: pageHeight - boxBottom(box), width: box.width, height: box.height };
}

/**
 * Drops rectangles already inside another one, so a figure that paints a background and then
 * its contents reports one area rather than twenty.
 */
function mergeContained(boxes: readonly Box[]): Box[] {
  const sorted = [...boxes].sort(
    (left, right) => right.width * right.height - left.width * left.height,
  );
  const kept: Box[] = [];
  for (const box of sorted) {
    if (kept.some((outer) => contains(outer, box))) continue;
    kept.push(box);
  }
  return kept;
}

function contains(outer: Box, inner: Box): boolean {
  const margin = 1;
  return (
    inner.x >= outer.x - margin &&
    inner.y >= outer.y - margin &&
    boxRight(inner) <= boxRight(outer) + margin &&
    boxBottom(inner) <= boxBottom(outer) + margin
  );
}

/**
 * True when a line sits inside a figure's picture area.
 *
 * A small margin keeps a label that brushes the image's edge, which is where an axis tick
 * usually is; the line must also be mostly inside, so a caption that starts under a figure
 * and runs past its width is still read as a caption.
 */
export function insideFigure(line: TextLine, areas: FigureAreas): boolean {
  if (areas.images.length === 0) return false;
  const centre = {
    x: line.box.x + line.box.width / 2,
    y: line.box.y + line.box.height / 2,
  };
  return areas.images.some(
    (area) =>
      centre.x >= area.x &&
      centre.x <= boxRight(area) &&
      centre.y >= area.y &&
      centre.y <= boxBottom(area),
  );
}

/** The union of the figure areas, for a caller that wants to report them. */
export function figureBounds(areas: FigureAreas): Box | null {
  return unionBox(areas.images);
}

/** Rasters only: vector clusters share `images` but are not scanned pixels. */
function rastersOf(figures: FigureAreas): readonly Box[] {
  return figures.rasters ?? figures.images;
}

/** A raster box limited to the page, since a scan can extend past its crop box. */
function onPage(box: Box, pageWidth: number, pageHeight: number): Box | null {
  const x = Math.max(0, box.x);
  const y = Math.max(0, box.y);
  const width = Math.min(pageWidth, boxRight(box)) - x;
  const height = Math.min(pageHeight, boxBottom(box)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/**
 * Area of the union of boxes, counting overlapping pixels only once.
 *
 * A vertical sweep keeps the work proportional to the number of edges; summing box areas
 * instead would report a page tiled with overlapping scans as more than 100% covered and,
 * worse, would let a few large figures together look like a scan.
 */
function coveredArea(boxes: readonly Box[]): number {
  if (boxes.length === 0) return 0;
  const edges = [...new Set(boxes.flatMap((box) => [box.x, boxRight(box)]))].sort(
    (left, right) => left - right,
  );
  let area = 0;
  for (let index = 0; index + 1 < edges.length; index += 1) {
    const left = edges[index];
    const right = edges[index + 1];
    if (left === undefined || right === undefined || right <= left) continue;
    const spans = boxes
      .filter((box) => box.x <= left && boxRight(box) >= right)
      .map((box) => ({ top: box.y, bottom: boxBottom(box) }))
      .sort((first, second) => first.top - second.top);
    let covered = 0;
    let top = -Infinity;
    let bottom = -Infinity;
    for (const span of spans) {
      if (span.top > bottom) {
        // A gap closes the current interval: bank its length before starting the next one.
        if (bottom > top) covered += bottom - top;
        top = span.top;
        bottom = span.bottom;
      } else {
        bottom = Math.max(bottom, span.bottom);
      }
    }
    if (bottom > top) covered += bottom - top;
    area += (right - left) * covered;
  }
  return area;
}

/**
 * Share of a page covered by the union of its raster boxes.
 *
 * Scans are routinely split into tiles whose individual boxes stay below any single-image
 * threshold, so the union of *all* rasters is measured — the same coverage the OCR gate uses
 * before it decides a page needs a scan pass. Vector clusters are not rasters and cannot push
 * a page of ordinary figures over the gate.
 */
export function rasterCoverage(
  figures: FigureAreas,
  pageWidth: number,
  pageHeight: number,
): number {
  if (pageWidth <= 0 || pageHeight <= 0) return 0;
  const rasters = rastersOf(figures)
    .map((box) => onPage(box, pageWidth, pageHeight))
    .filter((box): box is Box => box !== null);
  return coveredArea(rasters) / Math.max(1, pageWidth * pageHeight);
}

/** Raster coverage at or above which the images are the scan of the page, not drawings on it. */
export const PAGE_BACKGROUND_COVERAGE = 0.8;

/** Tiles can have a hairline gap where two scan strips meet. */
const SCAN_TILE_GAP = 2;
/** A raster reaching this share of both page dimensions is a page-sized scan on its own. */
const SCAN_PAGE_SHARE = 0.9;

interface PageRaster {
  /** The box from FigureAreas, returned unchanged when it is background. */
  original: Box;
  /** The same box clipped to the page, used for all area measurements. */
  box: Box;
  area: number;
}

function pageRasters(figures: FigureAreas, pageWidth: number, pageHeight: number): PageRaster[] {
  const tiles: PageRaster[] = [];
  for (const original of rastersOf(figures)) {
    const box = onPage(original, pageWidth, pageHeight);
    if (box) tiles.push({ original, box, area: box.width * box.height });
  }
  return tiles;
}

/**
 * True when a raster is laid out like part of a scan, rather than a drawing on the page.
 *
 * Scans are cut into strips or blocks that reach the page edges, or cover nearly the whole
 * page when inset. A partial figure sits inside the page with a margin; it protects its own
 * native labels even when a scan covers the rest of the page.
 *
 * Edge contact alone is not enough for a single raster: a full-bleed figure can span the
 * page's width and cover more than the background threshold while merely touching the top
 * edge. It is only a scan when a near-page-size box or a second edge-touching tile backs up
 * that reading. A raster painted wholly inside another is a drawing on it, not a second tile.
 */
function isScanTile(
  tile: PageRaster,
  cluster: readonly PageRaster[],
  pageWidth: number,
  pageHeight: number,
): boolean {
  const { box } = tile;
  if (box.width >= pageWidth * SCAN_PAGE_SHARE && box.height >= pageHeight * SCAN_PAGE_SHARE) {
    return true;
  }
  // A smaller raster wholly inside this one is a figure drawn on it. It must not corroborate
  // a lone full-bleed figure's edge contact as a multi-tile scan background.
  const hasAdjacentTiles = cluster.some((other) => other !== tile && !contains(box, other.box));
  if (!hasAdjacentTiles) return false;
  return (
    Math.abs(box.x) <= SCAN_TILE_GAP ||
    Math.abs(box.y) <= SCAN_TILE_GAP ||
    Math.abs(boxRight(box) - pageWidth) <= SCAN_TILE_GAP ||
    Math.abs(boxBottom(box) - pageHeight) <= SCAN_TILE_GAP
  );
}

/** Groups rasters into connected clusters, so a scan in one corner is judged on its own. */
function connectedRasters(tiles: readonly PageRaster[]): PageRaster[][] {
  const remaining = [...tiles];
  const clusters: PageRaster[][] = [];
  while (remaining.length > 0) {
    const cluster = [remaining.shift()!];
    let grew = true;
    while (grew) {
      grew = false;
      for (let index = remaining.length - 1; index >= 0; index -= 1) {
        const candidate = remaining[index];
        if (candidate && cluster.some((tile) => nearby(tile.box, candidate.box, SCAN_TILE_GAP))) {
          cluster.push(candidate);
          remaining.splice(index, 1);
          grew = true;
        }
      }
    }
    clusters.push(cluster);
  }
  return clusters;
}

/**
 * The rasters that make up a page-sized scan, never the figures drawn on top of it.
 *
 * Only page-edge or near-page-size boxes are scan tiles, and a plausible figure mostly hidden
 * by another raster is a drawing on the scan rather than another tile. Once the tile union
 * covers the page, every tile of that coherent cluster is removed — including tiles hidden by
 * overlap, so no strip is left behind.
 */
function pageBackgroundRasters(figures: FigureAreas, pageWidth: number, pageHeight: number): Box[] {
  if (pageWidth <= 0 || pageHeight <= 0) return [];
  const pageArea = Math.max(1, pageWidth * pageHeight);
  const background: Box[] = [];
  for (const cluster of connectedRasters(pageRasters(figures, pageWidth, pageHeight))) {
    const tiles = cluster.filter((tile) => {
      // A drawing painted over the scan can even touch a page edge; it is still a figure, and
      // its native label must keep being skipped. Scan tiles overlap their neighbours by less.
      if (
        tile.area <= pageArea * MAX_FIGURE_PAGE_SHARE &&
        cluster.some(
          (other) => other !== tile && intersectionArea(tile.box, other.box) >= tile.area * 0.75,
        )
      ) {
        return false;
      }
      return isScanTile(tile, cluster, pageWidth, pageHeight);
    });
    if (tiles.length === 0) continue;
    const coverage = coveredArea(tiles.map((tile) => tile.box)) / pageArea;
    if (coverage >= PAGE_BACKGROUND_COVERAGE) {
      background.push(...tiles.map((tile) => tile.original));
    }
  }
  return background;
}

function boxKey(box: Box): string {
  return `${box.x},${box.y},${box.width},${box.height}`;
}

/**
 * Figures a native layout may use without hiding real text.
 *
 * A page-sized scan (including a tiled or inset one) is the page's background: treating its
 * boxes as figures would mark a native header or caption drawn on the scan as figure-label
 * and skip it. Normal figures stay, so their own labels are still left alone.
 */
export function withoutPageBackground(
  figures: FigureAreas,
  pageWidth: number,
  pageHeight: number,
): FigureAreas {
  const background = new Set(pageBackgroundRasters(figures, pageWidth, pageHeight).map(boxKey));
  if (background.size === 0) return figures;
  const keep = (boxes: readonly Box[]): Box[] =>
    boxes.filter((box) => !background.has(boxKey(box)));
  const result: FigureAreas = { ...figures, images: keep(figures.images) };
  if (figures.rasters) result.rasters = keep(figures.rasters);
  return result;
}
