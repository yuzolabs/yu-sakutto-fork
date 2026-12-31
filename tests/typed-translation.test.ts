import { describe, expect, it } from 'vitest';
import { MAX_SEGMENT_TEXT } from '@/engine/offscreen/protocol';
import {
  MAX_TYPED_CHARS,
  applyTypedChunk,
  canCopyTypedResult,
  copyTranslation,
  isTranslateShortcut,
  normalizeTypedInput,
  pdfTargetBlocked,
  planTypedTranslation,
  typedReadiness,
  typedTargetNeedsChrome,
  type TypedReadinessInput,
} from '@/shared/typed-translation';

describe('typed translation direction', () => {
  it('translates into the chosen target and offers the other half of the main pair', () => {
    expect(planTypedTranslation('ja')).toEqual({
      ok: true,
      sourceLanguage: null,
      targetLanguage: 'ja',
      other: 'en',
    });
    expect(planTypedTranslation('en').other).toBe('ja');
  });

  /**
   * The source is deliberately unset. PLaMo translates a paragraph without being told which
   * language it is in, and a guess here would be a second place to be wrong when a user
   * pastes a language the picker never offered.
   */
  it('never guesses the source language', () => {
    for (const target of ['ja', 'en', 'zh-hans', 'de'] as const) {
      expect(planTypedTranslation(target).sourceLanguage).toBeNull();
      expect(planTypedTranslation(target, 'こんにちは').sourceLanguage).toBeNull();
    }
  });

  it('falls back to Japanese for a value that is not a target language', () => {
    // The settings normalizer refuses these, so this only guards a hand-edited record.
    const plan = planTypedTranslation('xx' as never);
    expect(plan.targetLanguage).toBe('ja');
    expect(plan.other).toBe('en');
  });

  it('keeps other targets as themselves instead of forcing the pair', () => {
    const plan = planTypedTranslation('de');
    expect(plan.targetLanguage).toBe('de');
    expect(plan.other).toBe('ja');
  });
});

describe('typed automatic direction', () => {
  it.each([
    'こんにちは',
    'ありがとうございます。明日の会議は10時からです。',
    'カタカナ',
    '東京都',
    '了解',
    'ReactのuseEffectについて教えて',
    'useEffectとuseStateの違い',
    'Docker ComposeでNginxとPostgreSQLを起動',
    'iPhoneの設定',
    '「the」の使い方を教えて',
  ])('sends Japanese input to English with a Japanese target: %s', (text) => {
    const plan = planTypedTranslation('ja', text);
    expect(plan.targetLanguage).toBe('en');
    expect(plan.other).toBe('ja');
  });

  it.each([
    'Hello',
    'See you tomorrow.',
    'The word こんにちは means hello.',
    'By the Edo period, 大坂 was the city.',
    '안녕하세요',
    '我们明天见面吧',
    '今天天气很好，我们去公园散步。',
    'Guten Morgen, wir treffen uns morgen.',
    '12345 !?',
    '',
  ])('keeps a Japanese target for other input: %s', (text) => {
    expect(planTypedTranslation('ja', text).targetLanguage).toBe('ja');
  });

  it('sends English input to Japanese with an English target', () => {
    for (const text of ['Hello', 'What time is the meeting?', 'The word こんにちは means hello.']) {
      expect(planTypedTranslation('en', text).targetLanguage).toBe('ja');
    }
    expect(planTypedTranslation('en', 'こんにちは').targetLanguage).toBe('en');
  });

  it('keeps an English target for other Latin languages', () => {
    for (const text of [
      'Guten Morgen, wir treffen uns morgen.',
      'Bonjour, je suis là.',
      'Hola, gracias por todo.',
      'Tôi không biết',
    ]) {
      expect(planTypedTranslation('en', text).targetLanguage).toBe('en');
    }
  });

  it('flips input already in another target language to Japanese', () => {
    expect(planTypedTranslation('ko', '안녕하세요').targetLanguage).toBe('ja');
    expect(planTypedTranslation('zh-hans', '我们明天见面吧').targetLanguage).toBe('ja');
    expect(planTypedTranslation('ko', 'こんにちは').targetLanguage).toBe('ko');
  });

  it('keeps Easy Japanese for Japanese input', () => {
    expect(planTypedTranslation('ja-easy', 'こんにちは').targetLanguage).toBe('ja-easy');
  });

  it('keeps a target picked for this text', () => {
    expect(planTypedTranslation('ja', 'こんにちは', 'ja').targetLanguage).toBe('ja');
    expect(planTypedTranslation('de', 'こんにちは', 'de').targetLanguage).toBe('de');
  });

  it('swaps back to the detected language', () => {
    expect(planTypedTranslation('de', 'See you tomorrow.').other).toBe('en');
  });
});

describe('typed readiness gate', () => {
  const base: TypedReadinessInput = { consent: true, modelState: 'loaded', plamoReady: true };

  it('translates once the model is loaded and consent is recorded', () => {
    expect(typedReadiness(base)).toBe('ready');
  });

  it('asks for consent before doing anything else', () => {
    expect(typedReadiness({ ...base, consent: false })).toBe('no-consent');
    // Consent comes first even when the model is missing, so the onboarding gate is the one
    // the user sees rather than a download button they are not allowed to press.
    expect(typedReadiness({ consent: false, modelState: 'absent', plamoReady: false })).toBe(
      'no-consent',
    );
  });

  it('names the setup step before the model can run', () => {
    expect(typedReadiness({ ...base, modelState: 'absent', plamoReady: false })).toBe(
      'model-absent',
    );
    expect(typedReadiness({ ...base, modelState: 'partial', plamoReady: false })).toBe(
      'model-partial',
    );
    for (const state of ['downloading', 'verifying', 'loading'] as const) {
      expect(typedReadiness({ ...base, modelState: state, plamoReady: false })).toBe('model-busy');
    }
    expect(typedReadiness({ ...base, modelState: 'error', plamoReady: false })).toBe('model-error');
  });

  it('treats a stored file as ready even before the runtime reports it loaded', () => {
    for (const state of ['ready', 'loaded'] as const) {
      expect(typedReadiness({ ...base, modelState: state, plamoReady: false })).toBe('ready');
    }
  });

  it('translates when a local server is ready even if no GGUF file is on disk', () => {
    expect(typedReadiness({ ...base, modelState: 'absent', plamoReady: true })).toBe('ready');
  });

  it('ignores a GGUF download when the engine source is a local server', () => {
    expect(
      typedReadiness({
        consent: true,
        modelState: 'downloading',
        plamoReady: false,
        engineSource: 'local-server',
      }),
    ).toBe('ready');
    expect(
      typedReadiness({
        consent: false,
        modelState: 'downloading',
        plamoReady: false,
        engineSource: 'local-server',
      }),
    ).toBe('no-consent');
  });

  it('never offers the built-in translator for typed text', () => {
    // A Chrome-only target has no PLaMo path. The page is refused in the UI instead of
    // quietly switching engines, which would show a non-PLaMo translation in a PLaMo box.
    expect(typedTargetNeedsChrome('pt')).toBe(true);
    expect(typedTargetNeedsChrome('ja')).toBe(false);
    expect(typedTargetNeedsChrome('de')).toBe(false);
  });
});

describe('PDF handoff target gate', () => {
  it('allows a Chrome-only target when the built-in translator path exists', () => {
    expect(pdfTargetBlocked('cs', true)).toBe(false);
    expect(pdfTargetBlocked('pt', true)).toBe(false);
    expect(pdfTargetBlocked('ja', true)).toBe(false);
  });

  it('blocks a Chrome-only target only on a browser without the built-in translator', () => {
    expect(pdfTargetBlocked('cs', false)).toBe(true);
    expect(pdfTargetBlocked('de', false)).toBe(false);
    expect(pdfTargetBlocked('ja', false)).toBe(false);
  });
});

describe('typed input', () => {
  it('normalizes line endings and horizontal runs but keeps blank-line structure', () => {
    expect(normalizeTypedInput('a\r\nb\r\n\r\nc')).toBe('a\nb\n\nc');
    expect(normalizeTypedInput('  two   spaces\tand a tab  ')).toBe('two spaces and a tab');
    expect(normalizeTypedInput('line\nnext')).toBe('line\nnext');
    expect(normalizeTypedInput('')).toBe('');
    expect(normalizeTypedInput('   \n  ')).toBe('');
  });

  it('keeps the per-request ceiling in step with the engine protocol', () => {
    // A longer typed segment would be rejected before it reached the model.
    expect(MAX_TYPED_CHARS).toBe(MAX_SEGMENT_TEXT);
    expect(MAX_TYPED_CHARS).toBe(100_000);
  });

  it('still accepts a 20,000-character paste that used to be the ceiling', () => {
    const previousCeiling = 'x'.repeat(20_000);
    expect(normalizeTypedInput(previousCeiling)).toHaveLength(20_000);
    expect(previousCeiling.length).toBeLessThanOrEqual(MAX_TYPED_CHARS);
  });
});

describe('the run shortcut', () => {
  it('runs on Ctrl+Enter and Cmd+Enter', () => {
    expect(isTranslateShortcut({ key: 'Enter', ctrlKey: true })).toBe(true);
    expect(isTranslateShortcut({ key: 'Enter', metaKey: true })).toBe(true);
  });

  it('leaves a plain Enter to insert a line break', () => {
    // The box is for paragraphs, so Enter has to keep its normal meaning.
    expect(isTranslateShortcut({ key: 'Enter' })).toBe(false);
    expect(isTranslateShortcut({ key: 'Enter', shiftKey: true } as never)).toBe(false);
  });

  it('never fires from an IME composition or with Alt held', () => {
    expect(isTranslateShortcut({ key: 'Enter', ctrlKey: true, isComposing: true })).toBe(false);
    expect(isTranslateShortcut({ key: 'Enter', ctrlKey: true, altKey: true })).toBe(false);
  });

  it('ignores every other key', () => {
    expect(isTranslateShortcut({ key: 'a', ctrlKey: true })).toBe(false);
    expect(isTranslateShortcut({ key: 'Tab', ctrlKey: true })).toBe(false);
  });
});

describe('copying a translation', () => {
  it('copies the text when the clipboard accepts it', async () => {
    const written: string[] = [];
    const ok = await copyTranslation('訳文', {
      writeText: async (text) => {
        written.push(text);
      },
    });
    expect(ok).toBe(true);
    expect(written).toEqual(['訳文']);
  });

  it('reports a refused clipboard instead of throwing', async () => {
    expect(
      await copyTranslation('訳文', {
        writeText: async () => {
          throw new Error('NotAllowedError');
        },
      }),
    ).toBe(false);
    expect(await copyTranslation('訳文', null)).toBe(false);
    expect(await copyTranslation('   ', { writeText: async () => undefined })).toBe(false);
    expect(await copyTranslation('Hello.', { writeText: async () => undefined }, true)).toBe(false);
  });
});

describe('typed error chunks', () => {
  it('treats an error final as a failure instead of a translation', () => {
    const streamed = applyTypedChunk(
      { text: '', failed: false },
      { id: 'typed', textDelta: 'Hello.', engine: 'plamo' },
    );
    expect(streamed).toEqual({ text: 'Hello.', failed: false });

    const failed = applyTypedChunk(streamed, {
      id: 'typed',
      final: 'Hello.',
      engine: 'plamo',
      error: true,
    });
    expect(failed).toEqual({ text: '', failed: true });
    expect(canCopyTypedResult(failed.text, failed.failed)).toBe(false);
  });

  it('keeps a successful final copyable', () => {
    const done = applyTypedChunk(
      { text: 'こん', failed: false },
      { id: 'typed', final: 'こんにちは', engine: 'plamo' },
    );
    expect(done).toEqual({ text: 'こんにちは', failed: false });
    expect(canCopyTypedResult(done.text, done.failed)).toBe(true);
  });
});
