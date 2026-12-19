import type { ScriptPosition } from '@/shared/scripts';

export interface InlineScriptRange {
  start: number;
  end: number;
  position: ScriptPosition;
  stacked?: true;
}

interface InlineScriptRun {
  text: string;
  script?: InlineScriptRange;
}

export const SCRIPT_SCALE = 0.7;
export const SCRIPT_OFFSETS = { super: -0.32, sub: 0.18 } as const;
export const RTL_SCRIPT_TARGETS: ReadonlySet<string> = new Set(['ar', 'fa', 'he', 'ur']);

/** Shared with the bitmap export, which reads the same cover elements the reader paints. */
export const paintedScriptLines = new WeakMap<HTMLElement, InlineScriptRun[][]>();

/** The fitter treats a base plus its indices as one glyph and measures its ordinary text. */
export function inlineScriptAtoms(text: string, scripts: readonly InlineScriptRange[]) {
  const spans: { start: number; end: number }[] = [];
  for (const script of scripts) {
    const base = /\S\s*$/u.exec(text.slice(0, script.start));
    if (!base) continue;
    const previous = spans.at(-1);
    if (previous && base.index < previous.end) previous.end = script.end;
    else spans.push({ start: base.index, end: script.end });
  }
  const values = new Map<string, string>();
  const occupied = new Set(text);
  let nextCode = 0xe000;
  let cursor = 0;
  let fitted = '';
  for (const span of spans) {
    while (occupied.has(String.fromCharCode(nextCode))) nextCode++;
    if (nextCode > 0xf8ff) return null;
    const token = String.fromCharCode(nextCode++);
    values.set(token, text.slice(span.start, span.end));
    fitted += text.slice(cursor, span.start) + token;
    cursor = span.end;
  }
  return {
    text: fitted + text.slice(cursor),
    expand: (line: string) => line.replace(/[\ue000-\uf8ff]/gu, (char) => values.get(char) ?? char),
  };
}

/** Maps the source offsets back to wrapped text after the fitter trims spaces at line breaks. */
export function wrapScriptRuns(
  text: string,
  lines: readonly string[],
  scripts: readonly InlineScriptRange[],
): InlineScriptRun[][] | null {
  let cursor = 0;
  let scriptIndex = 0;
  const result: InlineScriptRun[][] = [];
  for (const line of lines) {
    const runs: InlineScriptRun[] = [];
    for (const glyph of line) {
      let script: InlineScriptRange | undefined;
      const space = /\s/u.test(glyph);
      if (!space) {
        while (/\s/u.test(text[cursor] ?? '')) cursor += 1;
        if (!text.startsWith(glyph, cursor)) return null;
      }
      if (!space || /\s/u.test(text[cursor] ?? '')) {
        while ((scripts[scriptIndex]?.end ?? Infinity) <= cursor) scriptIndex += 1;
        const next = scripts[scriptIndex];
        if (next && next.start <= cursor) script = next;
        cursor += glyph.length;
      }
      const previous = runs.at(-1);
      if (previous && previous.script === script) previous.text += glyph;
      else runs.push(script ? { text: glyph, script } : { text: glyph });
    }
    result.push(runs);
  }
  return result;
}

/** An adjacent upper and lower index can occupy the same horizontal space. */
export function groupScriptRuns(runs: readonly InlineScriptRun[]): InlineScriptRun[][] {
  const groups: InlineScriptRun[][] = [];
  for (const run of runs) {
    const previous = groups.at(-1);
    if (
      run.script?.stacked &&
      previous?.length === 1 &&
      previous[0]?.script?.end === run.script.start
    ) {
      previous.push(run);
    } else {
      groups.push([run]);
    }
  }
  return groups;
}

function scriptElement(run: InlineScriptRun): HTMLElement {
  const position = run.script!.position;
  const element = document.createElement(position === 'super' ? 'sup' : 'sub');
  element.textContent = run.text;
  element.style.fontSize = `${SCRIPT_SCALE}em`;
  element.style.lineHeight = '0';
  element.style.verticalAlign = 'baseline';
  element.style.position = 'relative';
  element.style.top = `${SCRIPT_OFFSETS[position] / SCRIPT_SCALE}em`;
  return element;
}

export function scriptLineNodes(runs: readonly InlineScriptRun[]): Node[] {
  return groupScriptRuns(runs).map(([first, second]) => {
    if (!first!.script) return document.createTextNode(first!.text);
    const start = scriptElement(first!);
    if (!second) return start;
    const stack = document.createElement('span');
    stack.style.display = 'inline-grid';
    start.style.gridArea = '1 / 1';
    const end = scriptElement(second);
    end.style.gridArea = '1 / 1';
    stack.append(start, end);
    return stack;
  });
}
