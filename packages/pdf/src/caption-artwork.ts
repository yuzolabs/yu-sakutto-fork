import { boxRight } from './geometry';
import { groupByBaseline } from './gaps';
import { lineFrom, type TextLine, type TextPiece } from './lines';

const FIGURE_CAPTION = /^Fig(?:ure)?\.?\s*\d+[a-z]?\s*[:.]/iu;
const NEXT_SECTION = /^(?:Fig(?:ure)?\.?\s*\d+|Table\s*\d+|Alt text:)/iu;
const SENTENCE_END = /[.!?]["”’)]*$/u;
const PANEL_START = /^\((?:[a-z]|left|right|top|bottom|upper|lower|cent(?:er|re))\)\s/iu;
const PLOT_LABEL = /\p{L}{2,}[^\p{L}\p{N}]+\p{L}{2,}/u;
const PLOT_TICK = /^[+−-]?(?:\d{1,3}(?:[.,]\d{1,3})?|[.,]\d{1,3})$/u;
const CAPTION_RUN_GAP = 0.85;

interface RecoveredCaption {
  lines: TextLine[];
  artwork: TextLine[];
}

/** Recover caption rows only when a repeated plot label overlaps caption ink in another font. */
export function separateCaptionArtwork(lines: readonly TextLine[]): {
  remaining: readonly TextLine[];
  recovered: RecoveredCaption[];
} {
  const anchors = lines.filter((line) => FIGURE_CAPTION.test(line.text) && line.pieces.length > 1);
  if (anchors.length === 0) return { remaining: lines, recovered: [] };

  const pieces = lines.flatMap((line) => line.pieces);
  const sourceLines = new Map(
    lines.flatMap((line) => line.pieces.map((piece) => [piece, line] as const)),
  );
  const used = new Set<TextPiece>();
  const recovered: RecoveredCaption[] = [];
  for (const anchor of anchors) {
    if (anchor.pieces.some((piece) => used.has(piece))) continue;
    const caption = recoverCaption(
      anchor,
      pieces.filter((piece) => !used.has(piece)),
      sourceLines,
    );
    if (!caption) continue;
    recovered.push(caption);
    for (const line of [...caption.lines, ...caption.artwork]) {
      for (const piece of line.pieces) used.add(piece);
    }
  }
  if (used.size === 0) return { remaining: lines, recovered };

  const remaining = lines.flatMap((line) => {
    const rest = line.pieces.filter((piece) => !used.has(piece));
    if (rest.length === line.pieces.length) return [line];
    return rest.length > 0 ? [lineFrom(rest)] : [];
  });
  return { remaining, recovered };
}

function recoverCaption(
  anchor: TextLine,
  pieces: readonly TextPiece[],
  sourceLines: ReadonlyMap<TextPiece, TextLine>,
): RecoveredCaption | null {
  // The prose run is usually longer than the caption number and the overlapping plot labels.
  const prose = anchor.pieces
    .filter((piece) => !piece.math && piece.displayed === 0)
    .reduce<TextPiece | undefined>(
      (longest, piece) => (!longest || piece.text.length > longest.text.length ? piece : longest),
      undefined,
    );
  if (!prose || prose.text.length < 28 || prose.size <= 0) return null;

  const em = prose.size;
  const left = anchor.box.x;
  const nearby = pieces.filter(
    (piece) =>
      piece.displayed === 0 &&
      piece.box.x >= left - em * 0.2 &&
      piece.baseline >= prose.baseline - em * 0.55 &&
      piece.baseline <= prose.baseline + em * 20,
  );
  const firstRow = nearby
    .filter(
      (piece) =>
        Math.abs(piece.baseline - prose.baseline) <= em * 0.12 &&
        Math.abs(piece.size - em) <= em * 0.25,
    )
    .sort((a, b) => a.box.x - b.box.x);
  const provisionalRight = captionRowRight(prose, firstRow);
  const provisional = nearby.filter((piece) => boxRight(piece.box) <= provisionalRight + em * 0.2);
  const labelFonts = repeatedPlotFonts(provisional, prose);
  if (labelFonts.size === 0) return null;

  // A plot run may have bridged a gap to the next column in the provisional row.
  const provisionalBody = provisional.filter((piece) => piece.fontName === prose.fontName);
  const bodyRows = groupByBaseline(provisionalBody.map((piece) => lineFrom([piece]))).map((row) =>
    row.toSorted((left, right) => left.box.x - right.box.x),
  );
  // A confirmed plot font can also be used for inline caption text. Use positional
  // evidence for each run, and do not use inferred ticks to corroborate other ticks.
  const overlappingArtwork = provisional.filter(
    (piece) =>
      labelFonts.has(piece.fontName) && bodyRows.some((row) => overlapsCaptionRow(piece, row, em)),
  );
  const artworkRuns = new Set(overlappingArtwork);
  for (const piece of provisional) {
    if (
      !artworkRuns.has(piece) &&
      labelFonts.has(piece.fontName) &&
      PLOT_TICK.test(piece.text.trim()) &&
      sitsBetweenPlotRuns(piece, overlappingArtwork, em) &&
      bodyRows.some((row) => sitsInCaptionGap(piece, row, em))
    ) {
      artworkRuns.add(piece);
    }
  }
  const firstCaptionRuns = firstRow.filter((piece) => !artworkRuns.has(piece));
  const right = captionRowRight(prose, firstCaptionRuns);
  const inCaption = provisional.filter((piece) => boxRight(piece.box) <= right + em * 0.2);
  if (right < provisionalRight && repeatedPlotFonts(inCaption, prose).size !== labelFonts.size) {
    return null;
  }
  const captionRuns = inCaption.filter((piece) => !artworkRuns.has(piece));
  const plotRuns = inCaption.filter((piece) => artworkRuns.has(piece));
  const bodyRuns = inCaption.filter((piece) => piece.fontName === prose.fontName);
  const [number, captionStart] = firstCaptionRuns;
  const numberText = number?.text.trim();
  const hangingLeft =
    numberText &&
    FIGURE_CAPTION.exec(numberText)?.[0] === numberText &&
    captionStart &&
    captionStart.box.x > left + em * 0.5
      ? captionStart.box.x
      : left;
  const atHangingIndent = (x: number): boolean =>
    hangingLeft !== left && Math.abs(x - hangingLeft) <= em * 0.2;
  const leftStarts = captionRuns.filter(
    (piece) =>
      (Math.abs(piece.box.x - left) <= em * 0.2 || atHangingIndent(piece.box.x)) &&
      (piece.math || Math.abs(piece.size - em) <= em * 0.25),
  );

  const rows: TextLine[] = [];
  let baseline = prose.baseline;
  while (true) {
    const rowPieces = captionRuns.filter(
      (piece) => Math.abs(piece.baseline - baseline) <= em * 0.12,
    );
    // Extraction can group a raised or lowered script with the caption even in a text font.
    for (const piece of captionRuns) {
      if (
        Math.abs(piece.baseline - baseline) > em * 0.12 &&
        Math.abs(piece.baseline - baseline) <= em * (piece.math ? 0.35 : 0.5) &&
        rowPieces.some((run) => {
          if (!piece.math) {
            const offset = piece.box.x - boxRight(run.box);
            return (
              piece.size <= run.size * 0.85 &&
              /^[\p{L}\p{N}′+−-]{1,3}$/u.test(piece.text.trim()) &&
              sourceLines.get(piece) === sourceLines.get(run) &&
              offset >= -em * 0.2 &&
              offset <= em * 0.25
            );
          }
          const gap =
            Math.max(piece.box.x, run.box.x) - Math.min(boxRight(piece.box), boxRight(run.box));
          return gap >= -em * 0.2 && gap <= em * 0.35;
        })
      )
        rowPieces.push(piece);
    }
    const row = lineFrom(rowPieces.sort((a, b) => a.box.x - b.box.x));
    const previous = rows.at(-1);
    if (previous ? NEXT_SECTION.test(row.text) : !FIGURE_CAPTION.test(row.text)) break;
    if (previous && SENTENCE_END.test(previous.text) && !PANEL_START.test(row.text)) {
      // Body text can share the caption's baseline interval. After a complete sentence,
      // look for evidence that the new row still belongs to the figure.
      const overlapsPlot = plotRuns.some((piece) =>
        rowPieces.some((run) => overlapsCaptionRun(piece, run, em)),
      );
      const beforeLargerBody =
        rowPieces.some(
          (run) => run.fontName === prose.fontName && Math.abs(run.size - em) <= em * 0.1,
        ) && startsLargerTextBelow(nearby, baseline, left, em);
      // Leave an ambiguous row to normal layout and translation so it can still be painted
      // without incorporating a possible body paragraph into the figure caption.
      if (!atHangingIndent(row.box.x) && !overlapsPlot && !beforeLargerBody) break;
    }
    rows.push(row);

    if (SENTENCE_END.test(row.text) && boxRight(row.box) - left < (right - left) * 0.85) break;
    let next = Infinity;
    for (const run of bodyRuns) {
      const gap = run.baseline - baseline;
      if (
        gap >= em * 0.65 &&
        gap <= em * 1.6 &&
        leftStarts.some((start) => {
          const offset = Math.abs(start.baseline - run.baseline);
          if (offset <= em * 0.12) return true;
          return (
            start.math &&
            offset <= em * 0.35 &&
            Math.abs(run.box.x - boxRight(start.box)) <= em * 0.35
          );
        })
      ) {
        next = Math.min(next, run.baseline);
      }
    }
    if (!Number.isFinite(next)) break;
    baseline = next;
  }
  const last = rows.at(-1);
  if (!last || !SENTENCE_END.test(last.text)) return null;

  // Keep each plot run as original artwork so it cannot rejoin another translated block.
  const artwork = plotRuns
    .filter((piece) => rows.some((row) => Math.abs(piece.baseline - row.baseline) <= em * 0.55))
    .map((piece) => lineFrom([piece]));
  return { lines: rows, artwork };
}

function startsLargerTextBelow(
  pieces: readonly TextPiece[],
  baseline: number,
  left: number,
  em: number,
): boolean {
  const larger = pieces.filter(
    (piece) =>
      Math.abs(piece.box.x - left) <= em * 0.2 &&
      piece.size >= em * 1.15 &&
      !piece.math &&
      piece.text.trim().length >= 28,
  );
  return larger.some((piece) => {
    const gap = piece.baseline - baseline;
    return (
      gap >= em &&
      gap <= em * 2.4 &&
      larger.some((next) => {
        const step = next.baseline - piece.baseline;
        return (
          step >= piece.size * 0.9 &&
          step <= piece.size * 1.6 &&
          next.fontName === piece.fontName &&
          Math.abs(next.size - piece.size) <= em * 0.1
        );
      })
    );
  });
}

/** Bound the caption by its uninterrupted first row, even beside another column. */
function captionRowRight(prose: TextPiece, firstRow: readonly TextPiece[]): number {
  let right = boxRight(prose.box);
  for (const piece of firstRow) {
    if (piece.box.x > right + prose.size * CAPTION_RUN_GAP) break;
    right = Math.max(right, boxRight(piece.box));
  }
  return right;
}

function repeatedPlotFonts(pieces: readonly TextPiece[], prose: TextPiece): Set<string> {
  const bodyRuns = pieces.filter((piece) => piece.fontName === prose.fontName);
  const labels = new Map<string, TextPiece[]>();
  for (const piece of pieces) {
    if (
      piece.fontName === prose.fontName ||
      piece.math ||
      // Require evidence near the caption opening before separating artwork.
      piece.baseline > prose.baseline + prose.size * 1.6 ||
      !PLOT_LABEL.test(piece.text) ||
      !bodyRuns.some((run) => overlapsCaptionRun(piece, run, prose.size))
    )
      continue;
    const label = piece.text.trim().replace(/\s+/gu, ' ');
    const occurrences = labels.get(label) ?? [];
    occurrences.push(piece);
    labels.set(label, occurrences);
  }
  const fonts = new Set<string>();
  for (const copies of labels.values()) {
    if (copies.length < 2) continue;
    for (const piece of copies) fonts.add(piece.fontName);
  }
  return fonts;
}

function sitsBetweenPlotRuns(
  piece: TextPiece,
  overlappingArtwork: readonly TextPiece[],
  em: number,
): boolean {
  const aligned = overlappingArtwork.filter(
    (run) =>
      run.fontName === piece.fontName &&
      Math.abs(run.baseline - piece.baseline) <= em * 0.12 &&
      Math.abs(run.size - piece.size) <= em * 0.25,
  );
  return (
    aligned.some((run) => boxRight(run.box) <= piece.box.x) &&
    aligned.some((run) => run.box.x >= boxRight(piece.box))
  );
}

function sitsInCaptionGap(piece: TextPiece, row: readonly TextLine[], em: number): boolean {
  let left = -Infinity;
  const right = boxRight(piece.box);
  for (const run of row) {
    if (Math.abs(run.baseline - piece.baseline) > em * 0.55) continue;
    if (run.box.x >= right) return run.box.x - left <= em * CAPTION_RUN_GAP;
    const end = boxRight(run.box);
    if (end > piece.box.x) return false;
    left = Math.max(left, end);
  }
  return false;
}

function overlapsCaptionRow(piece: TextPiece, row: readonly TextLine[], em: number): boolean {
  const right = boxRight(piece.box);
  let covered = 0;
  let end = piece.box.x;
  for (const run of row) {
    if (Math.abs(piece.baseline - run.baseline) > em * 0.55) continue;
    const start = Math.max(end, run.box.x);
    const stop = Math.min(right, boxRight(run.box));
    if (stop <= start) continue;
    covered += stop - start;
    if (covered >= piece.box.width * 0.5) return true;
    end = stop;
  }
  return false;
}

function overlapsCaptionRun(piece: TextPiece, run: TextPiece, em: number): boolean {
  const overlap =
    Math.min(boxRight(piece.box), boxRight(run.box)) - Math.max(piece.box.x, run.box.x);
  return (
    overlap > 0 &&
    overlap >= piece.box.width * 0.75 &&
    Math.abs(piece.baseline - run.baseline) <= em * 0.55
  );
}
