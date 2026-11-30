// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { splitSourceRequestLines, translatesLineByLine } from '@/dom/hover-original';
import { rejoinSourceSegments } from '@/shared/source-break-marks';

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
