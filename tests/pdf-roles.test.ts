import { describe, expect, it } from 'vitest';
import { traitsOfName } from '@/pdf/fonts';
import { groupLines } from '@/pdf/lines';
import { isEquation, isTick, layoutPage } from '@/pdf/layout';
import { isImageOnlyPage } from '@/pdf/extract';
import { piece } from './support/pdf-pieces';

describe('equation detection beyond Computer Modern', () => {
  it('recognises MathJax and Times-style math faces as math', () => {
    for (const name of [
      'MJXTEX-I',
      'ABCDEF+MathJax_Math-Italic',
      'ABCDEF+NTXMI10',
      'ABCDEF+Symbol',
      'ABCDEF+MTExtra',
    ]) {
      expect(traitsOfName(name).math, name).toBe(true);
    }
    expect(traitsOfName('ABCDEF+TimesNewRomanPS-ItalicMT').math).toBe(false);
    expect(traitsOfName('CBRNUA+CMR10').math).toBe(false);
  });

  it('treats an indented operator line without a math face as a display equation', () => {
    const lines = groupLines([
      piece('The update is then written as', 49, 100, 200),
      piece('S = (I − β)S', 150, 130, 72, { italic: true }),
      piece('Here the loss is summed over the sequence.', 49, 160, 400),
    ]);
    expect(
      isEquation(
        lines.filter((line) => line.text.includes('=')),
        49,
      ),
    ).toBe(true);
    const layout = layoutPage(lines);
    expect(layout.skipped.some((block) => block.role === 'equation')).toBe(true);
    expect(layout.blocks.some((block) => block.text.includes('S = (I'))).toBe(false);
    expect(layout.blocks.some((block) => block.text.includes('loss is summed'))).toBe(true);
  });
});

describe('figure labels versus ticks', () => {
  it('keeps a caption even when the drawing’s box covers the line under it', () => {
    const lines = groupLines([
      piece('Router', 150, 300, 40),
      piece('Figure 2. Routing of tokens to experts.', 49, 380, 220),
    ]);
    const figures = { images: [{ x: 40, y: 260, width: 320, height: 140 }] };
    const layout = layoutPage(lines, figures);
    const caption = layout.blocks.find((block) => block.text.startsWith('Figure 2'));
    expect(caption?.role).toBe('caption');
  });

  it('keeps even a full sentence inside a figure as a figure-label, never prose', () => {
    const lines = groupLines([
      piece('A pipeline that scores each module before it is shown.', 49, 80, 280),
      piece(
        'This sentence is drawn inside the diagram and must not be painted over.',
        90,
        240,
        220,
      ),
    ]);
    const figures = { images: [{ x: 70, y: 180, width: 260, height: 160 }] };
    const layout = layoutPage(lines, figures);
    expect(layout.blocks.some((block) => block.text.includes('drawn inside the diagram'))).toBe(
      false,
    );
    expect(
      layout.skipped.some(
        (block) => block.text.includes('drawn inside the diagram') && block.role === 'figure-label',
      ),
    ).toBe(true);
  });

  it('marks only the lines inside a straddling run as figure labels', () => {
    const lines = groupLines([
      piece('The opening sentence of this paragraph is outside the drawing.', 49, 100, 320),
      piece('The middle line is drawn inside the diagram and must stay there.', 49, 112, 320),
      piece('The closing line is also part of the diagram artwork.', 49, 124, 320),
    ]);
    const figures = { images: [{ x: 40, y: 101, width: 360, height: 30 }] };
    const layout = layoutPage(lines, figures);
    expect(
      layout.blocks.some(
        (block) =>
          block.role === 'prose' && block.text.includes('opening sentence of this paragraph'),
      ),
    ).toBe(true);
    expect(layout.blocks.some((block) => block.text.includes('middle line'))).toBe(false);
    expect(
      layout.skipped.some(
        (block) => block.role === 'figure-label' && block.text.includes('middle line'),
      ),
    ).toBe(true);
  });

  it('leaves a diagram node untranslated so it cannot overflow the box beside it', () => {
    const lines = groupLines([
      piece('The model routes each token to two of its experts', 49, 600, 250),
      piece('Encoder', 150, 300, 40),
      piece('0.5', 190, 340, 16),
      piece('k', 300, 340, 8),
    ]);
    const figures = { images: [{ x: 120, y: 270, width: 300, height: 120 }] };
    const layout = layoutPage(lines, figures);
    const texts = layout.blocks.map((block) => block.text);
    expect(texts).toContain('The model routes each token to two of its experts');
    expect(texts).not.toContain('Encoder');
    expect(texts.some((text) => text === '0.5')).toBe(false);
    expect(
      layout.skipped.some((block) => block.text === 'Encoder' && block.role === 'figure-label'),
    ).toBe(true);
    expect(
      layout.skipped.some((block) => block.text === '0.5' && block.role === 'figure-label'),
    ).toBe(true);
  });

  it('leaves tight flowchart labels and table-in-figure numbers on the drawing', () => {
    const lines = groupLines([
      piece('A pipeline that scores each module before it is shown.', 49, 80, 280),
      piece('LOC', 90, 220, 24),
      piece('3', 200, 250, 8),
      piece('Evaluation by LLM', 90, 290, 90),
      piece('m1', 90, 400, 16),
      piece('m2', 200, 430, 16),
    ]);
    const figures = { images: [{ x: 70, y: 180, width: 260, height: 260 }] };
    const layout = layoutPage(lines, figures);
    expect(
      layout.skipped.some((block) => block.text === 'LOC' && block.role === 'figure-label'),
    ).toBe(true);
    expect(
      layout.skipped.some(
        (block) => block.text === 'Evaluation by LLM' && block.role === 'figure-label',
      ),
    ).toBe(true);
    expect(
      layout.skipped.some((block) => block.text === 'm1' && block.role === 'figure-label'),
    ).toBe(true);
    expect(layout.blocks.some((block) => block.text === 'LOC')).toBe(false);
    expect(layout.blocks.some((block) => block.text === 'Evaluation by LLM')).toBe(false);
    expect(layout.blocks.some((block) => block.text.includes('pipeline that scores'))).toBe(true);
  });

  it('leaves a tiny diagram word untranslated because the type would be unreadable', () => {
    const lines = groupLines([
      piece('The recent advances on transformer-based models', 49, 100, 252),
      piece('Summarization', 76, 300, 29, { em: 4 }),
    ]);
    const layout = layoutPage(lines);
    expect(layout.blocks.some((block) => block.text.includes('Summarization'))).toBe(false);
  });
});

describe('isTick', () => {
  it('accepts numbers, units and single letters, and rejects words', () => {
    expect(isTick('0.5')).toBe(true);
    expect(isTick('10^2')).toBe(true);
    expect(isTick('k')).toBe(true);
    expect(isTick('Encoder')).toBe(false);
    expect(isTick('Training loss')).toBe(false);
  });
});

describe('code, furniture, and image-only pages', () => {
  it('leaves a monospaced listing untranslated', () => {
    const lines = groupLines([
      piece('for block in page:', 60, 200, 140, { family: 'monospace', em: 8 }),
      piece('    emit(translate(block))', 60, 212, 160, { family: 'monospace', em: 8 }),
      piece('A paragraph that follows the listing continues in the body face.', 49, 240, 400),
    ]);
    const layout = layoutPage(lines);
    expect(layout.skipped.some((block) => block.role === 'code')).toBe(true);
    expect(layout.blocks.some((block) => block.text.includes('for block'))).toBe(false);
    expect(layout.blocks.some((block) => block.text.includes('paragraph that follows'))).toBe(true);
  });

  it('keeps a wrapped body-face pseudocode listing entirely untranslated', () => {
    const lines = groupLines([
      piece('benchUnits = modules for the benchmark;', 80, 200, 220),
      piece('for each (m : benchUnits) {', 80, 214, 180),
      piece('unitRank = the readability of m by a', 80, 228, 210),
      piece('helperRef;', 80, 242, 70),
      piece('scoreValue = mockScorer.predict(m);', 80, 256, 240),
      piece('}', 80, 270, 10),
      piece('The listing is the procedure a reader follows on each module.', 49, 310, 400),
    ]);
    const layout = layoutPage(lines);
    const code = layout.skipped.filter((block) => block.role === 'code');
    expect(code.length).toBeGreaterThan(0);
    const joined = code.map((block) => block.text).join(' ');
    expect(joined).toContain('benchUnits');
    expect(joined).toContain('helperRef;');
    expect(joined).toContain('scoreValue');
    expect(layout.blocks.some((block) => /\bhelperRef;?\b/u.test(block.text))).toBe(false);
    expect(layout.blocks.some((block) => block.text.includes('scoreValue'))).toBe(false);
    expect(layout.blocks.some((block) => block.text.includes('listing is the procedure'))).toBe(
      true,
    );
  });

  it('leaves the original left-aligned, unnumbered example eligible for translation', () => {
    const source = [
      'Input: the list of candidate partitions and the result size',
      'Output: the nearest neighbors found in the candidate partitions',
      ...Array<string>(10).fill(
        'Read the stored entries and keep the candidates that match the query.',
      ),
      'for each candidate remaining in the partition do',
      'Add the selected entry to the result list.',
    ];
    const lines = groupLines(source.map((text, i) => piece(text, 56, 100 + i * 12, 320)));
    const layout = layoutPage(lines, undefined, { width: 612, height: 792, index: 7 });

    // The stricter pseudocode rule requires at least ten consecutive numbered rows.
    // This unnumbered example stays eligible for translation, including its final two lines.
    expect(layout.skipped.some((block) => block.role === 'code')).toBe(false);
    expect(layout.blocks.map((block) => block.text).join(' ')).toBe(source.join(' '));
  });

  it('keeps a long numbered listing, its wrapped headers and its inline comment together', () => {
    const listing = [
      '1 Read the stored entries and keep the candidates that match the query.',
      ...Array.from(
        { length: 7 },
        (_, i) => i + 2 + ' Read the stored entries and keep the candidates that match the query.',
      ),
      '9',
      '10: return the selected entries',
    ];
    const prose = [
      '2026 was a turning point for adoption of this technique.',
      'The next section describes the wider adoption of the technique.',
    ];
    const lines = groupLines([
      piece('Algorithm 2: Search for candidates', 56, 89, 300),
      piece('Input: candidate partitions and the query vector,', 63, 102, 235),
      piece('the heap capacity and expected result size', 63, 114, 195),
      piece('Output: nearest neighbors', 63, 126, 109),
      piece('/* initialization */', 63, 138, 90),
      ...listing.map((text, i) =>
        piece(text, 55, 150 + i * 12 + (i === 9 ? 12 : 0), i === 8 ? 6 : 225),
      ),
      piece('foreach candidate do', 76, 246, 96),
      piece('⊲ dummy', 255, 246, 27),
      piece('the candidate from the current partition;', 81, 258, 173),
      ...prose.map((text, i) => piece(text, 55, 302 + i * 12, 270)),
    ]);
    const layout = layoutPage(lines, undefined, { width: 612, height: 792, index: 7 });
    const code = layout.skipped.filter((block) => block.role === 'code');
    expect(code).toHaveLength(1);
    for (const text of [
      'Input: candidate partitions',
      'the heap capacity',
      'Output: nearest neighbors',
      '9 foreach candidate do',
      '⊲ dummy',
      'the candidate from the current partition',
      '10: return the selected entries',
    ]) {
      expect(code[0]?.text).toContain(text);
    }
    expect(layout.blocks.map((block) => block.text)).toEqual([
      'Algorithm 2: Search for candidates',
      prose.join(' '),
    ]);
  });

  it.each(['return', '/* note */', '// note', '# note', '⊲ note', '▷ note', '⊳ note'])(
    'accepts %s as supporting evidence for a numbered listing',
    (evidence) => {
      const comment = evidence === 'return' ? [] : [piece(evidence, 67, 112, 90)];
      const source = [
        '1 foreach candidate do',
        ...Array.from({ length: 8 }, (_, i) => i + 2 + ': Process the current candidate'),
        evidence === 'return'
          ? '10 return the selected candidates'
          : '10 Finish collecting the results',
      ];
      const lines = groupLines([
        ...source.map((text, i) => piece(text, 56, 100 + i * 12 + (i >= 1 ? 12 : 0), 220)),
        ...comment,
      ]);
      const layout = layoutPage(lines, undefined, { width: 612, height: 792, index: 7 });
      const code = layout.skipped.filter((block) => block.role === 'code');
      expect(code).toHaveLength(1);
      expect(code[0]?.text).toContain(evidence);
      expect(code[0]?.text).toContain(source[9]);
      expect(layout.blocks).toEqual([]);
    },
  );

  it.each([
    {
      marker: '.',
      condition: 'If your preferred language is not installed, then download the language pack.',
      end: 'Return to the main window to open another document.',
    },
    {
      marker: ':',
      condition: 'If your preferred language is not installed, then',
      end: 'Return to the main window to open another document.',
    },
    {
      marker: '.',
      condition: 'If your preferred language is not installed, then download the language pack.',
      end: 'return the selection',
    },
  ])(
    'keeps numbered operating instructions with $marker markers translatable',
    ({ marker, condition, end }) => {
      const steps = [
        condition,
        ...Array<string>(8).fill('Open the settings and choose the next option.'),
        end,
      ].map((text, i) => `${i + 1}${marker} ${text}`);
      const source = ['Input: the current document', 'Output: a translated document', ...steps];
      const lines = groupLines(source.map((text, i) => piece(text, 56, 100 + i * 12, 320)));
      const layout = layoutPage(lines, undefined, { width: 612, height: 792, index: 7 });
      expect(layout.skipped.some((block) => block.role === 'code')).toBe(false);
      expect(layout.blocks.map((block) => block.text).join(' ')).toBe(source.join(' '));
    },
  );

  it.each([
    { marker: '.', wrap: 'after then', indent: 12, end: 'Return the signed form.' },
    { marker: '.', wrap: 'before then', indent: 9, end: 'Return the signed form.' },
    { marker: '.', wrap: 'none', indent: 0, end: 'Return the signed form.' },
    { marker: ':', wrap: 'after then', indent: 12, end: 'Return the signed form.' },
    { marker: ':', wrap: 'after then', indent: 0, end: 'return the selection' },
  ])(
    'translates $marker instructions with a condition wrapped $wrap (indent $indent)',
    ({ marker, wrap, indent, end }) => {
      const condition = 'If your preferred language is not installed,';
      const action = 'download the language pack.';
      const firstStep =
        wrap === 'after then'
          ? [`${condition} then`, action]
          : wrap === 'before then'
            ? [condition, `then ${action}`]
            : [`${condition} then ${action}`];
      const source = [
        'Input: an unsigned form',
        'Output: a signed form',
        `1${marker} ${firstStep[0]}`,
        ...firstStep.slice(1),
        ...Array.from(
          { length: 8 },
          (_, index) => `${index + 2}${marker} Open the settings and choose the next option.`,
        ),
        `10${marker} ${end}`,
      ];
      const lines = groupLines(
        source.map((text, i) =>
          piece(text, i === 3 && firstStep.length > 1 ? 56 + indent : 56, 100 + i * 12, 300),
        ),
      );
      const layout = layoutPage(lines, undefined, { width: 612, height: 792, index: 7 });
      expect(layout.skipped.some((block) => block.role === 'code')).toBe(false);
      expect(layout.blocks.map((block) => block.text).join(' ')).toBe(source.join(' '));
    },
  );

  it.each([
    { prose: ['2026 was a turning point for adoption of this technique.'], gap: 8 },
    { prose: ['2026 was a turning point', 'for adoption of this technique.'], gap: 0 },
    { prose: ['See the example.'], gap: 8 },
  ])(
    'translates prose before a short listing with a $gap pt extra gap ($prose)',
    ({ prose, gap }) => {
      const setup = ['Input: candidate entries', 'Output: the selected entries', ...prose];
      const code = ['for each candidate do', 'Add the current candidate', 'end for'];
      const pieces = [
        ...setup.map((text, i) => piece(text, 56, 100 + i * 12, 230)),
        ...code.map((text, i) => piece(text, 56, 100 + (setup.length + i) * 12 + gap, 120)),
      ];
      const layout = layoutPage(groupLines(pieces), undefined, {
        width: 612,
        height: 792,
        index: 7,
      });
      expect(
        layout.skipped.filter((block) => block.role === 'code').map((block) => block.text),
      ).toEqual([code.join(' ')]);
      expect(layout.blocks.map((block) => block.text).join(' ')).toBe(setup.join(' '));
    },
  );

  it('keeps the final return continuation with the listing and translates the next paragraph', () => {
    const source = [
      '1 foreach candidate do',
      ...Array.from({ length: 8 }, (_, i) => i + 2 + ': Process the current candidate'),
      '10 return the selected candidates',
    ];
    const continuation = 'that match the query.';
    const prose = 'The next paragraph explains the results to the reader.';
    const lines = groupLines([
      ...source.map((text, i) => piece(text, 56, 100 + i * 12, 220)),
      piece(continuation, 76, 220, 110),
      piece(prose, 76, 232, 245),
    ]);
    const layout = layoutPage(lines, undefined, { width: 612, height: 792, index: 7 });
    expect(
      layout.skipped.filter((block) => block.role === 'code').map((block) => block.text),
    ).toEqual([[...source, continuation].join(' ')]);
    expect(layout.blocks.map((block) => block.text)).toEqual([prose]);
  });

  it.each([0, 14])(
    'preserves an unnumbered algorithm with matched controls and a %ipt extra gap',
    (gap) => {
      const title = 'Algorithm 2: Check whether a query matches';
      const listing = [
        ['Input: Q, Qs and Evalstar', 56, 112],
        ['Output: true or false whether the shape matches the query.', 56, 124],
        ['for all candidates ∈ Q do', 66, 136],
        ['for each shape in Qs do', 76, 148],
        ['if matches(candidate, shape) then', 86, 160],
        ['return true', 96, 172],
        ['end if', 86, 184],
        ['end for', 76, 196],
        ['end for', 66, 208],
        ['return false', 66, 220],
      ] as const;
      const beside = 'The benchmark includes typical queries from several applications.';
      const below = 'The following paragraph describes the results of the evaluation.';
      const lines = groupLines([
        piece(title, 56, 100, 230),
        ...listing.map(([text, x, y], i) =>
          piece(text, x, y + (i >= 2 ? gap : 0), Math.min(text.length * 4, 225)),
        ),
        ...Array.from({ length: 7 }, (_, i) => piece(beside, 315, 100 + i * 15, 230)),
        piece(below, 56, 255, 230),
      ]);
      const layout = layoutPage(lines, undefined, { width: 612, height: 792, index: 9 });
      expect(
        layout.skipped.filter((block) => block.role === 'code').map((block) => block.text),
      ).toEqual([listing.map(([text]) => text).join(' ')]);
      expect(layout.blocks.map((block) => block.text).join(' ')).toContain(title);
      expect(layout.blocks.map((block) => block.text).join(' ')).toContain(beside);
      expect(layout.blocks.map((block) => block.text).join(' ')).toContain(below);
    },
  );

  it.each(['▷', '⊳'])('retains a short listing with an inline %s comment', (mark) => {
    const source = [
      '1: Require: the current candidate partitions',
      '2 Ensure: the selected entries for each query',
      `3: for each candidate in the partition do ${mark} outer loop`,
      'Keep the candidate that matches the query',
    ];
    const lines = groupLines(source.map((text, i) => piece(text, 56, 100 + i * 12, 220)));
    const layout = layoutPage(lines, undefined, { width: 612, height: 792, index: 7 });
    expect(
      layout.skipped.filter((block) => block.role === 'code').map((block) => block.text),
    ).toEqual([source.join(' ')]);
  });

  it.each([
    { count: 9, control: 'foreach candidate do', end: 'return the selected candidate' },
    { count: 10, control: 'Process the first candidate', end: 'return the selected candidate' },
    { count: 10, control: 'foreach candidate do', end: 'Report the selected candidate' },
  ])(
    'keeps the input/output headers translatable with insufficient listing evidence ($count rows, $control, $end)',
    ({ count, control, end }) => {
      const listing = [
        control,
        ...Array<string>(count - 2).fill('Process the next candidate in the partition.'),
        end,
      ];
      const lines = groupLines([
        piece('Input: the partitions available for review', 56, 100, 245),
        piece('Output: the candidates found in those partitions', 56, 112, 245),
        ...listing.map((text, i) => piece(i + 1 + ': ' + text, 56, 124 + i * 12, 245)),
      ]);
      const layout = layoutPage(lines, undefined, { width: 612, height: 792, index: 7 });
      expect(layout.blocks.map((block) => block.text).join(' ')).toContain('Input: the partitions');
      expect(layout.blocks.map((block) => block.text).join(' ')).toContain(
        'Output: the candidates',
      );
    },
  );

  it('keeps input and output descriptions without a control statement as prose', () => {
    const source = [
      'Input: The list contains the candidate partitions and the result size.',
      'Output: The report includes a count for each candidate partition.',
      'The client reads the report after the search completes.',
    ];
    const lines = groupLines(source.map((text, i) => piece(text, 56, 100 + i * 12, 290)));
    const layout = layoutPage(lines, undefined, { width: 612, height: 792, index: 7 });
    expect(layout.skipped.some((block) => block.role === 'code')).toBe(false);
    expect(layout.blocks).toHaveLength(1);
    expect(layout.blocks[0]).toMatchObject({ role: 'prose', text: source.join(' ') });
  });

  it.each([0, 9])('keeps a wrapped English condition with a %ipt indent as prose', (indent) => {
    const source = [
      'Input: the text to translate',
      'Output: the translated text',
      'If the selected target language is not installed, then',
      'the extension shows the original text.',
    ];
    const lines = groupLines(
      source.map((text, i) =>
        piece(text, i === source.length - 1 ? 56 + indent : 56, 100 + i * 12, text.length * 4.5),
      ),
    );
    const layout = layoutPage(lines, undefined, { width: 612, height: 792, index: 7 });
    expect(layout.skipped.some((block) => block.role === 'code')).toBe(false);
    expect(layout.blocks).toHaveLength(1);
    expect(layout.blocks[0]).toMatchObject({ role: 'prose', text: source.join(' ') });
  });

  it('leaves a page number at the foot of the page untranslated', () => {
    const lines = groupLines([
      piece('A reader who wants an article in Japanese has three choices today.', 49, 100, 400),
      piece('12', 300, 780, 12),
    ]);
    const layout = layoutPage(lines, { images: [] }, { height: 800 });
    expect(layout.skipped.some((block) => block.role === 'furniture' && block.text === '12')).toBe(
      true,
    );
    expect(layout.blocks.some((block) => block.text === '12')).toBe(false);
  });

  it('treats a page with no upright text as image-only', () => {
    expect(isImageOnlyPage([], { images: [] }, 595, 842)).toBe(true);
    const stamp = piece('ID:demo-stamp-2024', 32, 232, 20, { em: 20, orientation: 90 });
    stamp.box = { x: 32, y: 212, width: 20, height: 245 };
    expect(isImageOnlyPage(groupLines([stamp]), { images: [] }, 595, 842)).toBe(true);
  });

  it('treats a full-page image with only a watermark as image-only', () => {
    const lines = groupLines([piece('DRAFT', 40, 40, 40, { em: 8 })]);
    expect(
      isImageOnlyPage(lines, { images: [{ x: 0, y: 0, width: 595, height: 842 }] }, 595, 842),
    ).toBe(true);
  });
});

describe('first-page identity and captions', () => {
  it('leaves names, affiliations, and emails untranslated, and keeps the title', () => {
    const lines = groupLines([
      piece('Fitting Translated Text Into a Page Layout', 40, 48, 500, { em: 16, bold: true }),
      piece('Alex Example, Blair Sample, and Casey Demo', 40, 72, 400, { em: 10 }),
      piece('Demo University, Institute of Computing', 40, 86, 360, { em: 9 }),
      piece('casey.demo@example.org', 40, 100, 180, { em: 8 }),
      piece('Abstract', 40, 140, 80, { em: 11, bold: true }),
      piece('A reader who wants an article in Japanese has three choices today.', 40, 160, 500),
    ]);
    const layout = layoutPage(lines, { images: [] }, { height: 800, width: 600, index: 0 });
    expect(layout.blocks.some((block) => block.text.startsWith('Fitting Translated'))).toBe(true);
    expect(layout.blocks.some((block) => block.text.includes('Alex Example'))).toBe(false);
    expect(layout.blocks.some((block) => block.text.includes('Demo University'))).toBe(false);
    expect(layout.blocks.some((block) => block.text.includes('@example.org'))).toBe(false);
    expect(layout.skipped.some((block) => block.role === 'identity')).toBe(true);
    expect(layout.blocks.some((block) => block.text.includes('three choices'))).toBe(true);
    expect(
      layout.blocks.some((block) => block.text === 'Abstract' && block.role === 'heading'),
    ).toBe(true);
  });

  it('translates ABSTRACT and leaves Author, Affiliation, and Email untranslated', () => {
    const lines = groupLines([
      piece('Fitting Translated Text Into a Page Layout', 40, 48, 500, { em: 16, bold: true }),
      piece('Author', 40, 68, 50, { em: 10 }),
      piece('Alex Example', 40, 82, 90, { em: 10 }),
      piece('Affiliation', 40, 100, 70, { em: 9 }),
      piece('Demo University', 40, 114, 110, { em: 9 }),
      piece('Email', 40, 132, 40, { em: 8 }),
      piece('casey.demo@example.org', 40, 146, 180, { em: 8 }),
      piece('ABSTRACT', 40, 180, 80, { em: 10 }),
      piece('A reader who wants an article in Japanese has three choices today.', 40, 210, 500),
    ]);
    const layout = layoutPage(lines, { images: [] }, { height: 800, width: 600, index: 0 });
    const abstract = layout.blocks.find((block) => block.text === 'ABSTRACT');
    expect(abstract?.role).toBe('heading');
    expect(
      layout.skipped.some((block) => block.text === 'Author' && block.role === 'identity'),
    ).toBe(true);
    expect(
      layout.skipped.some((block) => block.text === 'Affiliation' && block.role === 'identity'),
    ).toBe(true);
    expect(
      layout.skipped.some((block) => block.text === 'Email' && block.role === 'identity'),
    ).toBe(true);
    expect(layout.blocks.some((block) => block.text === 'Author')).toBe(false);
  });

  it('treats a marked author line on a front-matter page as identity', () => {
    const lines = groupLines([
      piece('Nonmember, and Kenichi', 40, 100, 150, { em: 10, bold: true }),
    ]);
    const layout = layoutPage(lines, { images: [] }, { height: 800, width: 600, index: 1 });
    expect(layout.blocks.some((block) => block.text.includes('Kenichi'))).toBe(false);
    expect(
      layout.skipped.some((block) => block.role === 'identity' && block.text.includes('Kenichi')),
    ).toBe(true);
  });

  it('keeps a title on a later page translatable even when it looks like names', () => {
    const lines = groupLines([
      piece('Alex Example and Blair Sample', 40, 80, 300, { em: 10 }),
      piece('A following paragraph continues the body of this later page.', 40, 120, 400),
    ]);
    const layout = layoutPage(lines, { images: [] }, { height: 800, width: 600, index: 2 });
    expect(layout.skipped.some((block) => block.role === 'identity')).toBe(false);
  });

  it('keeps a figure caption apart from the table header under it', () => {
    const lines = groupLines([
      piece('Figure 1: Comparison of translation backends on a long document.', 40, 200, 420),
      piece('Backend', 40, 230, 70, { em: 8, bold: true }),
      piece('GPU', 140, 230, 40, { em: 8, bold: true }),
      piece('CPU', 210, 230, 40, { em: 8, bold: true }),
      piece('wllama', 40, 244, 50, { em: 8 }),
      piece('32', 140, 244, 24, { em: 8 }),
      piece('2', 210, 244, 16, { em: 8 }),
    ]);
    const layout = layoutPage(lines, { images: [] }, { height: 800, width: 600 });
    const caption = layout.blocks.find((block) => block.role === 'caption');
    expect(caption?.text.startsWith('Figure 1:')).toBe(true);
    expect(caption?.text.includes('Backend')).toBe(false);
    expect(
      layout.blocks.some((block) => block.role !== 'caption' && /\bBackend\b/u.test(block.text)),
    ).toBe(true);
  });
});
