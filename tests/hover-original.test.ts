// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import {
  caretAtViewportPoint,
  caretInFocusedElement,
  chooseHoverOriginal,
  hoverOriginalLines,
  paintedTextNodes,
  splitSourceRequestLines,
  translatedLineAtCaret,
  translatesLineByLine,
} from '@/dom/hover-original';
import { rejoinSourceSegments } from '@/shared/source-break-marks';

afterEach(() => {
  document.body.innerHTML = '';
  Reflect.deleteProperty(document, 'caretPositionFromPoint');
  Reflect.deleteProperty(document, 'caretRangeFromPoint');
});

function element(selector: string): Element {
  const found = document.querySelector(selector);
  if (!found) throw new Error(`missing ${selector}`);
  return found;
}

function textOf(selector: string): Text {
  const node = element(selector).firstChild;
  if (!(node instanceof Text)) throw new Error(`missing text in ${selector}`);
  return node;
}

/**
 * A translated X post as replace mode paints it: the lines share the span's one text node
 * with the source's own newlines, and the hashtag on the last line is a link of its own.
 */
function paintedPost(): { post: Element; span: Text; tag: Text } {
  document.body.innerHTML =
    '<div id="post"><span id="lines">訳:Shipping today.\n\n訳:Thanks to all testers.\n</span>' +
    '<a id="tag" href="/hashtag/release">訳:#release</a></div>' +
    '<p id="outside">Outside the post.</p>';
  return { post: element('#post'), span: textOf('#lines'), tag: textOf('#tag') };
}

describe('line-by-line source requests', () => {
  it('sends one request per non-blank line and keeps blank lines in the break before them', () => {
    const source = 'Shipping today.\n\nThanks to all testers.\nSee you next week.';

    expect(splitSourceRequestLines(source)).toEqual([
      { text: 'Shipping today.', lineBreak: '\n\n' },
      { text: 'Thanks to all testers.', lineBreak: '\n' },
      { text: 'See you next week.', lineBreak: '' },
    ]);
  });

  it('puts the source back byte for byte, CRLF and trailing blank lines included', () => {
    const source = 'First line.\r\n\r\nSecond line.\rThird line.\n\n';
    const lines = splitSourceRequestLines(source);

    expect(lines.map((line) => line.text)).toEqual(['First line.', 'Second line.', 'Third line.']);
    expect(rejoinSourceSegments(lines)).toBe(source);
  });

  it('keeps placeholder tags on the line that holds them', () => {
    // X keeps the text of a post in an inline span, so its tags open on the first line and
    // close on a later one. A line with only a tag still holds characters and is a request.
    const source = '<i1>\nLaunch notes\n\n</i1><i2>#one</i2><i3>#two</i3>';

    expect(splitSourceRequestLines(source).map((line) => line.text)).toEqual([
      '<i1>',
      'Launch notes',
      '</i1><i2>#one</i2><i3>#two</i3>',
    ]);
  });

  it('drops blank lines before the first line of text', () => {
    expect(splitSourceRequestLines('\n \nOnly line.')).toEqual([
      { text: 'Only line.', lineBreak: '' },
    ]);
  });

  it('translates line by line only where the page paints newlines and the source has one', () => {
    document.body.innerHTML = `
      <article><div id="logged" data-testid="tweetText" lang="en" class="r-whitespace-pre-wrap">Line one.\nLine two.</div></article>
      <div class="message"><div class="text"><pre id="comment">Line one.\nLine two.</pre></div></div>
      <p id="paragraph">Line one.<br>Line two.</p>
    `;
    const logged = document.querySelector('#logged');
    const comment = document.querySelector('#comment');
    const paragraph = document.querySelector('#paragraph');
    if (!logged || !comment || !paragraph) throw new Error('missing blocks');

    expect(translatesLineByLine(logged, 'Line one.\nLine two.')).toBe(true);
    expect(translatesLineByLine(comment, 'Line one.\nLine two.')).toBe(true);
    expect(translatesLineByLine(logged, 'Line one. Line two.')).toBe(false);
    expect(translatesLineByLine(paragraph, 'Line one.\nLine two.')).toBe(false);
  });
});

describe('hover original lines', () => {
  it('lists the non-blank source lines without their placeholder tags', () => {
    expect(
      hoverOriginalLines('<i1>Shipping today.\n\nThanks to all testers.\n</i1><i2>#release</i2>'),
    ).toEqual(['Shipping today.', 'Thanks to all testers.', '#release']);
  });

  it('skips a line that holds only a tag, as it paints no text', () => {
    // The lone newline span between the hashtags is not in the source, so both hashtags
    // sit on one source line.
    expect(hoverOriginalLines('<i1>\nLaunch notes\n\n</i1><i2>#one</i2><i3>#two</i3>')).toEqual([
      'Launch notes',
      '#one#two',
    ]);
  });
});

describe('translated line at a caret', () => {
  it('counts the lines that hold text up to the caret', () => {
    const { post, span, tag } = paintedPost();
    const nodes = [span, tag];

    expect(translatedLineAtCaret(post, nodes, { node: span, offset: 0 })).toEqual({
      line: 0,
      lines: 3,
    });
    expect(
      translatedLineAtCaret(post, nodes, { node: span, offset: span.data.indexOf('Thanks') }),
    ).toEqual({ line: 1, lines: 3 });
    expect(translatedLineAtCaret(post, nodes, { node: tag, offset: 3 })).toEqual({
      line: 2,
      lines: 3,
    });
  });

  it('puts the end of a line on that line and a blank line on the next one', () => {
    const { post, span, tag } = paintedPost();
    const nodes = [span, tag];
    const firstEnd = span.data.indexOf('\n');

    expect(translatedLineAtCaret(post, nodes, { node: span, offset: firstEnd })?.line).toBe(0);
    // Just after the first newline: the caret is on the blank line between the paragraphs.
    expect(translatedLineAtCaret(post, nodes, { node: span, offset: firstEnd + 1 })?.line).toBe(1);
    // After the span's last newline, the caret is at the start of the hashtag line.
    expect(translatedLineAtCaret(post, nodes, { node: span, offset: span.data.length })?.line).toBe(
      2,
    );
  });

  it('finds the line of a caret between elements from the painted text before it', () => {
    const { post, span, tag } = paintedPost();

    expect(translatedLineAtCaret(post, [span, tag], { node: element('#tag'), offset: 0 })).toEqual({
      line: 2,
      lines: 3,
    });
  });

  it('leaves a newline-only span between hashtag lines out of the count', () => {
    document.body.innerHTML =
      '<div id="post"><span id="lines">\n訳:Launch notes\n\n</span><a id="one" href="/hashtag/one">訳:#one</a>' +
      '<span id="gap">\n</span><a id="two" href="/hashtag/two">訳:#two</a></div>';
    const post = element('#post');
    const nodes = [textOf('#lines'), textOf('#one'), textOf('#two')];

    expect(translatedLineAtCaret(post, nodes, { node: textOf('#two'), offset: 2 })).toEqual({
      line: 1,
      lines: 2,
    });
    expect(translatedLineAtCaret(post, nodes, { node: textOf('#gap'), offset: 0 })).toEqual({
      line: 1,
      lines: 2,
    });
  });

  it('finds nothing for a caret outside the block or past the end of its node', () => {
    const { post, span, tag } = paintedPost();

    expect(
      translatedLineAtCaret(post, [span, tag], { node: textOf('#outside'), offset: 0 }),
    ).toBeNull();
    expect(
      translatedLineAtCaret(post, [span, tag], { node: span, offset: span.data.length + 5 }),
    ).toBeNull();
  });
});

describe('painted text nodes', () => {
  it('puts the nodes in document order and drops duplicates', () => {
    const { post, span, tag } = paintedPost();

    expect(paintedTextNodes(post, [tag, span, tag])).toEqual([span, tag]);
  });

  it('gives up when the page has taken a node out of the block', () => {
    const { post, span, tag } = paintedPost();
    element('#tag').remove();

    expect(paintedTextNodes(post, [span, tag])).toBeNull();
  });
});

describe('caret in a focused element', () => {
  it('starts at the first character of painted text inside the element', () => {
    document.body.innerHTML =
      '<div id="post"><span id="lines">訳:First line.\n</span><a id="tag" href="/hashtag/one"> 訳:#one</a></div>';
    const nodes = [textOf('#lines'), textOf('#tag')];

    expect(caretInFocusedElement(element('#tag'), nodes)).toEqual({
      node: textOf('#tag'),
      offset: 1,
    });
  });

  it('finds nothing in an element without painted text', () => {
    document.body.innerHTML =
      '<div id="post"><span id="lines">訳:Line.</span><a id="empty"></a></div>';

    expect(caretInFocusedElement(element('#empty'), [textOf('#lines')])).toBeNull();
  });
});

describe('choosing the hover original', () => {
  const lines = ['Shipping today.', 'Thanks to all testers.', '#release'];
  const whole = 'Shipping today.\n\nThanks to all testers.\n#release';

  it('shows the source line paired with the translated line', () => {
    expect(chooseHoverOriginal(lines, { line: 1, lines: 3 }, whole)).toEqual({
      text: 'Thanks to all testers.',
      line: 1,
    });
  });

  it('shows the whole original when the painted lines do not pair with the source', () => {
    // An empty answer or a plain-text rewrite leaves the translation with other lines.
    expect(chooseHoverOriginal(lines, { line: 1, lines: 2 }, whole)).toEqual({
      text: whole,
      line: null,
    });
    expect(chooseHoverOriginal(lines, { line: 3, lines: 3 }, whole)).toEqual({
      text: whole,
      line: null,
    });
    expect(chooseHoverOriginal(lines, null, whole)).toEqual({ text: whole, line: null });
    expect(chooseHoverOriginal(['Only line.'], { line: 0, lines: 1 }, 'Only line.')).toEqual({
      text: 'Only line.',
      line: null,
    });
  });
});

describe('caret at a viewport point', () => {
  it('reads caretPositionFromPoint', () => {
    const { post, span } = paintedPost();
    Object.defineProperty(document, 'caretPositionFromPoint', {
      configurable: true,
      value: (x: number, y: number) => ({ offsetNode: span, offset: x + y }),
    });

    expect(caretAtViewportPoint(post, 2, 3)).toEqual({ node: span, offset: 5 });
  });

  it('falls back to caretRangeFromPoint in Chrome before 128', () => {
    const { post, tag } = paintedPost();
    Object.defineProperty(document, 'caretRangeFromPoint', {
      configurable: true,
      value: () => {
        const range = document.createRange();
        range.setStart(tag, 2);
        return range;
      },
    });

    expect(caretAtViewportPoint(post, 10, 10)).toEqual({ node: tag, offset: 2 });
  });

  it('finds nothing without a caret hit test', () => {
    const { post } = paintedPost();

    expect(caretAtViewportPoint(post, 10, 10)).toBeNull();
  });
});
