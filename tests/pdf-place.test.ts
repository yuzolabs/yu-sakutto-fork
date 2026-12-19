import { describe, expect, it } from 'vitest';
import { groupLines, lineFrom } from '@/pdf/lines';
import { layoutPage, type LayoutBlock, type PageLayout } from '@/pdf/layout';
import { BODY_MIN_FONT_SIZE, BODY_MIN_SCALE, MIN_FONT_SIZE, MIN_SCALE } from '@/pdf/fit';
import { pageMetrics, metricsPass } from '@/pdf/metrics';
import { HINTING_WRAP } from '@/pdf/fit';
import {
  COVER_DESCENDER_EM,
  DEFAULT_PAINT_SCALE,
  HINTING_GROWTH,
  blockSpansGutter,
  clippedPaintWidth,
  coverPaintLayout,
  coverPaintOriginX,
  coverPaintWidth,
  drawnBox,
  fitTranslation,
  hintingPadPt,
  overlapRegion,
  paintIntegrityMetrics,
  paintedCoverOverlaps,
  gutterSliverOverlap,
  placePage,
  resolveOverlaps,
  sourceEdgePatches,
  verticalCut,
  wrapWidth,
  type PlacedBlock,
} from '@/pdf/place';
import type { TextLine } from '@/pdf/lines';
import { coverInkOverflowPx } from '@/pdf/render';
import { stubExpand } from '@/pdf/stub';
import { measure, piece } from './support/pdf-pieces';

function place(
  lines: ReturnType<typeof groupLines>,
  figures?: Parameters<typeof layoutPage>[1],
  pageHeight = 800,
) {
  const layout = layoutPage(lines, figures, { height: pageHeight });
  const placed = placePage({
    layout,
    translationOf: (block) => stubExpand(block.text),
    target: 'ja',
    measure: (_block, text, size) => measure(text, size),
    pageHeight,
  });
  return {
    layout,
    placed,
    metrics: pageMetrics(layout, placed, { x: 0, y: 0, width: 600, height: pageHeight }),
  };
}

describe('placePage', () => {
  it('wraps a numbered step inside its own frame and keeps the arrow to the next step clear', () => {
    const node = { x: 94, y: 84, width: 78, height: 45 };
    const row = { x: 90, y: 72, width: 435, height: 70 };
    const layout = layoutPage(
      groupLines([piece('1. Field table', 99, 111, 67, { em: 12, bold: true })]),
      { images: [], frames: [node, row] },
      { width: 600, height: 800 },
    );
    const [entry] = placePage({
      layout,
      translationOf: () => '1. フィールドテーブル',
      target: 'ja',
      measure: (_b, t, s) => measure(t, s),
      pageHeight: 800,
    });
    expect(entry?.block.frame).toEqual(node);
    expect(entry?.paint).toBe(true);
    if (!entry?.drawn || !entry.fit) throw new Error('missing step');
    expect(entry.fit.lines).toHaveLength(2);
    const paint = coverPaintLayout(entry.block, entry.fit.width, entry.drawn, 0.4, 600);
    expect(paint.x + paint.width).toBeLessThan(node.x + node.width);
    expect(entry.drawn.y + entry.drawn.height).toBeLessThan(node.y + node.height);
  });

  it('keeps the original when wrapping the translation would cross the bottom border', () => {
    const frame = { x: 94, y: 100, width: 78, height: 16 };
    const layout = layoutPage(
      groupLines([piece('1. Field table', 99, 111, 67, { em: 12, bold: true })]),
      { images: [], frames: [frame] },
      { width: 600, height: 800 },
    );
    const [entry] = placePage({
      layout,
      translationOf: () => '1. フィールドテーブル',
      target: 'ja',
      measure: (_b, t, s) => measure(t, s),
      pageHeight: 800,
    });
    expect(entry?.block.frame).toEqual(frame);
    expect(entry?.overflow).toBe(true);
    expect(entry?.paint).toBe(false);
  });

  it('requires room inside the frame to cover source descenders instead of clamping the background', () => {
    // Baseline 113.8 at 14pt needs 14 * 0.22 = 3.08pt below the baseline (to 116.88pt) so
    // descenders like "g" and "y" do not peek out under a clamped cover above a 117pt border.
    const lines = groupLines([piece('Testing strategy', 99, 113.8, 96, { em: 14 })]);
    const tightFrame = { x: 90, y: 92, width: 120, height: 25 };
    const tightLayout = layoutPage(
      lines,
      { images: [], frames: [tightFrame] },
      { width: 600, height: 800 },
    );
    const [tight] = placePage({
      layout: tightLayout,
      translationOf: () => '検証方針',
      target: 'ja',
      measure: (_b, t, s) => measure(t, s),
      pageHeight: 800,
    });
    expect(tight?.block.frame).toEqual(tightFrame);
    expect(tight?.fit?.fits).toBe(false);
    expect(tight?.paint).toBe(false);
    expect(tight?.overflow).toBe(true);
    expect(tight?.drawn).toBeNull();

    // Once the bottom border leaves room for `block.box.height + descenderPad(14)` plus the
    // 1pt border clearance (bottom >= 117.88pt), the full cover paints without clipping.
    const roomyFrame = { x: 90, y: 92, width: 120, height: 26 };
    const roomyLayout = layoutPage(
      lines,
      { images: [], frames: [roomyFrame] },
      { width: 600, height: 800 },
    );
    const [roomy] = placePage({
      layout: roomyLayout,
      translationOf: () => '検証方針',
      target: 'ja',
      measure: (_b, t, s) => measure(t, s),
      pageHeight: 800,
    });
    expect(roomy?.block.frame).toEqual(roomyFrame);
    expect(roomy?.paint).toBe(true);
    expect(roomy?.overflow).toBe(false);
    expect(verticalCut(roomy!)).toBe(0);
    expect(roomy!.drawn!.y + roomy!.drawn!.height).toBeCloseTo(113.8 + 14 * COVER_DESCENDER_EM, 5);
    expect(roomy!.drawn!.y + roomy!.drawn!.height).toBeLessThanOrEqual(
      roomyFrame.y + roomyFrame.height - 1,
    );

    // Multi-line framed prose whose final 10pt line sits at y=108..118 inside a y=88..120 frame:
    // a 2-line translation fits above y=119, but covering the final line's descenders needs 120.2pt.
    const multiLines = groupLines([
      piece('Overview of the pipeline', 99, 104, 130, { em: 10 }),
      piece('and greedy scheduling', 99, 118, 122, { em: 10 }),
    ]);
    const multiTight = layoutPage(
      multiLines,
      { images: [], frames: [{ x: 90, y: 88, width: 160, height: 32 }] },
      { width: 600, height: 800 },
    );
    const [multiEntry] = placePage({
      layout: multiTight,
      translationOf: () => 'パイプラインと貪欲法の構成',
      target: 'ja',
      measure: (_b, t, s) => measure(t, s),
      pageHeight: 800,
    });
    expect(multiEntry?.paint).toBe(false);
    expect(multiEntry?.overflow).toBe(true);
  });

  it('bounds a paragraph by its enclosing panel but ignores a partially intersecting frame', () => {
    const lines = groupLines([
      piece(
        'This long paragraph describes the simulation of diverse objects in an environment.',
        95,
        370,
        424,
      ),
    ]);
    const panel = { x: 70, y: 322, width: 472, height: 250 };
    const partial = { ...panel, width: 300 };
    const layout = layoutPage(
      lines,
      { images: [], frames: [partial, panel] },
      { width: 612, height: 792 },
    );
    const block = layout.blocks[0]!;
    expect(block.frame).toEqual(panel);
    expect(wrapWidth(block, [], 612)).toBeLessThan(542 - 95);
    const outside = layoutPage(
      lines,
      { images: [], frames: [partial] },
      { width: 612, height: 792 },
    ).blocks[0]!;
    expect(outside.frame).toBeUndefined();
    expect(wrapWidth(outside, [], 612)).toBeGreaterThan(542 - 95);
  });

  it('covers a narrow strip of source ink beyond the left column cap', () => {
    const pageWidth = 612;
    const line = lineFrom([piece('The source runs just beyond the cap.', 79.2, 210, 224.04)]);
    const block: LayoutBlock = {
      box: line.box,
      room: line.box,
      lines: [line],
      text: line.text,
      role: 'prose',
      fontSize: 10,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: line.box.width,
      writing: 0,
    };
    const fit = {
      fits: true as const,
      width: 224.04,
      fontSize: 10,
      lineHeight: 12,
      lines: ['翻訳された段落です。'],
      height: 12,
      grown: false,
    };
    const layout = {
      ...layoutPage([], undefined, { width: pageWidth }),
      blocks: [block],
    };
    const drawn = drawnBox(block, fit, fit.width, pageWidth);
    const paint = coverPaintLayout(block, fit.width, drawn, DEFAULT_PAINT_SCALE, pageWidth);
    expect(paint.x + paint.width).toBeCloseTo(301.88);
    const [patch] = sourceEdgePatches(block, paint, drawn, layout);
    expect(patch?.x).toBeCloseTo(301.38);
    expect(patch?.width).toBeCloseTo(2.36);

    const nextBox = { ...line.box, x: 303.8, width: 60 };
    const next = { ...block, box: nextBox, column: 1 as const };
    const withNeighbour = { ...layout, blocks: [block, next] };
    const [limited] = sourceEdgePatches(block, paint, drawn, withNeighbour);
    expect(limited?.width).toBeCloseTo(1.92);

    const below = { ...line.box, y: line.box.y + line.box.height + 1 };
    const [trimmed] = sourceEdgePatches(block, paint, drawn, {
      ...layout,
      obstacles: [below],
    });
    expect(trimmed?.width).toBeCloseTo(2.36);
    expect(trimmed && trimmed.y + trimmed.height).toBeCloseTo(below.y - 0.5);

    const figure = { ...nextBox, x: 301.9 };
    expect(sourceEdgePatches(block, paint, drawn, { ...layout, obstacles: [figure] })).toEqual([]);
  });

  it('fits a two-column page without overlapping boxes', () => {
    const lines = groupLines([
      piece('left top line that fills the column of the page with prose', 40, 100, 240),
      piece('left bottom line that fills the column too and continues', 40, 112, 240),
      piece('A following paragraph in the same left column of the page.', 40, 140, 240),
      piece('right top line that fills the other column of the page', 320, 100, 240),
      piece('right bottom line that fills it as well with more words', 320, 112, 240),
      piece('A following paragraph in the same right-hand column too.', 320, 140, 240),
    ]);
    const { metrics, placed } = place(lines);
    expect(metrics.overlapPairs).toBe(0);
    expect(paintedCoverOverlaps(placed)).toBe(0);
    expect(metrics.prosePainted).toBeGreaterThanOrEqual(0.85);
    expect(metricsPass(metrics)).toBe(true);
  });

  it('does not paint a translation that cannot fit, so the source stays', () => {
    const lines = groupLines([
      piece('A heading', 40, 80, 80, { em: 14, bold: true }),
      piece('tiny', 40, 100, 20, { em: 10 }),
    ]);
    const layout = layoutPage(lines);
    const heading = layout.blocks.find((block) => block.role === 'heading');
    if (!heading) throw new Error('expected a heading');
    const placed = placePage({
      layout,
      translationOf: (block) => (block === heading ? 'あ'.repeat(400) : stubExpand(block.text)),
      target: 'ja',
      measure: (_block, text, size) => measure(text, size),
      pageHeight: 400,
    });
    const painted = placed.find((entry) => entry.block === heading);
    expect(painted?.paint).toBe(false);
    expect(painted?.fit?.fits).toBe(false);
    expect(painted?.overflow).toBe(true);
    expect(painted?.translation.length).toBeGreaterThan(0);
  });

  it.each([
    { x: 248, y: 362, width: 30, height: 14 },
    { x: 248, y: 665, width: 115, height: 18 },
  ])(
    'fits a diagram label when an isolated object at y=$y looks like a gutter edge',
    (obstacle) => {
      const box = { x: 228, y: 385, width: 51, height: 19 };
      const label: LayoutBlock = {
        box,
        room: box,
        lines: groupLines([
          piece('Unloaded', 235, 393, 36, { em: 8.5 }),
          piece('Configuration', 228, 403, 51, { em: 8.5 }),
        ]),
        text: 'Unloaded Configuration',
        role: 'label',
        fontSize: 8.5,
        lineHeight: 1.2,
        align: 'left',
        bold: false,
        italic: false,
        column: 0,
        advance: box.width,
        writing: 0,
      };
      const caption = { x: 72, y: 414, width: 468, height: 46 };
      const [placed] = placePage({
        layout: {
          ...layoutPage([], undefined, { width: 612, height: 792, index: 2 }),
          blocks: [label],
          obstacles: [obstacle, caption, { x: 303, y: 738, width: 6, height: 12 }],
        },
        translationOf: () => 'アンロード済み構成',
        target: 'ja',
        measure: (_block, text, size) => measure(text, size),
        pageWidth: 612,
        pageHeight: 792,
      });
      expect(placed).toMatchObject({ paint: true, overflow: false, fit: { fits: true } });
      if (!placed?.drawn || !placed.fit) throw new Error('expected the label to be drawn');
      const cover = coverPaintLayout(
        label,
        placed.fit.width,
        placed.drawn,
        DEFAULT_PAINT_SCALE,
        612,
      );
      expect(cover.x).toBeLessThanOrEqual(box.x);
      expect(cover.x + cover.width).toBeGreaterThanOrEqual(box.x + box.width);
      expect(placed.drawn.y + placed.drawn.height).toBeLessThan(caption.y);
      expect(clippedPaintWidth(placed, measure, DEFAULT_PAINT_SCALE, 612)).toBe(0);
    },
  );

  it.each([
    ['Neural Alignment', 'ニューラルアライメント', 30.43, 13.2, 6],
    ['Intra-group Edge Construction', 'グループ内エッジ構築', 47.38, 13.07, 6.86],
    ['Deepfake Detector', 'ディープフェイク検出器', 26.25, 15.67, 6.85],
    ['Fault Injector', 'フォールトインジェクター', 27.89, 17.93, 8.97],
    ['Online Feedback', 'オンラインフィードバック', 24.98, 14.3, 6.33],
  ])(
    'fits the Japanese translation of %s inside its two source rows',
    (text, translation, width, height, fontSize) => {
      const box = { x: 90, y: 200, width, height };
      const [first = '', ...rest] = text.split(' ');
      const label: LayoutBlock = {
        box,
        room: box,
        lines: groupLines([
          piece(first, box.x, box.y + fontSize, width, { em: fontSize }),
          piece(rest.join(' '), box.x, box.y + height, width, { em: fontSize }),
        ]),
        text,
        role: 'label',
        fontSize,
        lineHeight: 1.22,
        align: 'left',
        bold: false,
        italic: false,
        column: 0,
        advance: width,
        writing: 0,
      };
      const measureLabel = (value: string, size: number) => [...value].length * size;
      const fit = fitTranslation(label, translation, 'ja', measureLabel, [], 612, 792);
      expect(fit.fits).toBe(true);
      expect(fit.lines.join('')).toBe(translation);
      expect(fit.fontSize).toBeGreaterThanOrEqual(4.8);
      expect(fit.width).toBeLessThanOrEqual(width);
      expect(fit.height).toBeLessThanOrEqual(height + 1);
      const frame = { x: box.x - 6, y: box.y - 6, width: width + 12, height: height + 12 };
      const layout = layoutPage([], undefined, { width: 612, height: 792, index: 2 });
      const [framed] = placePage({
        layout: { ...layout, blocks: [label], obstacles: [frame] },
        translationOf: () => translation,
        target: 'ja',
        measure: (_block, value, size) => measureLabel(value, size),
        pageWidth: 612,
        pageHeight: 792,
      });
      expect(framed).toMatchObject({ paint: true, overflow: false });
      // A text box with the same bounds still has to stay visible.
      expect(fitTranslation(label, translation, 'ja', measureLabel, [frame], 612, 792).fits).toBe(
        false,
      );
      const tableFit = fitTranslation(
        { ...label, tableCell: true },
        translation,
        'ja',
        measureLabel,
        [],
        612,
        792,
      );
      expect(tableFit.fits).toBe(false);
      const neighbour = { x: box.x + width - 4, y: box.y + height - 2, width: 10, height: 8 };
      const crowdedFit = fitTranslation(
        label,
        translation,
        'ja',
        measureLabel,
        [box, { ...neighbour, artwork: true }],
        612,
        792,
      );
      expect(crowdedFit.fits).toBe(false);
    },
  );

  it('keeps the established paragraph width when nearby author boxes end above the row', () => {
    const box = { x: 54, y: 356, width: 233, height: 64 };
    const block = {
      box,
      room: box,
      role: 'prose' as const,
      writing: 0 as const,
      column: 0,
      advance: box.width,
      lines: groupLines([
        piece('The abstract starts below the list of authors.', 54, 365, 233, { em: 9 }),
        piece('Its second source line reaches the same edge.', 54, 376, 232, { em: 9 }),
      ]),
    };
    const authors = [
      { x: 232, y: 271, width: 132, height: 10 },
      { x: 249, y: 286, width: 97, height: 44 },
      { x: 249, y: 335, width: 94, height: 10 },
    ];
    const rightColumn = { x: 304, y: 357, width: 211, height: 59 };
    expect(wrapWidth(block, [...authors, rightColumn], 595)).toBe(box.width);
    const shiftedAuthors = authors.map((author) => ({ ...author, x: author.x + 4 }));
    const shiftedObstacles = [...shiftedAuthors, rightColumn];
    expect(wrapWidth({ ...block, fontSize: 10, onFirstPage: true }, shiftedObstacles, 595)).toBe(
      box.width,
    );
    expect(wrapWidth({ ...block, fontSize: 10 }, shiftedObstacles, 595)).toBeLessThan(box.width);

    const onRow = { x: 263, y: 387, width: 70, height: 9 };
    expect(wrapWidth(block, [...authors, rightColumn, onRow], 595)).toBe(205);

    const staggeredColumn = { x: 270, y: 280, width: 250, height: 60 };
    expect(wrapWidth(block, [...authors, rightColumn, staggeredColumn], 595)).toBe(212);
  });

  it('does not treat nearby fixed equations as a text column wall', () => {
    const box = { x: 72, y: 281, width: 190.6, height: 12 };
    const block: LayoutBlock = {
      box,
      room: box,
      lines: groupLines([
        piece('This lets us rewrite our expression as', 72, 293, 190.6, { em: 12 }),
      ]),
      text: 'This lets us rewrite our expression as',
      role: 'prose',
      fontSize: 12,
      lineHeight: 1,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: box.width,
      writing: 0,
    };
    const fixedEquations = [
      { x: 231.5, y: 259.9, width: 6.7, height: 12, fixed: true },
      { x: 230.4, y: 293.4, width: 44.5, height: 20.7, fixed: true },
    ];
    const width = wrapWidth(block, fixedEquations, 612);
    expect(width).toBeGreaterThan(box.width * 1.2);

    const fit = fitTranslation(
      block,
      'これにより、表現を次のように書き換えることができます。',
      'ja',
      (text, size) => measure(text, size),
      fixedEquations,
      612,
      792,
    );
    expect(fit.expandedWidth).toBe(true);
    const drawn = drawnBox(block, fit, fit.width, 612);
    const paint = coverPaintLayout(
      block,
      fit.width,
      drawn,
      DEFAULT_PAINT_SCALE,
      612,
      fit.expandedWidth,
    );
    expect(paint.width).toBeGreaterThan(box.width * 1.2);

    const overlappingEquation = { x: 270, y: 281, width: 44.5, height: 12, fixed: true };
    const bounded = wrapWidth(block, [overlappingEquation], 612);
    expect(box.x + bounded).toBeLessThanOrEqual(overlappingEquation.x - 4 + 0.01);
  });

  it('keeps the Method heading beside a wide table label constrained by repeated cells', () => {
    const makeBlock = (
      text: string,
      role: LayoutBlock['role'],
      x: number,
      width: number,
      roomWidth: number,
    ): LayoutBlock => {
      const box = { x, y: 323, width, height: 9 };
      return {
        box,
        room: { ...box, width: roomWidth },
        lines: groupLines([piece(text, x, 332, width, { em: 9 })]),
        text,
        role,
        fontSize: 9,
        lineHeight: 1.35,
        align: 'left',
        bold: false,
        italic: false,
        column: 0,
        advance: box.width,
        writing: 0,
      };
    };
    const method = makeBlock('Method', 'heading', 141, 30, 37.6);
    const label = makeBlock('NS [22] Rf-Dir [25] Average', 'label', 189, 112, 105);
    const pageWidth = 612;
    const pageHeight = 792;
    const [heading, value] = placePage({
      layout: {
        ...layoutPage([], undefined, { width: pageWidth, height: pageHeight, index: 7 }),
        blocks: [method, label],
        obstacles: [
          { x: 237, y: 336, width: 16, height: 9 },
          { x: 237, y: 345, width: 16, height: 9 },
          { x: 315, y: 316, width: 243, height: 21 },
        ],
      },
      translationOf: (block) => stubExpand(block.text),
      target: 'ja',
      measure: (_block, text, size) => measure(text, size),
      pageWidth,
      pageHeight,
    });
    expect(heading).toMatchObject({ paint: true, fit: { fits: true } });
    expect(value).toMatchObject({ paint: false, overflow: true, fit: { fits: false, width: 44 } });
  });

  it('never shrinks below the readable floor', () => {
    const lines = groupLines([
      piece(
        'A reader who wants an article in Japanese has three choices on this page.',
        40,
        100,
        260,
      ),
      piece(
        'The second line continues the same paragraph with more English words here.',
        40,
        112,
        260,
      ),
      piece(
        'A following paragraph in the same column keeps the first one from growing.',
        40,
        128,
        260,
      ),
    ]);
    const { placed } = place(lines);
    for (const entry of placed) {
      if (!entry.paint || !entry.fit) continue;
      const body = entry.block.role === 'prose' && entry.block.fontSize >= 9 - 1e-9;
      const floor = body
        ? Math.max(entry.block.fontSize * BODY_MIN_SCALE, BODY_MIN_FONT_SIZE)
        : Math.max(entry.block.fontSize * MIN_SCALE, MIN_FONT_SIZE);
      expect(entry.fit.fontSize).toBeGreaterThanOrEqual(floor - 1e-9);
    }
  });

  it('does not let two cells in a row paint over each other', () => {
    const lines = groupLines([
      piece('Name', 40, 100, 40, { em: 8 }),
      piece('Value', 120, 100, 40, { em: 8 }),
      piece('pieceChars', 40, 114, 50, { em: 8 }),
      piece('Longest block', 120, 114, 70, { em: 8 }),
    ]);
    const { placed, metrics } = place(lines);
    const painted = placed.filter((entry) => entry.paint && entry.drawn);
    expect(painted.length).toBeGreaterThanOrEqual(3);
    expect(metrics.overlapPairs).toBe(0);
    for (let left = 0; left < painted.length; left += 1) {
      for (let right = left + 1; right < painted.length; right += 1) {
        const a = painted[left]?.drawn;
        const b = painted[right]?.drawn;
        if (!a || !b) continue;
        const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
        const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
        expect(overlapX <= 0 || overlapY <= 0).toBe(true);
      }
    }
  });

  it('grows a last paragraph toward the foot of the page, not the highest neighbour', () => {
    const lines = groupLines([
      piece('Title of the document that sits at the top of the page', 40, 40, 400, {
        em: 16,
        bold: true,
      }),
      piece(
        'A long closing paragraph that needs room below it to take a longer translation of the same words.',
        40,
        400,
        400,
      ),
      piece(
        'It continues on a second line so the block is more than a single row of text on the page.',
        40,
        412,
        400,
      ),
    ]);
    const { placed } = place(lines, undefined, 700);
    const prose = placed.find((entry) => entry.block.role === 'prose');
    expect(prose?.paint).toBe(true);
    expect(prose?.fit && prose.fit.fits).toBe(true);
  });

  it('grows a paragraph when a figure sits beside it rather than under it', () => {
    const lines = groupLines([
      piece(
        'A paragraph beside a drawing still has empty space under its own words on this page.',
        40,
        120,
        200,
      ),
    ]);
    const layout = layoutPage(
      lines,
      { images: [{ x: 260, y: 80, width: 160, height: 220 }] },
      { height: 800, width: 500 },
    );
    const placed = placePage({
      layout,
      translationOf: (block) => stubExpand(block.text),
      target: 'ja',
      measure: (_block, text, size) => measure(text, size),
      pageHeight: 800,
      pageWidth: 500,
    });
    expect(placed.some((entry) => entry.paint || entry.overflow)).toBe(true);
    expect(
      placed.every((entry) => entry.paint || entry.overflow || entry.translation.length === 0),
    ).toBe(true);
  });

  it('does not widen a paragraph into the column beside a block just above it', () => {
    const left: LayoutBlock = {
      box: { x: 40, y: 120, width: 250, height: 10 },
      room: { x: 40, y: 120, width: 250, height: 10 },
      lines: [],
      text: 'A synthetic paragraph beside a neighbouring column.',
      role: 'prose',
      fontSize: 10,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: 250,
      writing: 0,
    };
    const nearby = { x: 300, y: 90, width: 200, height: 20 };
    const width = wrapWidth(left, [nearby], 600);
    expect(left.box.x + width).toBeLessThanOrEqual(nearby.x);
    const farAbove = { ...nearby, y: 40 };
    const wider = wrapWidth(left, [farAbove], 600);
    expect(left.box.x + wider).toBeGreaterThan(nearby.x);
  });

  it('counts prose-like skipped blocks in the painted-only denominator', () => {
    const lines = groupLines([
      piece('This sentence is prose but was skipped as a figure label.', 40, 100, 300),
    ]);
    const block: LayoutBlock = {
      box: { x: 40, y: 90, width: 300, height: 10 },
      room: { x: 40, y: 90, width: 300, height: 10 },
      lines,
      text: 'This sentence is prose but was skipped as a figure label.',
      role: 'figure-label',
      fontSize: 10,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: 300,
      writing: 0,
    };
    const layout: PageLayout = {
      blocks: [],
      skipped: [block],
      bodySize: 10,
      lineHeight: 12,
      pageHeight: 800,
      pageWidth: 600,
      pageIndex: 0,
      obstacles: [{ x: 30, y: 80, width: 330, height: 30 }],
    };
    const metrics = pageMetrics(layout, []);
    expect(metrics.prosePaintedOnly).toBe(0);
    expect(metrics.proseCovered).toBe(0);
    expect(metricsPass(metrics)).toBe(false);
    const diagramLayout: PageLayout = {
      ...layout,
      skipped: [{ ...block, fontSize: 6 }],
    };
    expect(pageMetrics(diagramLayout, []).prosePaintedOnly).toBe(1);
    const codeLayout: PageLayout = {
      ...layout,
      skipped: [{ ...block, role: 'code' }],
    };
    expect(pageMetrics(codeLayout, []).prosePaintedOnly).toBe(1);
  });

  it('fails metrics when a page-sized figure cluster turns the body into labels', () => {
    const lines = groupLines([
      piece('Fitting Translated Text Into a Page Layout', 40, 80, 400, { em: 16, bold: true }),
      piece('Encoder', 80, 200, 50),
      piece('Decoder', 80, 230, 50),
      piece('Loss', 80, 260, 40),
    ]);
    const layout = layoutPage(
      lines,
      { images: [{ x: 0, y: 0, width: 600, height: 800 }] },
      { width: 600, height: 800 },
    );
    const placed = placePage({
      layout,
      translationOf: (block) => stubExpand(block.text),
      target: 'ja',
      measure: (_block, text, size) => measure(text, size),
      pageHeight: 800,
      pageWidth: 600,
    });
    const metrics = pageMetrics(layout, placed, { x: 0, y: 0, width: 600, height: 800 });
    expect(metrics.figureAreaShare).toBeGreaterThan(0.5);
    expect(metricsPass(metrics)).toBe(false);
  });

  it('covers 0.22em of descenders without counting that pad as overlap', () => {
    expect(COVER_DESCENDER_EM).toBe(0.22);
    const lines = groupLines([
      piece('A heading that hangs glyphs', 40, 80, 220, { em: 14, bold: true }),
      piece(
        'A body paragraph under the heading that keeps going across the column of the page.',
        40,
        110,
        260,
      ),
    ]);
    const { placed } = place(lines);
    const painted = placed.filter((entry) => entry.paint && entry.drawn);
    expect(painted.length).toBeGreaterThan(0);
    expect(paintedCoverOverlaps(placed)).toBe(0);
    for (const entry of painted) {
      const need = entry.block.box.height + entry.block.fontSize * 0.22;
      expect(verticalCut(entry)).toBe(0);
      expect(entry.drawn?.height ?? 0).toBeGreaterThanOrEqual(need - 0.01);
      const region = overlapRegion(entry);
      expect(region?.height ?? 0).toBeLessThanOrEqual(
        Math.max(entry.block.box.height, entry.fit?.height ?? 0) + 0.01,
      );
    }
  });

  it('paints at least the wrap width when capToPage trims the drawn box', () => {
    const fitWidth = 120;
    const drawnWidth = 119.4;
    expect(coverPaintWidth(fitWidth, drawnWidth)).toBeGreaterThan(fitWidth);
    expect(coverPaintWidth(fitWidth, drawnWidth)).toBeCloseTo(
      fitWidth + hintingPadPt(DEFAULT_PAINT_SCALE),
      5,
    );
    const lines = groupLines([
      piece(
        'A body paragraph that fills the column and continues across the page with more words.',
        40,
        100,
        260,
      ),
    ]);
    const { placed } = place(lines);
    const painted = placed.filter((entry) => entry.paint && entry.fit && entry.drawn);
    expect(painted.length).toBeGreaterThan(0);
    for (const entry of painted) {
      if (!entry.fit || !entry.drawn) continue;
      expect(coverPaintWidth(entry.fit.width, entry.drawn.width)).toBeGreaterThanOrEqual(
        entry.fit.width,
      );
      expect(clippedPaintWidth(entry, measure)).toBeLessThanOrEqual(0.01);
    }
  });

  it('leaves hinting headroom so a scaled CSS line is not clipped', () => {
    expect(HINTING_WRAP * HINTING_GROWTH).toBeLessThanOrEqual(1);
    const wrap = 200;
    const line = wrap * HINTING_WRAP;
    const hinted = line * HINTING_GROWTH;
    const painted = coverPaintWidth(wrap, wrap);
    expect(hinted).toBeLessThanOrEqual(painted);
    expect(coverPaintOriginX(40, 100, 103, 'left')).toBe(40);
    expect(coverPaintOriginX(40, 100, 103, 'right')).toBe(37);
    expect(coverPaintOriginX(40, 100, 103, 'center')).toBe(38.5);
    expect(coverInkOverflowPx({ scrollWidth: 100, clientWidth: 100 })).toBe(0);
    expect(coverInkOverflowPx({ scrollWidth: 102.4, clientWidth: 100 })).toBeCloseTo(2.4, 5);
  });

  it('paints a mid-line fragment beside a wide cover on the same row', () => {
    const em = 12;
    const baseline = 100 + em * 0.8;
    const wideLines = groupLines([piece('Synthetic opening text.', 40, baseline, 240, { em })]);
    const fragLines = groupLines([piece('tail phrase.', 200, baseline, 72, { em })]);
    const wideLine = wideLines[0];
    const fragLine = fragLines[0];
    if (!wideLine || !fragLine) throw new Error('expected synthetic lines');
    const wide = {
      box: { x: 40, y: 100, width: 240, height: 12 },
      room: { x: 40, y: 100, width: 240, height: 12 },
      lines: wideLines,
      text: 'Synthetic opening text.',
      role: 'prose' as const,
      fontSize: 10,
      lineHeight: 1.2,
      align: 'left' as const,
      bold: false,
      italic: false,
      column: 0,
      advance: 240,
      writing: 0,
    } satisfies LayoutBlock;
    const fragment = {
      box: { x: 200, y: 100, width: 72, height: 12 },
      room: { x: 200, y: 100, width: 72, height: 12 },
      lines: fragLines,
      text: 'tail phrase.',
      role: 'prose' as const,
      fontSize: 10,
      lineHeight: 1.2,
      align: 'left' as const,
      bold: false,
      italic: false,
      column: 0,
      advance: 72,
      writing: 0,
    } satisfies LayoutBlock;
    const placed: PlacedBlock[] = [
      {
        block: wide,
        translation: '幅広い文。',
        fit: {
          fits: true,
          fontSize: 10,
          lineHeight: 12,
          lines: ['幅広い文。'],
          height: 12,
          grown: false,
          width: 240,
        },
        paint: true,
        overflow: false,
        drawn: { x: 40, y: 100, width: 240, height: 14 },
      },
      {
        block: fragment,
        translation: '尾部。',
        fit: {
          fits: true,
          fontSize: 10,
          lineHeight: 12,
          lines: ['尾部。'],
          height: 12,
          grown: false,
          width: 72,
        },
        paint: true,
        overflow: false,
        drawn: { x: 200, y: 100, width: 72, height: 14 },
      },
    ];
    const resolved = resolveOverlaps(placed, 600);
    expect(resolved.every((entry) => entry.paint)).toBe(true);
    expect(paintedCoverOverlaps(resolved, 600)).toBe(0);
  });

  it('keeps the larger block painted when two covers overlap', () => {
    const makeBlock = (box: {
      x: number;
      y: number;
      width: number;
      height: number;
    }): LayoutBlock => ({
      box,
      room: box,
      lines: [],
      text: 'Synthetic overlap text.',
      role: 'prose',
      fontSize: 10,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: box.width,
      writing: 0,
    });
    const entry = (block: LayoutBlock): PlacedBlock => ({
      block,
      translation: '重なった訳文です。',
      fit: {
        fits: true,
        fontSize: block.fontSize,
        lineHeight: block.fontSize * block.lineHeight,
        lines: ['重なった訳文です。'],
        height: block.box.height,
        grown: false,
        width: block.box.width,
      },
      paint: true,
      overflow: false,
      drawn: { ...block.box },
    });
    const large = makeBlock({ x: 40, y: 80, width: 240, height: 48 });
    const small = makeBlock({ x: 60, y: 90, width: 60, height: 12 });
    const resolved = resolveOverlaps([entry(small), entry(large)]);
    const kept = resolved.find((candidate) => candidate.block === large);
    const dropped = resolved.find((candidate) => candidate.block === small);
    expect(kept?.paint).toBe(true);
    expect(kept?.drawn).not.toBeNull();
    expect(dropped?.paint).toBe(false);
    expect(dropped?.drawn).toBeNull();
    expect(dropped?.overflow).toBe(true);
  });

  it('column-caps from geometry when metadata column is wrong', () => {
    const pageWidth = 595;
    const gutter = pageWidth * 0.49;
    const rightBlock: LayoutBlock = {
      box: { x: 309, y: 200, width: 238, height: 36 },
      room: { x: 309, y: 200, width: 238, height: 36 },
      lines: groupLines([piece('right column paragraph', 309, 212, 238)]),
      text: 'right column paragraph continues here',
      role: 'prose',
      fontSize: 10,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: 238,
      writing: 0,
    };
    const fit = {
      fits: true as const,
      fontSize: 10,
      lineHeight: 12,
      lines: ['右カラムの本文です。'],
      height: 24,
      grown: false,
      width: 250,
    };
    const drawn = drawnBox(rightBlock, fit, fit.width, pageWidth);
    expect(drawn.width).toBeGreaterThan(100);
    expect(drawn.x).toBeGreaterThanOrEqual(gutter - 2);
    const paint = coverPaintLayout(rightBlock, fit.width, drawn, DEFAULT_PAINT_SCALE, pageWidth);
    expect(paint.x + paint.width).toBeLessThanOrEqual(pageWidth);
  });

  it('does not column-cap covers for lines that span the gutter', () => {
    const pageWidth = 595;
    const gutter = pageWidth * 0.49;
    const line = (x: number, width: number): TextLine =>
      groupLines([piece('author line', x, 112, width)])[0]!;
    const authorBlock: LayoutBlock = {
      box: { x: 126, y: 100, width: 420, height: 24 },
      room: { x: 126, y: 100, width: 170, height: 24 },
      lines: [line(126, 420), line(134, 412), line(186, 360)],
      text: 'A. Example and others',
      role: 'prose',
      fontSize: 9,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: 420,
      writing: 0,
    };
    expect(blockSpansGutter(authorBlock, pageWidth)).toBe(true);
    const fit = {
      fits: true as const,
      fontSize: 9,
      lineHeight: 11,
      lines: ['著者名の並び'],
      height: 22,
      grown: false,
      width: 462,
    };
    const drawn = drawnBox(authorBlock, fit, fit.width, pageWidth);
    expect(drawn.width).toBeGreaterThan(gutter - authorBlock.box.x);
    const paint = coverPaintLayout(authorBlock, fit.width, drawn, DEFAULT_PAINT_SCALE, pageWidth);
    expect(paint.width).toBeGreaterThan(gutter - paint.x + 20);
  });

  it('counts a cover across the gutter even for a block whose source lines span it', () => {
    const pageWidth = 595;
    const block: LayoutBlock = {
      box: { x: 45, y: 100, width: 515, height: 24 },
      room: { x: 45, y: 100, width: 515, height: 24 },
      lines: [
        lineFrom([
          piece('left half of the merged line', 45, 112, 240),
          piece('right half of the merged line', 320, 112, 240),
        ]),
      ],
      text: 'merged two column line',
      role: 'prose',
      fontSize: 9,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: 515,
      writing: 0,
    };
    expect(blockSpansGutter(block, pageWidth)).toBe(true);
    const fit = {
      fits: true as const,
      fontSize: 9,
      lineHeight: 11,
      lines: ['二つの列をまたぐ訳文'],
      height: 22,
      grown: false,
      width: 500,
    };
    const drawn = drawnBox(block, fit, fit.width, pageWidth);
    const metrics = paintIntegrityMetrics(
      [{ block, translation: '二つの列をまたぐ訳文', fit, paint: true, drawn, overflow: false }],
      pageWidth,
    );
    expect(metrics.crossColumnCovers).toBe(1);
  });

  it('counts a same-baseline merge across a 15pt gutter as a cross-column cover', () => {
    const pageWidth = 595;
    const block: LayoutBlock = {
      box: { x: 45, y: 100, width: 515, height: 24 },
      room: { x: 45, y: 100, width: 515, height: 24 },
      lines: [
        lineFrom([
          piece('left column words here', 45, 112, 250),
          piece('right column words here', 310, 112, 250),
        ]),
      ],
      text: 'left column words here right column words here',
      role: 'prose',
      fontSize: 9,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: 515,
      writing: 0,
    };
    const fit = {
      fits: true as const,
      fontSize: 9,
      lineHeight: 11,
      lines: ['二つの列をまたぐ訳文'],
      height: 22,
      grown: false,
      width: 500,
    };
    const drawn = drawnBox(block, fit, fit.width, pageWidth);
    const metrics = paintIntegrityMetrics(
      [{ block, translation: '二つの列をまたぐ訳文', fit, paint: true, drawn, overflow: false }],
      pageWidth,
    );
    expect(metrics.crossColumnCovers).toBe(1);
  });

  it('counts a same-baseline merge across a 10pt gutter as a cross-column cover', () => {
    const pageWidth = 595;
    const block: LayoutBlock = {
      box: { x: 45, y: 100, width: 490, height: 24 },
      room: { x: 45, y: 100, width: 490, height: 24 },
      lines: [
        lineFrom([
          piece('left column words here', 45, 112, 240),
          piece('right column words here', 295, 112, 240),
        ]),
      ],
      text: 'left column words here right column words here',
      role: 'prose',
      fontSize: 9,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: 490,
      writing: 0,
    };
    const fit = {
      fits: true as const,
      fontSize: 9,
      lineHeight: 11,
      lines: ['二つの列をまたぐ訳文'],
      height: 22,
      grown: false,
      width: 480,
    };
    const drawn = drawnBox(block, fit, fit.width, pageWidth);
    const metrics = paintIntegrityMetrics(
      [{ block, translation: '二つの列をまたぐ訳文', fit, paint: true, drawn, overflow: false }],
      pageWidth,
    );
    expect(metrics.crossColumnCovers).toBe(1);
  });

  it('counts a merged row with offset baselines as a cross-column cover', () => {
    const pageWidth = 595;
    const block: LayoutBlock = {
      box: { x: 45, y: 330, width: 542, height: 24 },
      room: { x: 45, y: 330, width: 542, height: 24 },
      lines: [
        lineFrom([
          piece('left row first', 45, 350.85, 120),
          piece('left row second', 170, 350.85, 168),
          piece('right row first', 318.6, 352.35, 130),
          piece('right row second', 453, 352.35, 134),
        ]),
      ],
      text: 'two rows merged into one reading line',
      role: 'prose',
      fontSize: 10,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: 542,
      writing: 0,
    };
    expect(blockSpansGutter(block, pageWidth)).toBe(true);
    const fit = {
      fits: true as const,
      fontSize: 10,
      lineHeight: 12,
      lines: ['二つの行をまたぐ訳文'],
      height: 24,
      grown: false,
      width: 500,
    };
    const drawn = drawnBox(block, fit, fit.width, pageWidth);
    const metrics = paintIntegrityMetrics(
      [{ block, translation: '二つの行をまたぐ訳文', fit, paint: true, drawn, overflow: false }],
      pageWidth,
    );
    expect(metrics.crossColumnCovers).toBe(1);
  });

  it('does not flag a genuine full-width byline as a cross-column cover', () => {
    const pageWidth = 595;
    const line = (x: number, width: number): TextLine =>
      groupLines([piece('author line', x, 112, width)])[0]!;
    const block: LayoutBlock = {
      box: { x: 126, y: 100, width: 420, height: 24 },
      room: { x: 126, y: 100, width: 170, height: 24 },
      lines: [line(126, 420), line(134, 412)],
      text: 'A. Example and others',
      role: 'prose',
      fontSize: 9,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: -1,
      advance: 420,
      writing: 0,
    };
    const fit = {
      fits: true as const,
      fontSize: 9,
      lineHeight: 11,
      lines: ['著者名の並び'],
      height: 22,
      grown: false,
      width: 462,
    };
    const drawn = drawnBox(block, fit, fit.width, pageWidth);
    const metrics = paintIntegrityMetrics(
      [{ block, translation: '著者名の並び', fit, paint: true, drawn, overflow: false }],
      pageWidth,
    );
    expect(metrics.crossColumnCovers).toBe(0);
  });

  it('does not flag native full-width headers assigned to the parent column', () => {
    // Native XY-cut gives a crossing region its parent column (0 at the page root), not -1.
    const pageWidth = 595;
    const spanning = (
      text: string,
      y: number,
      x: number,
      width: number,
      role: 'heading' | 'prose',
    ): LayoutBlock => ({
      box: { x, y, width, height: 22 },
      room: { x, y, width, height: 22 },
      lines: groupLines([piece(text, x, y + 12, width)]) as LayoutBlock['lines'],
      text,
      role,
      fontSize: 9,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: width,
      writing: 0,
    });
    const blocks = [
      spanning('Sakutto: On-Device Page Translation', 50, 46, 500, 'heading'),
      spanning('ABSTRACT', 160, 268, 58, 'heading'),
      spanning('Machine translation of web pages is usually a client', 176, 79, 437, 'prose'),
    ];
    for (const block of blocks) {
      expect(blockSpansGutter(block, pageWidth)).toBe(true);
      const fit = {
        fits: true as const,
        fontSize: 9,
        lineHeight: 11,
        lines: ['横断する訳文'],
        height: 22,
        grown: false,
        width: block.box.width,
      };
      const drawn = drawnBox(block, fit, fit.width, pageWidth);
      const metrics = paintIntegrityMetrics(
        [{ block, translation: '横断する訳文', fit, paint: true, drawn, overflow: false }],
        pageWidth,
      );
      expect(metrics.crossColumnCovers).toBe(0);
    }
  });

  it('does not flag a multi-piece full-width title whose 6pt word gap sits at the gutter', () => {
    const pageWidth = 595;
    const line = lineFrom([
      piece('A full', 45, 112, 155),
      piece('width title', 206, 112, 79),
      piece('and', 291, 112, 29),
      piece('subtitle', 326, 112, 215),
    ]);
    const block: LayoutBlock = {
      box: { x: 45, y: 100, width: 496, height: 24 },
      room: { x: 45, y: 100, width: 496, height: 24 },
      lines: [line],
      text: 'A full width title and subtitle',
      role: 'heading',
      fontSize: 9,
      lineHeight: 1.2,
      align: 'left',
      bold: false,
      italic: false,
      column: -1,
      advance: 496,
      writing: 0,
    };
    const fit = {
      fits: true as const,
      fontSize: 9,
      lineHeight: 11,
      lines: ['横断するタイトル'],
      height: 22,
      grown: false,
      width: 480,
    };
    const drawn = drawnBox(block, fit, fit.width, pageWidth);
    const metrics = paintIntegrityMetrics(
      [{ block, translation: '横断するタイトル', fit, paint: true, drawn, overflow: false }],
      pageWidth,
    );
    expect(metrics.crossColumnCovers).toBe(0);
  });

  it('counts a cover starting in the left column for a mis-grouped right block', () => {
    // The block's source lines sit on both sides of the gutter, but no single line crosses it.
    // The spanning-source exemption must therefore not hide a cover painted over the left column.
    const pageWidth = 595;
    const gutter = pageWidth * 0.49;
    const block: LayoutBlock = {
      box: { x: 260, y: 100, width: 310, height: 62 },
      room: { x: 260, y: 100, width: 310, height: 62 },
      lines: [
        groupLines([piece('short left tail', 260, 150, 80)])[0]!,
        groupLines([piece('right body line', 355, 100, 215)])[0]!,
      ],
      text: 'short left tail right body line',
      role: 'prose',
      fontSize: 9,
      lineHeight: 11,
      align: 'left',
      bold: false,
      italic: false,
      column: 1,
      advance: 310,
      writing: 0,
    };
    expect(blockSpansGutter(block, pageWidth)).toBe(true);
    const fit = {
      fits: true as const,
      fontSize: 9,
      lineHeight: 11,
      lines: ['短い左脚と右本文'],
      height: 22,
      grown: false,
      width: 300,
    };
    const drawn = drawnBox(block, fit, fit.width, pageWidth);
    expect(drawn.x).toBeLessThan(gutter - 2);
    const metrics = paintIntegrityMetrics(
      [{ block, translation: '短い左脚と右本文', fit, paint: true, drawn, overflow: false }],
      pageWidth,
    );
    expect(metrics.crossColumnCovers).toBe(1);
  });

  it('does not flag a centred two-piece title whose word gap is left of the gutter', () => {
    // B5: a 10pt word gap at x=280..290 is not a merged two-column row on a 595pt page;
    // the page gutter is at 291.55 and falls inside the second title piece.
    const pageWidth = 595;
    const block: LayoutBlock = {
      box: { x: 100, y: 100, width: 370, height: 24 },
      room: { x: 100, y: 100, width: 370, height: 24 },
      lines: [lineFrom([piece('Short Paper', 100, 112, 180), piece('Title Here', 290, 112, 180)])],
      text: 'Short Paper Title Here',
      role: 'heading',
      fontSize: 12,
      lineHeight: 1.2,
      align: 'center',
      bold: false,
      italic: false,
      column: -1,
      advance: 370,
      writing: 0,
    };
    expect(blockSpansGutter(block, pageWidth)).toBe(true);
    const fit = {
      fits: true as const,
      fontSize: 12,
      lineHeight: 14,
      lines: ['短い論文タイトル'],
      height: 14,
      grown: false,
      width: 370,
    };
    const metrics = paintIntegrityMetrics(
      [
        {
          block,
          translation: '短い論文タイトル',
          fit,
          paint: true,
          drawn: { x: 100, y: 100, width: 370, height: 24 },
          overflow: false,
        },
      ],
      pageWidth,
    );
    expect(metrics.crossColumnCovers).toBe(0);
  });

  it('ignores gutter slivers when two columns barely touch', () => {
    const left = { x: 48, y: 100, width: 248, height: 12 };
    const right = { x: 294, y: 100, width: 250, height: 12 };
    expect(gutterSliverOverlap(left, right, 0, 1, 595)).toBe(true);
    const separated = { x: 320, y: 100, width: 250, height: 12 };
    expect(gutterSliverOverlap(left, separated, 0, 1, 595)).toBe(false);
  });

  it('does not clip a narrow table cell; overflow goes to a marker', () => {
    const lines = groupLines([piece('Maximum', 40, 100, 18, { em: 10 })]);
    const { placed } = place(lines);
    expect(placed.length).toBeGreaterThan(0);
    for (const entry of placed) {
      expect(clippedPaintWidth(entry, measure)).toBeLessThanOrEqual(0.01);
      if (entry.translation.trim().length > 0) {
        expect(entry.paint || entry.overflow).toBe(true);
      }
      if (entry.paint && entry.fit && entry.drawn) {
        const painted = coverPaintWidth(entry.fit.width, entry.drawn.width);
        for (const line of entry.fit.lines) {
          expect(measure(line, entry.fit.fontSize)).toBeLessThanOrEqual(painted + 1);
        }
      }
    }
  });

  it('fits a longer table label in its own column even when the cell spans the page midpoint', () => {
    const run = (ruleX: number, em = 8) => {
      const lines = groupLines(
        ['Name', 'User accessibility', 'Data accessibility'].flatMap((label, row) => {
          const baseline = 100 + row * 11;
          return [
            piece(row === 0 ? 'ID' : `Acs-ML-${row}`, 143, baseline, 39, { em }),
            piece(label, 232, baseline, row === 0 ? 23 : 56, { em }),
            piece(row === 0 ? 'Category' : 'N', 376, baseline, 28, { em }),
          ];
        }),
      );
      const layout = layoutPage(
        lines,
        { images: [], verticalRules: [{ x: ruleX, y: 90, width: 0.4, height: 40 }] },
        { width: 600, height: 800 },
      );
      const placed = placePage({
        layout,
        translationOf: ({ text }) =>
          text === 'User accessibility' ? 'ユーザーアクセシビリティ' : '',
        target: 'ja',
        measure: (_block, text, size) => measure(text, size),
        pageHeight: 800,
      });
      return placed.find(({ block }) => block.text === 'User accessibility');
    };
    const entry = run(345);
    expect(entry).toMatchObject({ paint: true, overflow: false, fit: { fits: true } });
    if (!entry?.fit || !entry.drawn) throw new Error('Expected a painted table label');
    const paint = coverPaintLayout(entry.block, entry.fit.width, entry.drawn, 1.6, 600);
    expect(paint.x + paint.width).toBeGreaterThan(600 * 0.49);
    expect(paint.x + paint.width).toBeLessThan(345);
    expect(clippedPaintWidth(entry, measure)).toBe(0);
    expect(paintIntegrityMetrics([entry], 600).crossColumnCovers).toBe(0);
    expect(run(293)).toMatchObject({ paint: false, overflow: true });
    expect(run(345, 5.5)).toMatchObject({ paint: false, overflow: true });

    const occupied = {
      x: 300,
      y: entry.drawn.y - 9,
      width: 45,
      height: 10,
    };
    const existing: PlacedBlock = {
      block: { ...entry.block, role: 'prose', box: occupied },
      translation: '上の行の訳文',
      fit: null,
      paint: true,
      overflow: false,
      drawn: occupied,
    };
    const [label, prose] = resolveOverlaps([entry, existing], 600);
    expect(label).toMatchObject({ paint: false, overflow: true, drawn: null });
    expect(prose).toMatchObject({ paint: true, overflow: false, drawn: occupied });
  });

  it('uses compact sizing for a wider single-line table-cell retry', () => {
    const cell: LayoutBlock = {
      box: { x: 109, y: 100, width: 62, height: 7 },
      room: { x: 109, y: 100, width: 62, height: 7 },
      lines: [],
      text: 'Malicious Agent Tool',
      role: 'label',
      fontSize: 7,
      lineHeight: 1.35,
      align: 'left',
      bold: false,
      italic: false,
      column: 0,
      advance: 62,
      writing: 0,
      tableCell: true,
      tableCellRight: 179,
    };

    const fit = fitTranslation(
      cell,
      '悪意あるエージェントツール',
      'ja',
      (text, size) => measure(text, size),
      [cell.box],
      612,
      792,
    );

    expect(fit).toMatchObject({ fits: true, tableCellRight: 179 });
    expect(fit.fontSize).toBeLessThan(MIN_FONT_SIZE);
  });

  it('uses the repeated detail column as the boundary for a centred table row-group label', () => {
    const em = 7;
    const rows = [
      ['Malicious Agent Tool', '100.00%', '76.47%', '2.56%'],
      ['Poisoned Environment', '100.00%', '71.76%', '0.70%'],
      ['Poisoned Repository', '100.00%', '69.41%', '1.37%'],
      ['All', '83.53%', '72.35%', '1.72%'],
      ['No attack', '–', '67.06%', '1.04%'],
    ];
    const pieces = rows.flatMap((row, index) => {
      const baseline = 100 + index * 8;
      return [
        piece(
          row[0] ?? '',
          109,
          baseline,
          row[0] === 'All' ? 9 : Math.max(28, (row[0]?.length ?? 0) * 3.5),
          { em },
        ),
        piece(row[1] ?? '', 179, baseline, 25, { em }),
        piece(row[2] ?? '', 212, baseline, 22, { em }),
        piece(row[3] ?? '', 243, baseline, 18, { em }),
      ];
    });
    pieces.push(piece('Drift', 62, 112, 14, { em }));
    const layout = layoutPage(groupLines(pieces), { images: [] }, { width: 612, height: 792 });
    const drift = layout.blocks.find((block) => block.text === 'Drift');
    expect(drift?.tableCellRight).toBeGreaterThan(100);

    const placed = placePage({
      layout,
      translationOf: ({ text }) => (text === 'Drift' ? 'ドリフト' : ''),
      target: 'ja',
      measure: (_block, text, size) => measure(text, size),
      pageHeight: 792,
    });
    const entry = placed.find(({ block }) => block.text === 'Drift');
    expect(entry).toMatchObject({ paint: true, overflow: false, fit: { fits: true } });
  });

  it('bounds a header above a sparse row-group column by the repeated adjacent detail column', () => {
    const em = 7;
    const rows = [
      ['Prompt Injection', '100.00%', '76.47%', '2.56%'],
      ['Malicious Agent Tool', '100.00%', '71.76%', '0.70%'],
      ['Poisoned Environment', '100.00%', '69.41%', '1.37%'],
    ];
    const build = (includeSetting: boolean) => {
      const pieces = [
        piece('Defense', 62, 100, 23, { em }),
        ...(includeSetting ? [piece('Setting', 109, 100, 20, { em })] : []),
        piece('ASR', 179, 100, 18, { em }),
        piece('TSR', 212, 100, 18, { em }),
        piece('FPR', 243, 100, 18, { em }),
        ...rows.flatMap((row, index) => {
          const baseline = 113 + index * 8;
          return [
            piece(row[0] ?? '', 109, baseline, 58, { em }),
            piece(row[1] ?? '', 179, baseline, 25, { em }),
            piece(row[2] ?? '', 212, baseline, 22, { em }),
            piece(row[3] ?? '', 243, baseline, 18, { em }),
          ];
        }),
      ];
      return layoutPage(groupLines(pieces), { images: [] }, { width: 612, height: 792 });
    };

    for (const includeSetting of [true, false]) {
      const layout = build(includeSetting);
      const header = layout.blocks.find((block) => block.text === 'Defense');
      expect(header?.tableCellRight).toBe(105);

      const placed = placePage({
        layout,
        translationOf: ({ text }) => (text === 'Defense' ? 'ディフェンス' : ''),
        target: 'ja',
        measure: (_block, text, size) => measure(text, size),
        pageHeight: 792,
      });
      const entry = placed.find(({ block }) => block.text === 'Defense');
      expect(entry).toMatchObject({ paint: true, overflow: false, fit: { fits: true } });
    }
  });
});
