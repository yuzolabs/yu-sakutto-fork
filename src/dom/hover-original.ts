import { segmentSourceText } from '@/shared/source-break-marks';
import { shouldPreserveNewlines } from './x-post';

/**
 * One line of a line-by-line block's source that goes to the model as a request of its
 * own, with the exact break bytes that end it. The bytes of the blank lines after it are
 * part of its break, so joining every line's text and break puts the layout back.
 */
export interface SourceRequestLine {
  text: string;
  lineBreak: string;
}

/**
 * Whether a block is translated line by line: the page paints its newlines as line breaks
 * (X post copy, a prose `<pre>`) and its source has more than one line. Each non-blank line
 * is then a request of its own, so the model cannot glue the lines into one paragraph.
 */
export function translatesLineByLine(block: Element, source: string): boolean {
  return shouldPreserveNewlines(block) && source.includes('\n');
}

/**
 * Splits the source of a line-by-line block into its translation requests, one per
 * non-blank line. The hover tooltip counts the lines of the same block with this split, so
 * the requests and the tooltip always agree on which line is which.
 */
export function splitSourceRequestLines(source: string): SourceRequestLine[] {
  const lines: SourceRequestLine[] = [];
  for (const line of segmentSourceText(source)) {
    if (line.text.trim().length === 0) {
      // A blank line is not a request: its bytes stay with the break of the line before
      // it. Attaching them to the next line's break instead moves the empty row and,
      // in replace mode, glues the first two translated lines together.
      const previous = lines.at(-1);
      if (previous) previous.lineBreak += line.lineBreak;
      continue;
    }
    lines.push({ text: line.text, lineBreak: line.lineBreak });
  }
  return lines;
}
