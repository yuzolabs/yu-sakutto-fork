import { describe, expect, it } from 'vitest';
import { layoutPage, type LayoutBlock, type PageLayout } from '@/pdf/layout';
import {
  isPdfBlockSettled,
  PDF_PRIORITY_ROLES,
  countsTowardProgress,
  pdfPageOrderedPriority,
  pdfReaderConcurrencyFor,
  pdfReaderPageLookaheadFor,
  pdfRequestPriority,
  PdfSession,
  PDF_READER_GPU_PAGE_LOOKAHEAD,
  type PdfEngine,
} from '@/pdf/session';
import { translationEchoesSource } from '@/pdf/language';
import { joinPageReference, referenceHead, referenceTail } from '@/pdf/reference-page-break';
import { RoutingEngine } from '@/engine/router';
import { JobScheduler } from '@sakutto/core/engine/queue/scheduler';
import { SakuttoTranslationEngine } from '@sakutto/core/engine/in-browser/engine';
import { FakeRuntime } from './support/fakes';
import { abortError } from '@sakutto/core/engine/errors';
import {
  MAX_PRIORITY,
  isEngineHostRequest,
  serializeTranslateOptions,
} from '@/engine/offscreen/protocol';
import type {
  TranslateOptions,
  TranslateSegment,
  TranslationChunk,
} from '@sakutto/core/engine/types';
import { groupLines, lineFrom } from '@/pdf/lines';
import { measure, piece } from './support/pdf-pieces';

function block(text: string, overrides: Partial<LayoutBlock> = {}): LayoutBlock {
  return {
    box: { x: 40, y: 80, width: 220, height: 24 },
    room: { x: 40, y: 80, width: 220, height: 24 },
    lines: [],
    text,
    role: 'prose',
    fontSize: 10,
    lineHeight: 1.2,
    align: 'left',
    bold: false,
    italic: false,
    column: 0,
    advance: 220,
    writing: 0,
    ...overrides,
  };
}

function layoutOf(text: string): PageLayout {
  return {
    blocks: [block(text)],
    skipped: [],
    bodySize: 10,
    lineHeight: 12,
    pageHeight: 800,
    pageWidth: 600,
    pageIndex: 0,
    obstacles: [],
  };
}

function notationLayoutOf(text: string): PageLayout {
  const layout = layoutOf(text);
  const first = layout.blocks[0];
  if (first) first.lines = [lineFrom([piece(text, 40, 100, 300)])];
  return layout;
}

function sessionOf(
  engine: PdfEngine,
  extras: {
    target?: string;
    concurrency?: number;
    pageLookahead?: number;
    onChange?: (pages: readonly number[]) => void;
  } = {},
): PdfSession {
  return new PdfSession({
    engine,
    targetLanguage: extras.target ?? 'ja',
    form: 'polite',
    onChange: extras.onChange ?? (() => undefined),
    measure: (text, size) => text.length * size * 0.5,
    concurrency: extras.concurrency ?? 1,
    ...(extras.pageLookahead !== undefined ? { pageLookahead: extras.pageLookahead } : {}),
  });
}

async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function engineOf(
  translate: (
    segments: TranslateSegment[],
    options: TranslateOptions,
  ) => AsyncIterable<TranslationChunk>,
): PdfEngine {
  return { translate };
}

describe('cross-page references', () => {
  const first = '[53] A. Example, “What matters';
  const continuation =
    'in learning from human demonstrations,” in Conference on Robot Learning, 2021.';
  const fullTitle = 'What matters in learning from human demonstrations';

  it.each(['head first', 'tail first', 'translation failure'] as const)(
    'keeps the two fragments consistent when the %s',
    async (order) => {
      const lower = { x: 40, y: 724, width: 220, height: 24 };
      const upper = { x: 40, y: 50, width: 220, height: 24 };
      const before = { ...layoutOf(first), blocks: [block(first, { box: lower, room: lower })] };
      const after = {
        ...layoutOf(continuation),
        blocks: [block(continuation, { box: upper, room: upper })],
        pageIndex: 1,
      };
      const head = referenceHead(before);
      const tail = referenceTail(after);
      expect(head).toBe(before.blocks[0]);
      expect(tail).toBe(after.blocks[0]);
      if (!head || !tail) throw new Error('Missing reference fragments');
      const pair = joinPageReference(head, tail);
      expect(pair?.reference.title).toBe(fullTitle);
      if (!pair) throw new Error('Missing reference pair');

      const requested: string[] = [];
      const session = sessionOf(
        engineOf(async function* (segments) {
          for (const { id, text } of segments) {
            requested.push(text);
            yield {
              id,
              final: order === 'translation failure' ? text : '人の実演から学ぶ際に重要なこと',
            };
          }
        }),
      );
      const registerHead = () => {
        session.addPage(
          0,
          before,
          before.pageHeight,
          new Map([[head, { ...pair, part: 'head', headPage: 0 }]]),
        );
      };
      const registerTail = () => {
        session.addPage(
          1,
          after,
          after.pageHeight,
          new Map([[tail, { ...pair, part: 'tail', headPage: 0 }]]),
        );
      };
      try {
        if (order === 'tail first') {
          registerTail();
          await waitFor(() => session.pageBlocks(1).every(isPdfBlockSettled));
          registerHead();
        } else {
          registerHead();
          await waitFor(() => session.pageBlocks(0).every(isPdfBlockSettled));
          expect(session.pageBlocks(0)[0]).toMatchObject({ translation: '', paint: false });
          registerTail();
        }
        await waitFor(() =>
          [...session.pageBlocks(0), ...session.pageBlocks(1)].every(isPdfBlockSettled),
        );
        if (order === 'translation failure') {
          expect(requested.length).toBeGreaterThan(0);
          expect(requested.every((request) => request === fullTitle)).toBe(true);
          expect(session.pageBlocks(0)[0]).toMatchObject({ translation: '', paint: false });
          expect(session.pageBlocks(1)[0]).toMatchObject({ state: 'failed', paint: false });
        } else {
          expect(requested).toEqual([fullTitle]);
          expect(session.pageBlocks(0)[0]).toMatchObject({
            translation: '[53] A. Example,',
            paint: true,
          });
          expect(session.pageBlocks(1)[0]).toMatchObject({
            translation: '“人の実演から学ぶ際に重要なこと,” in Conference on Robot Learning, 2021.',
            paint: true,
          });
        }
      } finally {
        session.dispose();
      }
    },
  );

  it.each([
    ['Self-super-', 'vised learning', 'Self-supervised learning'],
    ['Self-super‐', 'vised learning', 'Self-supervised learning'],
    ['Learning for', '3D scene reconstruction', 'Learning for 3D scene reconstruction'],
    ['Learning from humans', '(extended abstract)', 'Learning from humans (extended abstract)'],
    ['', 'Learning from humans', 'Learning from humans'],
  ])('joins a title ending in "%s" with "%s"', (headText, tailText, title) => {
    const before = layoutOf('');
    const after = layoutOf('');
    before.blocks = [
      block('[53] A. Example, “' + headText, { box: { x: 40, y: 724, width: 220, height: 24 } }),
    ];
    after.blocks = [
      block(tailText + ',” in Conference on Robot Learning, 2021.', {
        box: { x: 40, y: 50, width: 220, height: 24 },
      }),
    ];
    const head = referenceHead(before);
    const tail = referenceTail(after);
    expect(head).toBe(before.blocks[0]);
    expect(tail).toBe(after.blocks[0]);
    if (!head || !tail) throw new Error('Missing reference fragments');
    expect(joinPageReference(head, tail)).toMatchObject({
      authors: '[53] A. Example,',
      reference: { title, before: '“', after: ',” in Conference on Robot Learning, 2021.' },
    });
  });

  it('rejects a continuation without bibliographic details', () => {
    expect(
      joinPageReference(
        block(first),
        block('in the following experiment,” and the results agree.'),
      ),
    ).toBeNull();
  });
});

describe('PdfSession stream handling', () => {
  it.each([
    {
      shape: 'a tick straddles two runs',
      right: 221,
      x: 215,
      width: 10,
      labelBaseline: 190,
      artwork: true,
    },
    {
      shape: 'a tick sits in the gap between runs',
      right: 224,
      x: 218,
      width: 5,
      labelBaseline: 190,
      artwork: true,
    },
    {
      shape: 'an inline number has no aligned axis labels',
      right: 224,
      x: 218,
      width: 5,
      labelBaseline: 187.5,
      artwork: false,
    },
  ])(
    'keeps the caption translation intact when $shape',
    async ({ right, x, width, labelBaseline, artwork }) => {
      const plot = (text: string, x: number, width: number, baseline = 190) => ({
        ...piece(text, x, baseline, width),
        fontName: 'plot',
      });
      const layout = layoutPage(
        groupLines([
          piece('Figure 4: Observations using', 49, 190, 168),
          piece('the spectrum show the emission profile.', right, 190, 448 - right),
          plot('6.5', x, width),
          plot('Energy (keV)', 90, 54, labelBaseline),
          plot('Energy (keV)', 366, 54, labelBaseline),
        ]),
        { images: [] },
        { width: 620, height: 792, index: 1 },
      );
      expect(layout.skipped.map((block) => block.text).toSorted()).toEqual([
        ...(artwork ? ['6.5'] : []),
        'Energy (keV)',
        'Energy (keV)',
      ]);
      const requests: string[] = [];
      const session = sessionOf(
        engineOf(async function* (segments) {
          for (const segment of segments) {
            requests.push(segment.text);
            yield { id: segment.id, final: '図4：観測スペクトルから放射の分布がわかります。' };
          }
        }),
      );
      session.addPage(1, layout);
      await waitFor(() => session.pageBlocks(1).some(isPdfBlockSettled));

      expect(requests).toEqual([
        artwork
          ? 'Figure 4: Observations using the spectrum show the emission profile.'
          : 'Figure 4: Observations using6.5the spectrum show the emission profile.',
      ]);
      expect(session.pageBlocks(1)[0]).toMatchObject({
        block: { role: 'caption' },
        state: 'done',
        paint: true,
      });
    },
  );

  it.each([
    { source: '2', shift: 2.5, painted: '²' },
    { source: '−2', shift: 4.5, painted: '⁻²' },
  ])(
    'translates a caption word in a legend font and keeps exponent $source',
    async ({ source, shift, painted }) => {
      const plotFont = 'plot';
      const exponent = piece(source, 346, 190 - shift, source.length * 4, { em: 7 });
      const layout = layoutPage(
        [
          lineFrom([
            piece('Figure 4: Observations using the', 49, 190, 165),
            { ...piece('ACIS', 217, 190, 22), fontName: plotFont },
            piece('camera cover 20 cm', 243, 190, 103),
            exponent,
            piece('of the spectrum.', 354, 190, 94),
            { ...piece('Energy (keV)', 90, 188, 54), fontName: plotFont },
            { ...piece('Energy (keV)', 366, 188, 54), fontName: plotFont },
            { ...piece('6.5', 295, 188, 14), fontName: plotFont },
          ]),
        ],
        { images: [] },
        { width: 620, height: 792, index: 1 },
      );
      expect(layout.blocks[0]?.lines[0]?.pieces).toContain(exponent);
      expect(layout.skipped.map((block) => block.text).toSorted()).toEqual([
        '6.5',
        'Energy (keV)',
        'Energy (keV)',
      ]);
      const requests: string[] = [];
      const session = sessionOf(
        engineOf(async function* (segments) {
          for (const segment of segments) {
            requests.push(segment.text);
            yield { id: segment.id, final: '図4：ACISカメラの観測面積は<i0>です。' };
          }
        }),
      );
      session.addPage(1, layout);
      await waitFor(() => session.pageBlocks(1).some(isPdfBlockSettled));

      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain('ACIS');
      expect(requests[0]).not.toMatch(/Energy|6\.5/u);
      expect(requests[0]).toContain('<i0>');
      expect(session.pageBlocks(1)[0]).toMatchObject({
        state: 'done',
        paint: true,
        translation: expect.stringContaining(painted),
      });
    },
  );

  it('translates and paints both rows when an aligned caption continuation is ambiguous', async () => {
    const first = 'Figure 7: The measured spectrum fills the first measure.';
    const second = 'The best-fit model is shown with residuals below.';
    const inputs = [first, second];
    const outputs = [
      '図7：測定スペクトルは最初の範囲を埋めています。',
      '下に最適適合モデルと残差を示します。',
    ];
    const requests: string[] = [];
    const session = sessionOf(
      engineOf(async function* (segments) {
        for (const segment of segments) {
          requests.push(segment.text);
          const output = outputs[inputs.indexOf(segment.text)];
          if (output === undefined)
            throw new Error(`Unexpected translation input: ${segment.text}`);
          yield { id: segment.id, final: output };
        }
      }),
    );
    const lines = [
      lineFrom([
        piece(first, 49, 190, 500),
        { ...piece('Energy (keV)', 98, 188, 54), fontName: 'plot' },
        { ...piece('Energy (keV)', 360, 188, 54), fontName: 'plot' },
      ]),
      lineFrom([piece(second, 49, 202, 280)]),
    ];
    const layout = layoutPage(lines, { images: [] }, { width: 620, height: 792, index: 1 });
    session.addPage(1, layout);
    await waitFor(() => requests.length === 2 && session.pageBlocks(1).every(isPdfBlockSettled));

    expect(requests.toSorted()).toEqual(inputs.toSorted());
    expect(session.pageBlocks(1)).toMatchObject([
      {
        block: { role: 'caption', text: first },
        state: 'done',
        paint: true,
        translation: outputs[0],
      },
      {
        block: { role: 'prose', text: second },
        state: 'done',
        paint: true,
        translation: outputs[1],
      },
    ]);
  });

  it.each([
    ['AIシステムの設計手法', 'AIシステムの設計手法'],
    ['「AIシステムの設計手法」', 'AIシステムの設計手法'],
    ['"AIシステムの設計手法"', 'AIシステムの設計手法'],
    ['“AIシステムの設計手法”', 'AIシステムの設計手法'],
    ['「「AI」システムの設計手法」', '「AI」システムの設計手法'],
    ['「"AI"システムの設計手法」', '"AI"システムの設計手法'],
    ['"人工知能"と"設計手法"', '"人工知能"と"設計手法"'],
    ['AIシステムの設計手法,', 'AIシステムの設計手法'],
    ['「AIシステムの設計手法」、', 'AIシステムの設計手法'],
    ['AIシステムの設計手法。', 'AIシステムの設計手法'],
    ['分析対象としての「AI」。', '分析対象としての「AI」。'],
    ['分析対象としての「AI」...', '分析対象としての「AI」...'],
    ['「AI」と「機械学習」。', '「AI」と「機械学習」。'],
  ])(
    'reassembles a translated reference title without redundant enclosing quotes: %s',
    async (modelOutput, expectedTitle) => {
      const sourceTitle = 'Software engineering for AI systems';
      const source = `[2] A. Example, B. Writer, C. Editor, and D. Researcher, "${sourceTitle}," Journal of Examples, 2026.`;
      const requests: string[] = [];
      const engine = engineOf(async function* (segments) {
        for (const segment of segments) {
          requests.push(segment.text);
          yield { id: segment.id, final: modelOutput };
        }
      });
      const session = sessionOf(engine);
      session.addPage(0, layoutOf(source));
      await waitFor(() => session.pageBlocks(0).some(isPdfBlockSettled));
      expect(requests).toEqual([sourceTitle]);
      expect(session.pageBlocks(0)[0]).toMatchObject({
        state: 'done',
        paint: true,
        translation: source.replace(sourceTitle, expectedTitle),
      });
      expect(session.sweepIncompleteBlocks()).toBe(0);
    },
  );

  it.each([
    ...[
      '. Reading, MA: Addison- Wesley, 1977.',
      '. Berlin, Heidelberg: Springer, 2005.',
      '. New York, NY, USA: ACM, 2006.',
      '. Berlin, Germany: Springer-Verlag, 1998.',
      '. Cambridge, Mass.: Addison-Wesley, 1984.',
    ].map((imprint) => ({
      authors: '[29] J. W. Tukey,',
      first: 'Exploratory Data',
      last: 'Analysis',
      title: 'Exploratory Data Analysis',
      imprint,
      translation: '探索的データ分析',
    })),
    {
      authors: '[7] IEEE Computer Society,',
      first: 'IEEE Standard Glossary of Software Engineer-',
      last: 'ing Terminology',
      title: 'IEEE Standard Glossary of Software Engineering Terminology',
      imprint: '. IEEE, 1983, vol. 729, no. 1983.',
      translation: 'IEEE標準ソフトウェア工学用語辞典',
    },
    {
      authors: '[8] Norman L. Johnson, Adrienne W. Kemp, and Samuel Kotz.',
      first: 'Univariate Discrete',
      last: 'Distributions',
      title: 'Univariate Discrete Distributions',
      imprint: '. Third edition, Wiley, 2005. doi:10.1002/0471715816.',
      translation: '一変量離散分布',
    },
    {
      authors: '[8] Norman L. Johnson ,  Adrienne W. Kemp, et al.',
      first: 'Univariate Discrete',
      last: 'Distributions',
      title: 'Univariate Discrete Distributions',
      imprint: '.  Third edition,\n Wiley, 2005.',
      translation: '一変量離散分布',
    },
  ])('translates only the unquoted book title $title with imprint $imprint', async (example) => {
    const source = `${example.authors} ${example.title}${example.imprint}`;
    const requests: string[] = [];
    const session = sessionOf(
      engineOf(async function* (segments) {
        for (const segment of segments) {
          requests.push(segment.text);
          yield { id: segment.id, final: example.translation };
        }
      }),
    );
    const layout = layoutOf(source);
    layout.blocks[0]!.lines = [
      lineFrom([
        piece(example.authors, 40, 100, 185),
        { ...piece(example.first, 230, 100, 70), fontName: 'book' },
      ]),
      lineFrom([
        { ...piece(example.last, 40, 112, 65), fontName: 'book' },
        piece(example.imprint, 105, 112, 125),
      ]),
    ];
    session.addPage(0, layout);
    await waitFor(() => session.pageBlocks(0).some(isPdfBlockSettled));
    expect(requests).toEqual([example.title]);
    expect(session.pageBlocks(0)[0]).toMatchObject({
      state: 'done',
      translation: `${example.authors} ${example.translation}${example.imprint}`,
    });
    expect(session.sweepIncompleteBlocks()).toBe(0);
  });

  it.each([
    ['[9] A. Example. Early Systems.', 'Collected Studies of Software', '. Springer, 2026.'],
    ['[9] A. Example,', 'Collected Studies of Software', '. Reading, MA: Unknown House, 1977.'],
    ['[9] A. Example,', 'Collected Studies of Software', '. In Workshop on Foo: Springer, 2024.'],
    [
      '[9] A. Example,',
      'Collected Studies of Software',
      '. A Conference With A Very Long Name: Springer, 2024.',
    ],
  ])(
    'sends the whole entry when the italic run is ambiguous (%s %s%s)',
    async (authorsAndTitle, collection, tail) => {
      const source = `${authorsAndTitle} ${collection}${tail}`;
      const layout = layoutOf(source);
      layout.blocks[0]!.lines = [
        lineFrom([
          piece(authorsAndTitle, 40, 100, 160),
          { ...piece(collection, 205, 100, 65), fontName: 'collection' },
          piece(tail, 270, 100, 90),
        ]),
      ];
      const requests: string[] = [];
      const session = sessionOf(
        engineOf(async function* (segments) {
          for (const segment of segments) {
            requests.push(segment.text);
            yield { id: segment.id, final: 'ソフトウェア工学に関する研究。' };
          }
        }),
      );
      session.addPage(0, layout);
      await waitFor(() => session.pageBlocks(0).some(isPdfBlockSettled));
      expect(requests).toEqual([source]);
    },
  );

  it.each([
    {
      source:
        '[37] As noted by Smith, "the results are consistent with prior work," and the effect persists.',
      request:
        '[37] As noted by Smith, "the results are consistent with prior work," and the effect persists.',
      modelOutput: '[37] スミスの指摘どおり、結果は先行研究と整合し、効果は持続する。',
      expected: '[37] スミスの指摘どおり、結果は先行研究と整合し、効果は持続する。',
    },
    {
      source: '[2] A. Example, B. Writer, "The "hello world" problem," Journal of Examples, 2026.',
      request: 'The "hello world" problem',
      modelOutput: '「hello world」の問題',
      expected: '[2] A. Example, B. Writer, "「hello world」の問題," Journal of Examples, 2026.',
    },
  ])(
    'sends the complete translatable text in $source',
    async ({ source, request, modelOutput, expected }) => {
      const requests: string[] = [];
      const session = sessionOf(
        engineOf(async function* (segments) {
          for (const segment of segments) {
            requests.push(segment.text);
            yield { id: segment.id, final: modelOutput };
          }
        }),
      );
      session.addPage(0, layoutOf(source));
      await waitFor(() => session.pageBlocks(0).some(isPdfBlockSettled));
      expect(requests).toEqual([request]);
      expect(session.pageBlocks(0)[0]?.translation).toBe(expected);
    },
  );

  it('restores title math scripts at their offsets in the full reference', async () => {
    const lines = [
      lineFrom([
        piece('[2] A. Example, “A guide to Λ', 40, 100, 140),
        piece('F', 180, 102, 4, { math: true, em: 7 }),
        piece('(', 184, 100, 4),
        piece('L', 188, 100, 6, { math: true }),
        piece('),” Journal of Examples, 2026.', 194, 100, 140),
      ]),
    ];
    const layout = layoutOf(lines[0]!.text);
    layout.blocks[0]!.lines = lines;
    const requests: string[] = [];
    const session = sessionOf(
      engineOf(async function* (segments) {
        for (const segment of segments) {
          requests.push(segment.text);
          yield { id: segment.id, final: '「<i0> の手引き」' };
        }
      }),
    );
    session.addPage(0, layout);
    await waitFor(() => session.pageBlocks(0).some(isPdfBlockSettled));

    expect(requests).toEqual(['A guide to <i0>']);
    const translation = '[2] A. Example, “ΛF(L) の手引き,” Journal of Examples, 2026.';
    const scriptStart = translation.indexOf('ΛF') + 1;
    expect(session.pageBlocks(0)[0]).toMatchObject({
      state: 'done',
      translation,
      scripts: [{ start: scriptStart, end: scriptStart + 1, position: 'sub' }],
    });
  });

  it('treats an error chunk as a failed block, not as a translation', async () => {
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, textDelta: '途中' };
      yield { id, final: segments[0]?.text ?? 'source', error: true };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('A short paragraph of source text.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'failed');
    const state = session.pageBlocks(0)[0];
    expect(state?.translation).toBe('');
    expect(state?.paint).toBe(false);
    expect(state?.overflow).toBe(false);
    expect(session.progress().failed).toBe(1);
    expect(session.progress().overflowed).toBe(0);
  });

  it('retries an overflowing table label with concise-label context', async () => {
    const contexts: Array<string | undefined> = [];
    const engine = engineOf(async function* (segments, options) {
      contexts.push(options.context);
      const id = segments[0]?.id ?? 'b1';
      yield {
        id,
        final: options.context
          ? '悪意あるエージェントツール'
          : 'マヴィラス・エージェント・ツールです',
      };
    });
    const session = new PdfSession({
      engine,
      targetLanguage: 'ja',
      form: 'polite',
      onChange: () => undefined,
      measure: (text, size) => measure(text, size),
      concurrency: 1,
    });
    const layout = layoutOf('Malicious Agent Tool');
    layout.blocks[0] = {
      ...layout.blocks[0]!,
      box: { x: 109, y: 100, width: 62.7, height: 7 },
      room: { x: 109, y: 100, width: 62.7, height: 7 },
      role: 'label',
      fontSize: 7,
      lineHeight: 1.35,
      tableCell: true,
      tableCellRight: 178.9,
      advance: 62.7,
    };
    layout.skipped.push({
      ...layout.blocks[0]!,
      text: '50.59%',
      role: 'cell',
      box: { x: 179, y: 100, width: 25, height: 7 },
      room: { x: 179, y: 100, width: 25, height: 7 },
    });
    session.addPage(0, layout);
    await waitFor(
      () => session.pageBlocks(0)[0]?.state === 'done' && session.pageBlocks(0)[0]?.paint === true,
    );

    expect(contexts.length).toBe(2);
    expect(contexts[0]).toBeUndefined();
    expect(contexts[1]).toContain('narrow table cell');
    expect(session.pageBlocks(0)[0]).toMatchObject({
      translation: '悪意あるエージェントツール',
      paint: true,
      overflow: false,
    });
  });

  it('keeps a queued concise table retry when the reader scrolls to another page', async () => {
    const calls: [string, boolean, boolean][] = [];
    const waiting = Promise.withResolvers<void>();
    const engine = engineOf(async function* (segments, options) {
      const { id, text } = segments[0]!;
      calls.push([text, options.bypassCache === true, !!options.context]);
      if (text === 'Second label') await waiting.promise;
      yield {
        id,
        final:
          text === 'First label' && !options.context
            ? '非常に長くて枠内には収まらない表の見出しです'
            : '短い訳',
      };
    });
    const session = new PdfSession({
      engine,
      targetLanguage: 'ja',
      form: 'polite',
      onChange: () => undefined,
      measure,
      concurrency: 1,
    });
    const layout = layoutOf('First label');
    layout.blocks = ['First label', 'Second label'].map((text, index) => {
      const box = { x: 109, y: 100 + index * 20, width: 62.7, height: 7 };
      return block(text, {
        box,
        room: box,
        role: 'label',
        fontSize: 7,
        lineHeight: 1.35,
        tableCell: true,
        tableCellRight: 178.9,
        advance: box.width,
      });
    });
    session.addPage(0, layout);
    // The first label overflowed. Its retry is queued behind the second label.
    await waitFor(() => calls.length === 2);
    session.focusPage(1);
    waiting.resolve();
    await waitFor(() => session.progress().pending === 0);
    expect(calls).toEqual([
      ['First label', false, false],
      ['Second label', false, false],
      ['First label', true, true],
    ]);
    expect(session.pageBlocks(0)[0]).toMatchObject({ paint: true, overflow: false, attempts: 1 });
  });

  it('does not use concise-label context when a table label already fits', async () => {
    const contexts: Array<string | undefined> = [];
    const engine = engineOf(async function* (segments, options) {
      contexts.push(options.context);
      yield { id: segments[0]?.id ?? 'b1', final: 'ドリフト' };
    });
    const session = new PdfSession({
      engine,
      targetLanguage: 'ja',
      form: 'polite',
      onChange: () => undefined,
      measure: (text, size) => measure(text, size),
      concurrency: 1,
    });
    const layout = layoutOf('Drift');
    layout.blocks[0] = {
      ...layout.blocks[0]!,
      box: { x: 62, y: 100, width: 30, height: 7 },
      room: { x: 62, y: 100, width: 30, height: 7 },
      role: 'label',
      fontSize: 7,
      lineHeight: 1.35,
      tableCell: true,
      advance: 30,
    };
    session.addPage(0, layout);
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');

    expect(contexts).toEqual([undefined]);
    expect(session.pageBlocks(0)[0]).toMatchObject({ translation: 'ドリフト', paint: true });
  });

  it('restarts a piece when the engine says the stream so far was wrong', async () => {
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, textDelta: 'WRONG' };
      yield { id, textDelta: '正しい訳', restart: true };
      yield { id, final: '正しい訳' };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('A short paragraph of source text.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    expect(session.pageBlocks(0)[0]?.translation).toBe('正しい訳');
    expect(session.pageBlocks(0)[0]?.translation.includes('WRONG')).toBe(false);
  });

  it('marks a truncated stream as failed rather than done', async () => {
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, textDelta: '途中まで' };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('A short paragraph of source text.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'failed');
    expect(session.pageBlocks(0)[0]?.translation).toBe('');
    expect(session.pageBlocks(0)[0]?.overflow).toBe(false);
    expect(session.progress().failed).toBe(1);
  });

  it('does not retranslate a notation block whose placeholder arrived in the final chunk', async () => {
    let calls = 0;
    const engine = engineOf(async function* (segments) {
      calls += 1;
      const id = segments[0]?.id ?? 'b1';
      // A normal stream has no tag yet in its first delta.
      yield { id, textDelta: '訳文' };
      yield { id, final: '訳文です。<i0>' };
    });
    const session = sessionOf(engine);
    session.addPage(0, notationLayoutOf('The projection uses Q ∈ R d model and is reused.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    const state = session.pageBlocks(0)[0];
    expect(calls).toBe(1);
    expect(state?.translation).toContain('Q ∈ R');
    expect(state?.translation).not.toContain('<i0>');
    expect(state?.paint).toBe(true);
  });

  it('keeps a good notation translation when later retries would fail', async () => {
    let calls = 0;
    const engine = engineOf(async function* (segments) {
      calls += 1;
      const id = segments[0]?.id ?? 'b1';
      if (calls > 1) {
        // A preempted retry would have cleared the already-good translation.
        yield { id, final: segments[0]?.text ?? 'source', error: true };
        return;
      }
      yield { id, textDelta: '訳文' };
      yield { id, final: '訳文です。<i0>' };
    });
    const session = sessionOf(engine);
    session.addPage(0, notationLayoutOf('The projection uses Q ∈ R d model and is reused.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    const state = session.pageBlocks(0)[0];
    expect(state?.state).toBe('done');
    expect(state?.translation).toContain('Q ∈ R');
    expect(state?.paint).toBe(true);
  });

  it('still retries when the final text drops a placeholder', async () => {
    let calls = 0;
    const engine = engineOf(async function* (segments) {
      calls += 1;
      const id = segments[0]?.id ?? 'b1';
      yield { id, textDelta: '訳文' };
      yield { id, final: calls === 1 ? '訳文です。' : '訳文です。<i0>' };
    });
    const session = sessionOf(engine);
    session.addPage(0, notationLayoutOf('The projection uses Q ∈ R d model and is reused.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    expect(calls).toBe(2);
    expect(session.pageBlocks(0)[0]?.translation).toContain('Q ∈ R');
  });

  it('splits dense inline-math prose before the model can drop placeholders', async () => {
    const { chunkPdfTranslation } = await import('@/pdf/session');
    const sentences = Array.from({ length: 5 }, (_, index) => {
      const base = index * 3;
      return `The map <i${base}> preserves <i${base + 1}> and <i${base + 2}> exactly.`;
    });
    const source = sentences.join(' ');

    const pieces = chunkPdfTranslation(source);

    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.join(' ')).toBe(source);
    for (const piece of pieces) {
      expect(piece.match(/<i\d+>/g)?.length ?? 0).toBeLessThan(10);
    }
  });

  it('sends a long PDF paragraph as one prompt instead of splitting it again', async () => {
    const seen: number[] = [];
    const engine = engineOf(async function* (segments) {
      seen.push(segments.length);
      for (const segment of segments) {
        yield { id: segment.id, final: '評価用の訳文です。' };
      }
    });
    const session = sessionOf(engine);
    const source = 'The detector compares each synthetic configuration on one stream. '.repeat(12);
    session.addPage(0, layoutOf(source.trim()));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    expect(seen).toEqual([1]);
    expect(session.pageBlocks(0)[0]?.paint).toBe(true);
  });

  it('joins Easy Japanese pieces without a space, like plain Japanese', async () => {
    const counts: number[] = [];
    const soloPieces: boolean[] = [];
    const engine = engineOf(async function* (segments) {
      counts.push(segments.length);
      soloPieces.push(segments.every((segment) => segment.noBatch === true));
      for (const segment of segments) {
        yield { id: segment.id, final: '訳文です。' };
      }
    });
    // A paragraph over PDF_PIECE_CHARS is sent as more than one piece.
    const source = 'The detector compares each synthetic configuration on one stream. '.repeat(25);
    const session = sessionOf(engine, { target: 'ja-easy' });
    session.addPage(0, layoutOf(source.trim()));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');

    const pieces = counts[0] ?? 0;
    expect(pieces).toBeGreaterThan(1);
    expect(soloPieces[0]).toBe(true);
    // Easy Japanese is still Japanese: an ASCII space between pieces is visible and wrong.
    expect(session.pageBlocks(0)[0]?.translation).toBe('訳文です。'.repeat(pieces));
  });

  it('does not retranslate when the glossary contents have not changed', async () => {
    let calls = 0;
    const engine = engineOf(async function* (segments) {
      calls += 1;
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: '訳' };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('A short paragraph of source text.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    const before = calls;
    session.setGlossary([]);
    session.setGlossary([]);
    expect(calls).toBe(before);
    session.setGlossary([{ source: 'term', target: '用語' }]);
    await waitFor(() => calls > before);
    expect(calls).toBeGreaterThan(before);
  });

  it('does not let an aborted run mark the next round idle', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const engine = engineOf(async function* (segments) {
      calls += 1;
      const round = calls;
      if (round === 1) await gate;
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: round === 1 ? 'OLD' : 'NEW' };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('A short paragraph of source text.'));
    await waitFor(() => calls === 1);
    session.setGlossary([{ source: 'a', target: 'b' }]);
    release();
    await waitFor(() => session.pageBlocks(0)[0]?.translation === 'NEW');
    expect(session.pageBlocks(0)[0]?.state).toBe('done');
    expect(session.pageBlocks(0)[0]?.translation).toBe('NEW');
  });

  it('retries a failed block automatically and bypasses its cached answer', async () => {
    let calls = 0;
    const bypass: boolean[] = [];
    const engine = engineOf(async function* (segments, options) {
      calls += 1;
      bypass.push(options.bypassCache === true);
      const id = segments[0]?.id ?? 'b1';
      if (calls === 1) {
        yield { id, final: segments[0]?.text ?? '', error: true };
        return;
      }
      yield { id, final: '訳' };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('A short paragraph of source text.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    expect(session.pageBlocks(0)[0]?.translation).toBe('訳');
    expect(bypass).toEqual([false, true]);
  });

  it('finishes every other page when one block keeps failing and never exceeds the retry cap', async () => {
    let failures = 0;
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      const text = segments[0]?.text ?? '';
      if (text.includes('permanently broken')) {
        failures += 1;
        yield { id, final: text, error: true };
        return;
      }
      yield { id, final: '訳' };
    });
    const session = sessionOf(engine, { concurrency: 1 });
    session.addPage(0, layoutOf('The first page describes the detector and its configuration.'));
    session.addPage(
      1,
      layoutOf('This permanently broken paragraph has the words and was never translated.'),
    );
    session.addPage(2, layoutOf('The third page also describes the detector and its settings.'));

    await waitFor(() => session.progress().pending === 0 && session.progress().failed === 1);
    expect(session.pageBlocks(0)[0]?.state).toBe('done');
    expect(session.pageBlocks(1)[0]?.state).toBe('failed');
    expect(session.pageBlocks(2)[0]?.state).toBe('done');

    // Initial call + two retries is the whole budget. The coverage sweeps must not hand the
    // permanently failing block three more (or nine more) engine calls.
    expect(failures).toBe(3);
    expect(session.sweepIncompleteBlocks()).toBe(0);
    expect(session.sweepIncompleteBlocks()).toBe(0);
    expect(session.sweepIncompleteBlocks()).toBe(0);
    expect(failures).toBe(3);
    expect(session.pageBlocks(0)[0]?.state).toBe('done');
    expect(session.pageBlocks(2)[0]?.state).toBe('done');
  });

  it('carries a partially spent retry budget into a coverage sweep', async () => {
    let calls = 0;
    const engine = engineOf(async function* (segments) {
      calls += 1;
      const id = segments[0]?.id ?? 'b1';
      if (calls === 1 || calls === 3) {
        yield { id, final: segments[0]?.text ?? '', error: true };
        return;
      }
      yield { id, final: '訳' };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('A short paragraph of source text.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    expect(calls).toBe(2);
    const state = session.pageBlocks(0)[0];
    if (!state) throw new Error('expected a block');

    // Pretend the delivered translation was not painted; the sweep re-queues it with its one
    // already-spent retry. The next failure spends the last one, and no further retry happens.
    state.paint = false;
    expect(session.sweepIncompleteBlocks()).toBe(1);
    await waitFor(() => state.state === 'done' && state.paint);
    expect(calls).toBe(4);
    state.paint = false;
    expect(session.sweepIncompleteBlocks()).toBe(0);
    expect(calls).toBe(4);
  });

  it('counts an empty final chunk against the retry cap across repeated sweeps', async () => {
    let calls = 0;
    const engine = engineOf(async function* (segments) {
      calls += 1;
      const id = segments[0]?.id ?? 'b1';
      // A normal, non-error chunk whose final text is empty: the engine answered but gave
      // nothing back. It must cost the same attempt as an explicit error chunk.
      yield { id, final: '' };
    });
    const session = sessionOf(engine, { target: 'en' });
    session.addPage(0, layoutOf('日本語の文章を訳してください'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'failed');

    const state = session.pageBlocks(0)[0];
    if (!state) throw new Error('expected a block');
    // One initial call plus two retries is the whole budget, and the counter must be spent.
    expect(calls).toBe(3);
    expect(state.attempts).toBe(2);

    // Four more coverage sweeps must not buy another call the way they did before the fix.
    for (let pass = 0; pass < 4; pass += 1) {
      expect(session.sweepIncompleteBlocks()).toBe(0);
      expect(calls).toBe(3);
    }
    expect(state.state).toBe('failed');
  });

  it('spends the attempt of a failed block that a coverage sweep requeues', async () => {
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: '訳' };
    });
    const session = sessionOf(engine);
    // Whitespace produces no translation pieces, so failBlock runs without spending an attempt
    // through retry(). The sweep still has to count that failure.
    session.addPage(0, layoutOf('   '));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'failed');
    const state = session.pageBlocks(0)[0];
    if (!state) throw new Error('expected a block');
    expect(state.attempts).toBe(0);

    expect(session.sweepIncompleteBlocks()).toBe(1);
    await waitFor(() => state.state === 'failed');
    expect(state.attempts).toBe(1);
    expect(session.sweepIncompleteBlocks()).toBe(1);
    await waitFor(() => state.state === 'failed');
    expect(state.attempts).toBe(2);
    expect(session.sweepIncompleteBlocks()).toBe(0);
  });

  it('finishes a 24-page document when the focus moves to the last page', async () => {
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: '訳' };
    });
    const session = sessionOf(engine, { concurrency: 4 });
    for (let page = 0; page < 24; page += 1) {
      session.addPage(
        page,
        layoutOf(`The paragraph on page ${String(page)} describes the detector in detail.`),
      );
    }
    session.focusPage(23);

    await waitFor(() => session.progress().pending === 0 && session.progress().failed === 0, 3000);
    const progress = session.progress();
    expect(progress.failed).toBe(0);
    expect(progress.done).toBe(progress.total);
    expect(progress.total).toBe(24);
  });

  it('reports painted-only prose coverage on every page of a multi-page document', async () => {
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: '評価用の訳文です。' };
    });
    const session = sessionOf(engine, { concurrency: 3 });
    for (let page = 0; page < 3; page += 1) {
      const blocks = Array.from({ length: 4 }, (_, index) =>
        block(`Synthetic paragraph ${String(index)} on page ${String(page)} for coverage.`, {
          box: { x: 40, y: 80 + index * 40, width: 240, height: 24 },
          room: { x: 40, y: 80 + index * 40, width: 240, height: 24 },
        }),
      );
      session.addPage(page, {
        ...layoutOf('Synthetic prose.'),
        blocks,
      });
    }

    await waitFor(() => session.progress().pending === 0 && session.progress().failed === 0, 3000);
    for (let page = 0; page < 3; page += 1) {
      const prose = session.pageBlocks(page).filter((state) => state.block.role === 'prose');
      const painted = prose.filter((state) => state.paint === true).length;
      expect(prose.length).toBeGreaterThan(0);
      expect(painted / prose.length).toBeGreaterThanOrEqual(0.97);
    }
    expect(session.progress().failed).toBe(0);
  });

  it('keeps short labels, numbers and furniture instead of failing them', async () => {
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: segments[0]?.text ?? '' };
    });
    const session = sessionOf(engine);
    session.addPage(0, {
      ...layoutOf('Data quality'),
      blocks: [
        block('Data quality', { role: 'label' }),
        block('48', { role: 'cell' }),
        block('Page 3', { role: 'furniture' }),
      ],
    });

    await waitFor(() => session.progress().pending === 0);
    const states = session.pageBlocks(0);
    expect(states.every((state) => state.state === 'done')).toBe(true);
    expect(states.every((state) => state.intentionallyKept === true)).toBe(true);
    expect(session.progress().failed).toBe(0);
    expect(session.progress().done).toBe(3);
  });

  it('keeps numeric and notation text even when its role is prose or a heading', async () => {
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: segments[0]?.text ?? '' };
    });
    const session = sessionOf(engine);
    session.addPage(0, {
      ...layoutOf('Measurement'),
      blocks: [
        block('TS 0.87 0.91 0.83', { role: 'prose' }),
        block('ε=0.1', { role: 'heading' }),
        block('0.5', { role: 'caption' }),
      ],
    });

    await waitFor(() => session.progress().pending === 0);
    const states = session.pageBlocks(0);
    expect(states.every((state) => state.state === 'done')).toBe(true);
    expect(states.every((state) => state.intentionallyKept === true)).toBe(true);
    expect(session.progress().failed).toBe(0);
  });

  it('fails a three-word prose echo instead of keeping it as done', async () => {
    const source = 'Method baseline comparison';
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: source };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf(source));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'failed');
    const state = session.pageBlocks(0)[0];
    expect(state?.state).toBe('failed');
    expect(state?.intentionallyKept).not.toBe(true);
    expect(session.progress().failed).toBe(1);
    expect(session.progress().done).toBe(0);
  });

  it('counts a finished but invisible block separately from pending', async () => {
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: '評価訳' };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('A synthetic paragraph that should be painted normally.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    const state = session.pageBlocks(0)[0];
    if (!state) throw new Error('expected a block');
    state.paint = false;
    state.overflow = false;
    state.intentionallyKept = false;
    const progress = session.progress();
    expect(progress.invisible).toBe(1);
    expect(progress.pending).toBe(0);
    expect(progress.done).toBe(0);
  });

  it('sweeps an unpainted prose block even when it was marked kept', async () => {
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: '評価訳' };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('A synthetic paragraph that should be painted normally.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    const state = session.pageBlocks(0)[0];
    if (!state) throw new Error('expected a block');
    state.paint = false;
    state.intentionallyKept = true;
    expect(session.sweepIncompleteBlocks()).toBe(1);
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done' && state.paint);
    expect(state.intentionallyKept).toBe(false);
  });

  it('does not count a failed block as overflow', async () => {
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: segments[0]?.text ?? '', error: true };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('A short paragraph of source text.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'failed');
    expect(session.pageBlocks(0)[0]?.overflow).toBe(false);
    expect(session.progress().failed).toBe(1);
    expect(session.progress().overflowed).toBe(0);
  });

  it('fails a block with no translation pieces instead of marking it done', async () => {
    let calls = 0;
    const engine = engineOf(async function* (segments) {
      calls += 1;
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: 'should not run' };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('   '));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'failed');
    expect(calls).toBe(0);
    expect(session.pageBlocks(0)[0]?.overflow).toBe(false);
    expect(session.progress().failed).toBe(1);
    expect(session.progress().overflowed).toBe(0);
  });

  it('does not rewrite a block that is already in the target language', async () => {
    let calls = 0;
    const engine = engineOf(async function* (segments) {
      calls += 1;
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: 'paraphrase' };
    });
    const session = sessionOf(engine, { target: 'en' });
    session.addPage(
      0,
      layoutOf('The collector walks the document rather than selecting tags on this page.'),
    );
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    expect(calls).toBe(0);
    expect(session.pageBlocks(0)[0]?.translation).toBe('');
    expect(session.pageBlocks(0)[0]?.paint).toBe(false);
  });

  it('keeps the previous cover until the new translation arrives', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const engine = engineOf(async function* (segments) {
      calls += 1;
      const id = segments[0]?.id ?? 'b1';
      if (calls === 1) {
        yield { id, final: '訳' };
        return;
      }
      await gate;
      yield { id, final: '译文' };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('A short paragraph of source text for the cover to keep.'));
    await waitFor(() => session.pageBlocks(0)[0]?.translation === '訳');
    session.setTargetLanguage('zh-hans', 'polite');
    expect(session.pageBlocks(0)[0]?.translation).toBe('訳');
    expect(session.pageBlocks(0)[0]?.paint).toBe(true);
    release();
    await waitFor(() => session.pageBlocks(0)[0]?.translation === '译文');
  });

  it('re-queues a block when the engine preempts instead of failing it', async () => {
    let calls = 0;
    const engine = engineOf(async function* (segments) {
      calls += 1;
      if (calls === 1) throw abortError();
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: '訳' };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('A short paragraph of source text on the visible page.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    expect(calls).toBe(2);
    expect(session.pageBlocks(0)[0]?.translation).toBe('訳');
    expect(session.progress().failed).toBe(0);
  });

  it('dispatches a jumped-to page next without abandoning the running block or the document', async () => {
    const release = Promise.withResolvers<void>();
    const requests: { text: string; priority: number; eager: boolean; signal: AbortSignal }[] = [];
    const engine = engineOf(async function* (segments, options) {
      const { text, id } = segments[0]!;
      requests.push({
        text,
        priority: options.priority,
        eager: options.eager === true,
        signal: options.signal,
      });
      if (requests.length === 1) await release.promise;
      yield { id, final: '訳文です。' };
    });
    const session = sessionOf(engine, { concurrency: 1 });
    const first = 'The first paragraph is still being translated.';
    const next = 'The next paragraph waits on the same page.';
    const middle = 'This page should come before the last background page.';
    const jumped = 'This is the paragraph that the reader jumped to.';
    session.addPage(0, { ...layoutOf(first), blocks: [block(first), block(next)] });
    session.addPage(3, layoutOf(middle));
    session.addPage(23, layoutOf(jumped));
    session.focusPage(23);
    expect(requests.map(({ text }) => text)).toEqual([first]);
    release.resolve();
    await waitFor(() => session.progress().pending === 0);
    expect(requests.map(({ text }) => text)).toEqual([first, jumped, next, middle]);
    expect(requests.every(({ signal }) => !signal.aborted)).toBe(true);
    expect(requests[1]).toMatchObject({ eager: true, priority: pdfRequestPriority(0, 'prose') });
    expect(requests[2]?.priority).toBeGreaterThan(requests[1]!.priority);
    expect(session.progress()).toMatchObject({ done: 4, failed: 0 });
  });

  it('prioritizes a later focused page at the next free slot without interrupting a running translation', async () => {
    const release = Promise.withResolvers<void>();
    const scheduler = new JobScheduler(1);
    const runtime = new FakeRuntime(() => '翻訳された文章です。');
    const complete = runtime.complete.bind(runtime);
    const prompts: string[] = [];
    let interrupted = false;
    runtime.complete = async (request) => {
      prompts.push(request.prompt);
      if (prompts.length === 1) {
        await release.promise;
        interrupted = request.signal.aborted;
      }
      return complete(request);
    };
    const engine = new RoutingEngine({
      plamo: new SakuttoTranslationEngine(runtime, { scheduler }),
      plamoSupports: () => true,
      chrome: null,
      chromeSupport: async () => 'unavailable',
    });
    const session = sessionOf(engine, { concurrency: 3, pageLookahead: 1 });
    try {
      session.addPage(1, layoutOf('The original paragraph is still running.'));
      await waitFor(() => prompts.length === 1);
      session.addPage(2, layoutOf('The background paragraph is waiting.'));
      session.focusPage(11);
      session.addPage(11, layoutOf('The reader jumped to this paragraph.'));
      await waitFor(() => scheduler.pendingCount === 2);
      release.resolve();
      await waitFor(() => session.progress().pending === 0);
      expect(interrupted).toBe(false);
      expect(prompts).toHaveLength(3);
      expect(prompts[1]).toContain('The reader jumped');
      expect(session.progress()).toMatchObject({ done: 3, failed: 0 });
    } finally {
      release.resolve();
      session.dispose();
    }
  });

  it('fills the free slot in page order while a long first-page block is still decoding', async () => {
    const release = Promise.withResolvers<void>();
    const started: string[] = [];
    let active = 0;
    let peak = 0;
    const engine = engineOf(async function* (segments) {
      const { text, id } = segments[0]!;
      started.push(text);
      peak = Math.max(peak, ++active);
      try {
        if (started.length === 1) await release.promise;
        yield { id, final: '訳文です。' };
      } finally {
        active -= 1;
      }
    });
    const session = sessionOf(engine, { concurrency: 2, pageLookahead: 2 });
    const slow = 'The first page has a very long paragraph.';
    const title = 'The short title on this page.';
    const second = 'This paragraph is on the next page.';
    const third = 'The final paragraph on the third page.';
    try {
      session.addPage(0, { ...layoutOf(slow), blocks: [block(slow), block(title)] });
      session.addPage(2, layoutOf(third));
      session.addPage(1, layoutOf(second));
      await waitFor(() => session.pageBlocks(2)[0]?.state === 'done');
      expect(started).toEqual([slow, title, second, third]);
      expect(session.pageBlocks(0)[0]?.state).toBe('running');
      expect(peak).toBe(2);
    } finally {
      release.resolve();
    }
    await waitFor(() => session.progress().done === 4);
  });

  it('keeps the retry budget and cache bypass when a focus change preempts a retry', async () => {
    const retry = Promise.withResolvers<void>();
    const bypass: boolean[] = [];
    const engine = engineOf(async function* (segments, options) {
      const { text, id } = segments[0]!;
      if (text.includes('destination')) {
        yield { id, final: '訳文です。' };
        return;
      }
      bypass.push(options.bypassCache === true);
      if (bypass.length === 2) {
        await retry.promise;
        throw abortError();
      }
      yield { id, final: text, error: true };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('The source text cannot be translated.'));
    await waitFor(() => bypass.length === 2);
    session.focusPage(23);
    session.addPage(23, layoutOf('The destination is the current page.'));
    retry.resolve();
    await waitFor(() => session.progress().pending === 0);
    // The interrupted retry is resumed, not reset to an initial request.
    expect(bypass).toEqual([false, true, true, true]);
    expect(session.progress()).toMatchObject({ done: 1, failed: 1 });
    expect(session.sweepIncompleteBlocks()).toBe(0);
  });

  it('does not retry an obsolete request after OCR replaces a running page', async () => {
    const release = Promise.withResolvers<void>();
    const started: string[] = [];
    const engine = engineOf(async function* (segments) {
      const { text, id } = segments[0]!;
      started.push(text);
      if (started.length === 1) {
        await release.promise;
        throw abortError();
      }
      yield { id, final: '訳文です。' };
    });
    const session = sessionOf(engine);
    const old = 'The native text is being translated.';
    const hybrid = 'The recognized text has replaced the native page.';
    session.addPage(0, { ...layoutOf(old), blocks: [block(old), block('The old footer.')] });
    session.replacePage(0, layoutOf(hybrid));
    release.resolve();
    await waitFor(() => session.progress().done === 1);
    expect(started).toEqual([old, hybrid]);
    expect(session.pageBlocks(0)[0]?.block.text).toBe(hybrid);
  });

  it('fills unused parallel slots from a bounded following-page window', async () => {
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const engine = engineOf(async function* (segments) {
      const text = segments[0]?.text ?? '';
      started.push(text);
      await gate;
      yield { id: segments[0]?.id ?? 'b1', final: '訳' };
    });
    const session = sessionOf(engine, { concurrency: 4, pageLookahead: 1 });
    session.addPage(0, {
      ...layoutOf('Page zero keeps one slot busy.'),
      blocks: [block('Page zero keeps one slot busy.')],
    });
    session.addPage(1, {
      ...layoutOf('Page one first paragraph.'),
      blocks: [
        block('Page one first paragraph.'),
        block('Page one second paragraph.'),
        block('Page one third paragraph.'),
      ],
    });
    session.addPage(2, layoutOf('Page two waits outside the lookahead window.'));

    await waitFor(() => started.length >= 4);
    expect(started[0]).toContain('Page zero');
    expect(started.filter((text) => text.includes('Page one'))).toHaveLength(3);
    expect(started.some((text) => text.includes('Page two'))).toBe(false);

    release();
    await waitFor(() => started.length >= 5);
    expect(started[4]).toContain('Page two');
    await waitFor(() =>
      [0, 1, 2].every((page) => session.pageBlocks(page).every(isPdfBlockSettled)),
    );
  });

  it('holds later pages until the gate page is down to its running tail', async () => {
    const started: string[] = [];
    let releaseEarly!: () => void;
    let releaseTailOne!: () => void;
    let releaseTailTwo!: () => void;
    let releaseLater!: () => void;
    const earlyGate = new Promise<void>((resolve) => {
      releaseEarly = resolve;
    });
    const tailOneGate = new Promise<void>((resolve) => {
      releaseTailOne = resolve;
    });
    const tailTwoGate = new Promise<void>((resolve) => {
      releaseTailTwo = resolve;
    });
    const laterGate = new Promise<void>((resolve) => {
      releaseLater = resolve;
    });
    const engine = engineOf(async function* (segments) {
      const text = segments[0]?.text ?? '';
      started.push(text);
      if (text.includes('Early')) await earlyGate;
      if (text === 'Tail one.') await tailOneGate;
      if (text === 'Tail two.') await tailTwoGate;
      if (text.includes('Later')) await laterGate;
      yield { id: segments[0]?.id ?? 'b1', final: '訳' };
    });
    const session = sessionOf(engine, { concurrency: 8, pageLookahead: 1 });
    session.addPage(0, {
      ...layoutOf('Early one.'),
      blocks: [
        block('Early one.'),
        block('Early two.'),
        block('Early three.'),
        block('Tail one.'),
        block('Tail two.'),
      ],
    });
    session.addPage(1, {
      ...layoutOf('Later one.'),
      blocks: [
        block('Later one.'),
        block('Later two.'),
        block('Later three.'),
        block('Later four.'),
        block('Later five.'),
      ],
    });

    await waitFor(() => started.length >= 5);
    expect(started.some((text) => text.includes('Later'))).toBe(false);

    releaseEarly();
    await waitFor(() =>
      session
        .pageBlocks(0)
        .slice(0, 3)
        .every((state) => state.state === 'done'),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started.some((text) => text.includes('Later'))).toBe(false);
    expect(
      session
        .pageBlocks(0)
        .slice(3)
        .map((state) => state.state),
    ).toEqual(['running', 'running']);

    releaseTailOne();
    await waitFor(() => started.filter((text) => text.includes('Later')).length >= 4);
    expect(started.filter((text) => text.includes('Later'))).toHaveLength(4);
    expect(session.pageBlocks(0)[4]?.state).toBe('running');

    releaseTailTwo();
    await waitFor(() => started.filter((text) => text.includes('Later')).length >= 5);
    releaseLater();
    await waitFor(() => [0, 1].every((page) => session.pageBlocks(page).every(isPdfBlockSettled)));
  });

  it('keeps strict page order on a serial session even when lookahead is configured', async () => {
    const started: string[] = [];
    const engine = engineOf(async function* (segments) {
      started.push(segments[0]?.text ?? '');
      yield { id: segments[0]?.id ?? 'b1', final: '訳' };
    });
    const session = sessionOf(engine, { concurrency: 1, pageLookahead: 2 });
    session.addPage(0, {
      ...layoutOf('Serial first paragraph.'),
      blocks: [block('Serial first paragraph.'), block('Serial second paragraph.')],
    });
    session.addPage(1, layoutOf('Serial later page paragraph.'));

    await waitFor(() => started.length >= 3);
    expect(started).toEqual([
      'Serial first paragraph.',
      'Serial second paragraph.',
      'Serial later page paragraph.',
    ]);
  });

  it('coalesces streamed layouts but keeps the final layout synchronous', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const notifications: number[][] = [];
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, textDelta: '一' };
      yield { id, textDelta: '二' };
      await gate;
      yield { id, final: '一二三' };
    });
    const session = sessionOf(engine, {
      onChange: (pages) => notifications.push([...pages]),
    });
    session.addPage(0, layoutOf('A short paragraph of source text.'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    notifications.length = 0;

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(notifications).toEqual([[0]]);
    expect(session.pageBlocks(0)[0]?.fit).not.toBeNull();

    release();
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'done');
    const state = session.pageBlocks(0)[0];
    expect(state?.translation).toBe('一二三');
    expect(state?.fit?.lines.join('')).toBe('一二三');
    expect(state?.paint).toBe(true);
  });

  it('finishes an earlier page before starting a later page', async () => {
    const started: string[] = [];
    const engine = engineOf(async function* (segments) {
      const text = segments[0]?.text ?? '';
      started.push(text);
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: '訳' };
    });
    const session = sessionOf(engine, { concurrency: 1 });
    session.addPage(0, {
      ...layoutOf('First paragraph on the page the reader can see.'),
      blocks: [
        block('First paragraph on the page the reader can see.'),
        block('Second paragraph on the same visible page.'),
      ],
    });
    session.addPage(4, layoutOf('A paragraph many pages away from the reader.'));
    await waitFor(() => started.length >= 3);
    expect(started[0]).toContain('First paragraph');
    expect(started[1]).toContain('Second paragraph');
    expect(started[2]).toContain('many pages away');
    const idx = started.findIndex((entry) => entry.includes('many pages away'));
    expect(idx).toBe(2);
  });

  it('fails a block whose output still echoes the English source', async () => {
    const source = 'Method A compares each synthetic configuration when the stream is classified.';
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: source };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf(source));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'failed');
    expect(translationEchoesSource(source, source, 'ja')).toBe(true);
    expect(session.progress().failed).toBe(1);
    expect(session.progress().done).toBe(0);
  });

  it('counts an overflow marker toward progress once the translation is delivered', () => {
    const layout = layoutOf('A short label');
    const states = layout.blocks.map((block) => ({
      block,
      state: 'done' as const,
      translation: 'あ'.repeat(200),
      engine: null,
      fit: null,
      paint: false,
      overflow: true,
    }));
    expect(countsTowardProgress(states[0]!)).toBe(true);
  });

  it('does not count a failed echo as progress', async () => {
    const engine = engineOf(async function* (segments) {
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: segments[0]?.text ?? '' };
    });
    const session = sessionOf(engine);
    session.addPage(0, layoutOf('Left column body text that must reach the target language.'));
    await waitFor(() => session.pageBlocks(0)[0]?.state === 'failed');
    const state = session.pageBlocks(0)[0];
    expect(state).toBeTruthy();
    expect(countsTowardProgress(state!)).toBe(false);
  });

  it('schedules a visible-page label ahead of later-page prose', async () => {
    const seen: { text: string; priority: number; eager: boolean; preempt: boolean }[] = [];
    const engine = engineOf(async function* (segments, options) {
      seen.push({
        text: segments[0]?.text ?? '',
        priority: options.priority,
        eager: options.eager === true,
        preempt: options.preempt === true,
      });
      const id = segments[0]?.id ?? 'b1';
      yield { id, final: '訳' };
    });
    const session = sessionOf(engine, { concurrency: 8 });
    const later = layoutOf('A later page paragraph of source text for the scheduler.');
    const labelLayout = layoutOf('Abstract');
    const label = labelLayout.blocks[0];
    if (!label) throw new Error('expected a label block');
    labelLayout.blocks[0] = { ...label, role: 'label', text: 'Abstract' };
    session.addPage(2, later);
    session.addPage(0, labelLayout);
    await waitFor(() => seen.length >= 2);
    const focus = seen.find((entry) => entry.text === 'Abstract');
    const other = seen.find((entry) => entry.text.startsWith('A later page'));
    expect(focus).toBeDefined();
    expect(other).toBeDefined();
    expect(focus?.priority ?? 0).toBeLessThan(other?.priority ?? 0);
    expect(focus?.eager).toBe(true);
    expect(focus?.preempt).toBe(true);
    expect(other?.eager).toBe(false);
    expect(focus?.priority ?? 0).toBeGreaterThanOrEqual(0);
    expect(focus?.priority ?? 0).toBeLessThanOrEqual(MAX_PRIORITY);
    expect(other?.priority ?? 0).toBeGreaterThanOrEqual(0);
    expect(other?.priority ?? 0).toBeLessThanOrEqual(MAX_PRIORITY);
  });
});

describe('PDF reader scheduling policy', () => {
  it('uses wide local-server concurrency without inventing an in-browser tier', () => {
    expect(pdfReaderConcurrencyFor(null, 'local-server', 8)).toBe(32);
    expect(pdfReaderConcurrencyFor(null, 'local-server', 4)).toBe(16);
    expect(pdfReaderConcurrencyFor('g', 'in-browser')).toBe(32);
    expect(pdfReaderConcurrencyFor('c8', 'in-browser')).toBe(8);
    expect(pdfReaderConcurrencyFor(null, 'in-browser')).toBeUndefined();
  });

  it('enables bounded page lookahead only for the parallel in-browser GPU path', () => {
    expect(pdfReaderPageLookaheadFor('g', 'in-browser')).toBe(PDF_READER_GPU_PAGE_LOOKAHEAD);
    expect(pdfReaderPageLookaheadFor('c8', 'in-browser')).toBe(0);
    expect(pdfReaderPageLookaheadFor(null, 'in-browser')).toBe(0);
    expect(pdfReaderPageLookaheadFor(null, 'local-server')).toBe(0);
  });
});

describe('PDF request priority', () => {
  it('covers every block role', () => {
    expect(PDF_PRIORITY_ROLES).toEqual([
      'heading',
      'prose',
      'caption',
      'cell',
      'label',
      'equation',
      'figure-label',
      'code',
      'furniture',
      'identity',
    ]);
  });

  it('stays inside 0..MAX_PRIORITY for every distance and role', () => {
    const options = serializeTranslateOptions({
      tgt: 'ja',
      form: 'polite',
      priority: 0,
      signal: new AbortController().signal,
    });
    for (let distance = 0; distance <= 50; distance += 1) {
      for (const role of PDF_PRIORITY_ROLES) {
        const priority = pdfRequestPriority(distance, role);
        expect(priority, `${role} d=${String(distance)}`).toBeGreaterThanOrEqual(0);
        expect(priority, `${role} d=${String(distance)}`).toBeLessThanOrEqual(MAX_PRIORITY);
        expect(
          isEngineHostRequest({
            type: 'translate',
            requestId: 'r1',
            segments: [{ id: 'a', text: 'Hello.' }],
            options: { ...options, priority },
          }),
          `${role} d=${String(distance)} p=${String(priority)}`,
        ).toBe(true);
      }
    }
  });

  it('keeps a nearer page ahead of a farther one', () => {
    expect(pdfRequestPriority(0, 'label')).toBeLessThan(pdfRequestPriority(1, 'prose'));
    expect(pdfRequestPriority(1, 'heading')).toBeLessThan(pdfRequestPriority(2, 'caption'));
    expect(pdfRequestPriority(0, 'prose')).toBeLessThan(pdfRequestPriority(9, 'heading'));
    expect(pdfRequestPriority(0, 'prose')).toBeLessThan(pdfRequestPriority(50, 'prose'));
  });

  it('orders by page index before viewport distance', () => {
    expect(pdfPageOrderedPriority(0, 2, 'prose')).toBeLessThan(
      pdfPageOrderedPriority(1, 0, 'prose'),
    );
    expect(pdfPageOrderedPriority(1, 1, 'heading')).toBeLessThan(
      pdfPageOrderedPriority(4, 1, 'heading'),
    );
  });

  it('treats a non-finite distance as the focused page', () => {
    const options = serializeTranslateOptions({
      tgt: 'ja',
      form: 'polite',
      priority: 0,
      signal: new AbortController().signal,
    });
    for (const distance of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const priority = pdfRequestPriority(distance, 'prose');
      expect(priority).toBe(pdfRequestPriority(0, 'prose'));
      expect(priority).toBeGreaterThanOrEqual(0);
      expect(priority).toBeLessThanOrEqual(MAX_PRIORITY);
      expect(
        isEngineHostRequest({
          type: 'translate',
          requestId: 'r1',
          segments: [{ id: 'a', text: 'Hello.' }],
          options: { ...options, priority },
        }),
      ).toBe(true);
    }
  });
});

describe('isPdfBlockSettled', () => {
  it('treats done with empty text and failed as finished, not a running stream', () => {
    expect(isPdfBlockSettled({ state: 'done' })).toBe(true);
    expect(isPdfBlockSettled({ state: 'failed' })).toBe(true);
    expect(isPdfBlockSettled({ state: 'running' })).toBe(false);
    expect(isPdfBlockSettled({ state: 'queued' })).toBe(false);
    expect(isPdfBlockSettled({ state: 'idle' })).toBe(false);
  });
});
