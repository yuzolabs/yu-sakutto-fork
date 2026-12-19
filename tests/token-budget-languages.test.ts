import { describe, expect, it } from 'vitest';
import { SakuttoTranslationEngine as InBrowserEngine } from '@sakutto/core/engine/in-browser/engine';
import {
  budgetTokens,
  completionTokenBudget,
  estimateTokens,
} from '@sakutto/core/engine/text/tokens';
import type { TranslateOptions, TranslationChunk } from '@sakutto/core/engine/types';
import { collectChunks, FakeRuntime } from './support/fakes';
import { promptSource } from './support/sim-runtime';

// Articles of the Universal Declaration of Human Rights (public domain).
const ENGLISH =
  'Proclaims this Universal Declaration of Human Rights as a common standard of achievement for all peoples and all nations, to the end that every individual and every organ of society, keeping this Declaration constantly in mind, shall strive by teaching and education to promote respect for these rights and freedoms and by progressive measures, national and international, to secure their universal and effective recognition and observance, both among the peoples of Member States themselves and among the peoples of territories under their jurisdiction.';
const JAPANESE =
  '社会の各個人及び各機関が、この世界人権宣言を常に念頭に置きながら、加盟国自身の人民の間にも、また、加盟国の管轄下にある地域の人民の間にも、これらの権利と自由との尊重を指導及び教育によって促進すること並びにそれらの普遍的措置によって確保することに努力するように、すべての人民とすべての国とが達成すべき共通の基準として、この人権宣言を公布する。';
const RUSSIAN =
  'принимая во внимание, что необходимо, чтобы права человека охранялись властью закона в целях обеспечения того, чтобы человек не был вынужден прибегать, в качестве последнего средства, к восстанию против тирании и угнетения; и';
const KOREAN =
  '모든 개인과 사회 각 기관이 이 선언을 항상 유념하면서 학습 및 교육을 통하여 이러한 권리와 자유에 대한 존중을 증진하기 위하여 노력하며, 국내적 그리고 국제적인 점진적 조치를 통하여 회원국 국민들 자신과 그 관할 영토의 국민들 사이에서 이러한 권리와 자유가 보편적이고 효과적으로 인식되고 준수되도록 노력하도록 하기 위하여, 모든 사람과 국가가 성취하여야 할 공통의 기준으로서 이 세계인권선언을 선포한다.';
const TELUGU =
  'మానవుల మూలస్వత్వముల యందును, వ్యక్తుల ప్రతిపత్తి యోగ్యతలయందును, స్త్రీపురుషులకు గల సమాన స్వత్వములయందును, తమకు గల విశ్వాసమును ఐక్యరాష్ట్రములవారు ఈ శాసనపత్రమున పునఃప్రమాణీకరించి, సామాజికాభ్యుదయమును, ఉన్నత జీవిత ప్రమాణములను, విశాల స్వాతంత్ర్యమును పెంపొందించుటకు నిశ్చయించుకొనియున్నారు,';
const HINDI =
  'सभी को इस घोषणा में सन्निहित सभी अधिकारों और आज़ादियों को प्राप्त करने का हक़ है और इस मामले में जाति, वर्ण, लिंग, भाषा, धर्म, राजनीति या अन्य विचार-प्रणाली, किसी देश या समाज विशेष में जन्म, सम्पत्ति या किसी प्रकार की अन्य मर्यादा आदि के कारण भेदभाव का विचार न किया जाएगा ।';

/**
 * Output tokens the model wrote per letter token of its source (a quarter of a token for a
 * letter, half for a CJK character; digits and punctuation come back as they are): the
 * paragraph that needed most, of twelve English and twelve Japanese ones per language
 * (PLaMo 3 Translate 0.8B Q4_K_M, counted with the model's tokenizer).
 */
const MEASURED_NEED: Readonly<Record<string, number>> = {
  ja: 1.15,
  en: 1.24,
  de: 2.38,
  ko: 2.37,
  pl: 3.08,
  vi: 3.43,
  th: 3.98,
  ru: 4.27,
  hi: 6.77,
  bn: 9.51,
  ta: 10.97,
  te: 17.7,
  my: 22.61,
};

/** Tokens the tokenizer spent on one character of each script (same measurement). */
const MEASURED_SCRIPT_TOKENS: readonly (readonly [RegExp, number])[] = [
  [/\p{Script=Cyrillic}/u, 0.76],
  [/\p{Script=Hangul}/u, 1.14],
  [/\p{Script=Devanagari}/u, 1.26],
  [/\p{Script=Telugu}/u, 3.12],
];

function measuredScriptTokens(text: string): number {
  let tokens = 0;
  for (const character of text) {
    const script = MEASURED_SCRIPT_TOKENS.find(([pattern]) => pattern.test(character));
    if (script) tokens += script[1];
  }
  return tokens;
}

function options(overrides: Partial<TranslateOptions> = {}): TranslateOptions {
  return {
    tgt: 'ja',
    form: 'polite',
    priority: 10,
    signal: new AbortController().signal,
    ...overrides,
  };
}

/** The tokens a translation of `source` into `tgt` took in the measurement, at its worst. */
function measuredOutput(source: string, tgt: string): number {
  let letters = 0;
  let verbatim = 0;
  for (const character of source) {
    if (/\s/u.test(character)) continue;
    if (/[0-9]/u.test(character)) verbatim += 1;
    else if (/[!-/:-@[-`{-~]/u.test(character)) verbatim += 0.5;
    else if (
      /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(character)
    )
      letters += 0.5;
    else letters += 0.25;
  }
  return Math.ceil(verbatim + letters * (MEASURED_NEED[tgt] ?? 1));
}

/** `length` characters that never repeat, so the output does not read as a collapsed kernel. */
function writing(length: number): string {
  let text = '';
  for (let word = 0; text.length < length; word += 1) text += `w${word.toString(36)} `;
  return text.slice(0, length);
}

/**
 * A model that writes as many tokens as the measurement says the target language takes. The
 * fake runtime emits one token per character and stops at `maxTokens`, as llama.cpp does.
 */
function measuredRuntime(tgt: string, parallel = 1, backend: 'cpu-wasm' | 'webgpu' = 'cpu-wasm') {
  const runtime = new FakeRuntime(
    (prompt) => writing(measuredOutput(promptSource(prompt), tgt)),
    parallel,
    backend,
  );
  runtime.fillBudget = true;
  return runtime;
}

function failures(chunks: readonly TranslationChunk[]): TranslationChunk[] {
  return chunks.filter((chunk) => chunk.error === true || chunk.restart === true);
}

describe('token estimates by script', () => {
  it('leaves English and Japanese counts as they were', () => {
    expect(estimateTokens(ENGLISH)).toBe(Math.ceil([...ENGLISH.replace(/\s/gu, '')].length / 4));
    expect(estimateTokens(JAPANESE)).toBe(Math.ceil([...JAPANESE.replace(/\s/gu, '')].length / 2));
    for (const text of [ENGLISH, JAPANESE]) {
      const twice = Math.max(32, budgetTokens(text) * 2 + 16);
      expect(completionTokenBudget(text)).toBe(twice);
      expect(completionTokenBudget(text, undefined, 'ja')).toBe(twice);
      expect(completionTokenBudget(text, undefined, 'en')).toBe(twice);
    }
  });

  it('does not count a script the tokenizer spells out below what it takes', () => {
    for (const text of [RUSSIAN, KOREAN, HINDI, TELUGU]) {
      const measured = measuredScriptTokens(text);
      expect(estimateTokens(text)).toBeGreaterThanOrEqual(measured);
      // Close enough that packing does not send every short line on its own.
      expect(estimateTokens(text)).toBeLessThan(measured * 1.4);
    }
  });

  it('gives the translation the tokens its language takes', () => {
    for (const tgt of Object.keys(MEASURED_NEED)) {
      for (const source of [ENGLISH, JAPANESE]) {
        expect(
          completionTokenBudget(source, undefined, tgt),
          `${tgt} from ${source.slice(0, 12)}`,
        ).toBeGreaterThan(measuredOutput(source, tgt));
      }
    }
  });
});

describe('InBrowserEngine with a target language that takes many tokens', () => {
  it('finishes a paragraph in one generation, in every measured language', async () => {
    for (const tgt of Object.keys(MEASURED_NEED)) {
      const runtime = measuredRuntime(tgt);
      const engine = new InBrowserEngine(runtime);
      const chunks = await collectChunks(
        engine.translate([{ id: 'a', text: ENGLISH }], options({ tgt })),
      );

      expect(failures(chunks), tgt).toEqual([]);
      for (const request of runtime.requests) {
        expect(request.maxTokens, tgt).toBeGreaterThan(
          measuredOutput(promptSource(request.prompt), tgt),
        );
      }
    }
  });

  it('cuts a paragraph into pieces that fit one WebGPU sequence', async () => {
    const sequence = 1024;
    for (const tgt of ['ru', 'hi', 'ta', 'te', 'my']) {
      const runtime = measuredRuntime(tgt, 16, 'webgpu');
      const engine = new InBrowserEngine(runtime, { contextTokens: sequence });
      const chunks = await collectChunks(
        engine.translate([{ id: 'a', text: ENGLISH }], options({ tgt })),
      );

      expect(failures(chunks), tgt).toEqual([]);
      expect(chunks.at(-1)?.final?.length ?? 0, tgt).toBeGreaterThan(0);
      for (const request of runtime.requests) {
        const wrote = measuredOutput(promptSource(request.prompt), tgt);
        expect(estimateTokens(request.prompt) + wrote, tgt).toBeLessThanOrEqual(sequence);
      }
    }
  });

  it('keeps an English paragraph in one request for Japanese', async () => {
    const runtime = measuredRuntime('ja', 16, 'webgpu');
    const engine = new InBrowserEngine(runtime, { contextTokens: 1024 });
    await collectChunks(engine.translate([{ id: 'a', text: ENGLISH }], options()));

    expect(runtime.requests).toHaveLength(1);
    expect(promptSource(runtime.requests[0]!.prompt)).toBe(ENGLISH);
  });

  it('cuts a single Japanese sentence shorter than 120 chars when the target language needs many tokens', async () => {
    const sequence = 1024;
    const sentence =
      '地球は太陽系の第三惑星で、生命が存在することが確認されている唯一の天体であり、大気と海洋と多様な地形が長い時間をかけて相互作用しながら現在の姿を形づくり、人類の文明はその限られた資源の上に築かれてきた。';
    expect(sentence.length).toBeLessThan(120);

    for (const tgt of ['te', 'km', 'my']) {
      const runtime = measuredRuntime(tgt, 16, 'webgpu');
      const engine = new InBrowserEngine(runtime, { contextTokens: sequence });
      const chunks = await collectChunks(
        engine.translate([{ id: 'a', text: sentence }], options({ tgt })),
      );

      expect(failures(chunks), tgt).toEqual([]);
      expect(runtime.requests.length, tgt).toBeGreaterThan(0);
      expect(chunks.at(-1)?.final, tgt).not.toBe(sentence);
      for (const request of runtime.requests) {
        const wrote = measuredOutput(promptSource(request.prompt), tgt);
        expect(estimateTokens(request.prompt) + wrote, tgt).toBeLessThanOrEqual(sequence);
      }
    }
  });

  it('splits an oversized piece below 160 chars during recovery and marks truly unsplittable pieces as errors', async () => {
    const shortJapanese =
      '大気と海洋と多様な地形が長い時間をかけて相互作用しながら現在の姿を形づくり、人類の文明はその資源の上に築かれてきた。';
    const runtime = measuredRuntime('my', 16, 'webgpu');
    const engine = new InBrowserEngine(runtime, { contextTokens: 1024 });
    // Extra prompt context pushes a 56-char Japanese sentence past the remaining sequence room.
    const longContext = 'これは前の文の文脈として与えられる長い日本語の説明です。'.repeat(26);
    const recovered = await collectChunks(
      engine.translate(
        [{ id: 'a', text: shortJapanese }],
        options({ tgt: 'my', context: longContext }),
      ),
    );

    expect(failures(recovered)).toEqual([]);
    expect(runtime.requests.length).toBeGreaterThan(1);
    expect(recovered.at(-1)?.final).not.toBe(shortJapanese);

    const tinyRuntime = measuredRuntime('my', 1, 'cpu-wasm');
    const tinyEngine = new InBrowserEngine(tinyRuntime, { contextTokens: 48 });
    const unsplittable = await collectChunks(
      tinyEngine.translate([{ id: 'b', text: '短い日本語の文です。' }], options({ tgt: 'my' })),
    );

    expect(tinyRuntime.requests).toHaveLength(0);
    expect(unsplittable.at(-1)).toMatchObject({
      id: 'b',
      final: '短い日本語の文です。',
      error: true,
    });
  });
});

describe('InBrowserEngine with a source script the tokenizer spells out', () => {
  it('sends pieces whose real token count fits one WebGPU sequence', async () => {
    const sequence = 1024;
    // The template and the language tags of a prompt, counted with the tokenizer.
    const template = 45;
    for (const text of [TELUGU, HINDI, KOREAN, RUSSIAN]) {
      // Four copies: the 600 characters the engine cuts at hold two of them.
      const long = [text, text, text, text].join(' ');
      const runtime = measuredRuntime('ja', 16, 'webgpu');
      const engine = new InBrowserEngine(runtime, { contextTokens: sequence });
      const chunks = await collectChunks(engine.translate([{ id: 'a', text: long }], options()));

      expect(failures(chunks), text.slice(0, 12)).toEqual([]);
      for (const request of runtime.requests) {
        const source = promptSource(request.prompt);
        const prompt = template + measuredScriptTokens(source);
        const wrote = measuredOutput(source, 'ja');
        expect(prompt + wrote, text.slice(0, 12)).toBeLessThanOrEqual(sequence);
      }
    }
  });
});
