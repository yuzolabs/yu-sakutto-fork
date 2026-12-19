import { describe, expect, it } from 'vitest';
import {
  hasTranslatableProse,
  translationEchoesSource,
  translationRepeatsSource,
  translationStaysInSourceLanguage,
} from '@/pdf/language';

describe('translationEchoesSource', () => {
  it('rejects unchanged English when the target is Japanese', () => {
    const source =
      'Therefore it is essential to evaluate the detector with multiple configurations.';
    expect(translationEchoesSource(source, source, 'ja')).toBe(true);
    expect(
      translationEchoesSource(
        source,
        'したがって、評価器を複数の設定で評価することが不可欠です。',
        'ja',
      ),
    ).toBe(false);
  });

  it('allows intentional same-language for an English target', () => {
    const source = 'The queue grows while the reader scrolls.';
    expect(translationEchoesSource(source, source, 'en')).toBe(true);
    expect(translationEchoesSource(source, 'The queue grows while the reader scrolls.', 'en')).toBe(
      true,
    );
  });

  it('does not exempt the bench fake prefix outside the fake-engine build', () => {
    expect(__SAKUTTO_FAKE_ENGINE__).toBe(false);
    const source =
      'Therefore it is essential to evaluate the detector with multiple configurations.';
    expect(translationEchoesSource(source, `§ja§${source}`, 'ja')).toBe(true);
  });

  it('does not call ten correct German translations echoes of an English source', () => {
    const source = 'The detector compares each configuration on the same stream of tokens.';
    const translations = [
      'Der Detektor vergleicht jede Konfiguration auf demselben Tokenstrom.',
      'Der Prüfer vergleicht jede Einstellung auf derselben Tokenfolge.',
      'Das Verfahren bewertet jede Konfiguration auf dem gleichen Datenstrom.',
      'Die Erkennung vergleicht alle Einstellungen mit derselben Eingabe.',
      'Der Test vergleicht jede Variante auf demselben Ablauf von Tokens.',
      'Die Auswertung prüft jede Konfiguration auf der gleichen Tokenfolge.',
      'Das System vergleicht jede Einstellung anhand desselben Tokenstroms.',
      'Der Vergleich bewertet jede Konfiguration auf demselben Eingabestrom.',
      'Die Methode prüft jede Konfiguration mit derselben Folge von Tokens.',
      'Der Detektor bewertet alle Einstellungen auf dem gleichen Tokenstrom.',
    ];
    expect(translations).toHaveLength(10);
    expect(
      translations.filter((translation) => translationEchoesSource(source, translation, 'de')),
    ).toHaveLength(0);
    for (const translation of translations) {
      expect(translationStaysInSourceLanguage(source, translation, 'de')).toBe(false);
    }
  });

  it('still rejects an exact source echo for a Latin-script target', () => {
    const source = 'The detector compares each configuration on the same stream of tokens.';
    expect(translationEchoesSource(source, source, 'de')).toBe(true);
    expect(translationStaysInSourceLanguage(source, source, 'de')).toBe(true);
    expect(
      translationStaysInSourceLanguage(source, `${source} and then some extra words`, 'de'),
    ).toBe(true);
  });

  it('compares the title of a numbered reference when the authors and journal stay in English', () => {
    const authors = '[2] A. Example, B. Writer, C. Editor, and D. Researcher,';
    const journal = 'Journal of Research in Software and Systems, vol. 12, no. 2, 2026.';
    const title = 'Software engineering for AI systems';
    const source = `${authors} “${title},” ${journal}`;
    const translated = `${authors} 「AIシステムのためのソフトウェア工学」 ${journal}`;
    const unchanged = `${authors} "${title}" ${journal}`;
    expect(translationEchoesSource(source, translated, 'ja')).toBe(false);
    expect(translationRepeatsSource(source, translated)).toBe(false);
    expect(translationStaysInSourceLanguage(source, translated, 'ja')).toBe(false);
    expect(translationEchoesSource(source, unchanged, 'ja')).toBe(true);
    expect(translationStaysInSourceLanguage(source, unchanged, 'ja')).toBe(true);
  });

  it('can compare a translated title that begins with a quote matching the reference delimiter', () => {
    const prefix = '[2] A. Example, B. Writer, C. Editor, and D. Researcher, "';
    const suffix = '," Journal of Research in Software and Systems, 2026.';
    const source = `${prefix}Software engineering for AI systems${suffix}`;
    const output = `${prefix}"AI"を使うソフトウェアシステムの設計${suffix}`;
    expect(translationEchoesSource(source, output, 'ja')).toBe(false);
    expect(translationRepeatsSource(source, output)).toBe(false);
    expect(translationStaysInSourceLanguage(source, output, 'ja')).toBe(false);
    expect(translationEchoesSource(source, `${prefix}${suffix}`, 'ja')).toBe(true);
  });

  it('compares reference titles when the author conjunction in the output changes', () => {
    const source =
      '[2] A. Example and B. Writer, “Software engineering,” Journal of Examples, 2026.';
    const changedAuthors = source.replace(' and ', ' および ');
    expect(translationRepeatsSource(source, changedAuthors)).toBe(true);
    expect(translationEchoesSource(source, changedAuthors, 'ja')).toBe(true);
    const translated = changedAuthors.replace('Software engineering', 'ソフトウェア工学');
    expect(translationRepeatsSource(source, translated)).toBe(false);
    expect(translationEchoesSource(source, translated, 'ja')).toBe(false);
  });

  it('ignores whitespace differences in unquoted reference metadata and detects a title echo', () => {
    const reference = {
      number: '8',
      before: '  [8] Norman L. Johnson,  Adrienne W. Kemp,\n et al.  ',
      title: 'Univariate  Discrete Distributions',
      after: '.\n Third edition, Wiley,  2005.  ',
    };
    const source = reference.before + reference.title + reference.after;
    const metadata = '[8] Norman L. Johnson, Adrienne W. Kemp, et al. ';
    const imprint = '. Third edition, Wiley, 2005.';
    const translated = metadata + '一変量離散分布' + imprint;
    const echo = metadata + 'Univariate Discrete Distributions' + imprint;
    expect(translationEchoesSource(source, translated, 'ja', reference)).toBe(false);
    expect(translationRepeatsSource(source, translated, reference)).toBe(false);
    expect(translationEchoesSource(source, echo, 'ja', reference)).toBe(true);
    expect(translationRepeatsSource(source, echo, reference)).toBe(true);
  });

  it('does not call a short label, row, header or notation an echo', () => {
    for (const source of ['Data quality', '48', '1.9 s', 'INTRODUCTION', 'α = β']) {
      expect(translationEchoesSource(source, source, 'ja'), source).toBe(false);
    }
  });

  it('treats a CJK sentence as prose the echo guards can compare', () => {
    const source = '温度を測ります';
    expect(hasTranslatableProse(source)).toBe(true);
    // An unchanged CJK sentence must not be accepted into the copy cache.
    expect(translationStaysInSourceLanguage(source, source, 'en')).toBe(true);
    expect(translationEchoesSource(source, source, 'en')).toBe(true);
    // A rewritten Easy Japanese sentence stays in Japanese script and must be cacheable,
    // while an unchanged echo is still rejected.
    expect(
      translationStaysInSourceLanguage(
        '気象庁は明日朝から大雨になると発表しました。',
        'きしょうちょうは あしたの あさから つよい あめが ふると いいました。',
        'ja-easy',
      ),
    ).toBe(false);
    expect(
      translationStaysInSourceLanguage(
        '気象庁は明日朝から大雨になると発表しました。',
        '気象庁は明日朝から大雨になると発表しました。',
        'ja-easy',
      ),
    ).toBe(true);
    // A space the model added does not make a same-language answer a translation.
    expect(
      translationEchoesSource(
        '今日は寒い。明日は暖かい。',
        '今日は寒い。 明日は暖かい。',
        'zh-hant',
      ),
    ).toBe(true);
  });

  it('keeps a short CJK label out of prose', () => {
    for (const source of ['図1', '東京都', '付録', '第2章']) {
      expect(hasTranslatableProse(source), source).toBe(false);
      expect(translationStaysInSourceLanguage(source, source, 'en'), source).toBe(false);
      expect(translationEchoesSource(source, source, 'en'), source).toBe(false);
    }
  });
});
