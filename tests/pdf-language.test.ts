import { describe, expect, it } from 'vitest';
import {
  isSameLanguage,
  pdfBlockLanguage,
  pdfPageLanguage,
  splitQuotedReferenceTitle,
} from '@/pdf/language';
import type { LayoutBlock } from '@/pdf/layout';

function block(role: LayoutBlock['role'], text: string): LayoutBlock {
  return {
    box: { x: 0, y: 0, width: 100, height: 12 },
    room: { x: 0, y: 0, width: 100, height: 12 },
    lines: [],
    text,
    role,
    fontSize: 10,
    lineHeight: 1.2,
    align: 'left',
    bold: false,
    italic: false,
    column: 0,
    advance: 100,
    writing: 0,
  };
}

describe('pdf language', () => {
  it.each([
    ['"The "hello world" problem,"', 'The "hello world" problem'],
    ['“The “hello world,” problem,”', 'The “hello world,” problem'],
  ])('extracts the outer title %s and preserves the citation separators', (quoted, title) => {
    const source = `[2] J.-P. Dupont and A. de Roux, ${quoted} Journal of Examples, 2026.`;
    const parts = splitQuotedReferenceTitle(source);
    expect(parts?.title).toBe(title);
    expect(parts && parts.before + parts.title + parts.after).toBe(source);
  });

  it.each([
    '[37] As noted by Smith, "the results are consistent with prior work," and the effect persists.',
    '[37] A. Smith, "the results are consistent," and the effect persists in 2026.',
    '[37] A. Smith, "the results are consistent," The effect persists in 2026.',
    '[37] A. Smith found that the effect persists, "even with these changes," in Journal of Examples, 2026.',
  ])('does not split numbered prose as a reference title: %s', (source) => {
    expect(splitQuotedReferenceTitle(source)).toBeNull();
  });

  it.each(['R. d. S. Santos, et al.', 'A. ˙Ic¸ ¨oz and ¨O. Devran', '——'])(
    'retains title translation for the author form %s',
    (authors) => {
      const source = `[12] ${authors}, “Automated code review in practice,” in 2025 IEEE Conference.`;
      expect(splitQuotedReferenceTitle(source)?.title).toBe('Automated code review in practice');
    },
  );

  it('treats English prose as English and skips it when the target is English', () => {
    const text = 'The collector walks the document rather than selecting tags on this page.';
    expect(pdfBlockLanguage(text)).toBe('en');
    expect(isSameLanguage(text, 'en', null)).toBe(true);
    expect(isSameLanguage(text, 'ja', null)).toBe(false);
  });

  it('uses the page language for a short label that has no words of its own', () => {
    expect(isSameLanguage('Abstract', 'en', 'en')).toBe(true);
    expect(isSameLanguage('Abstract', 'ja', 'en')).toBe(false);
  });

  it('translates short English labels on an English page instead of marking them done', () => {
    expect(isSameLanguage('Data quality', 'ja', 'en')).toBe(false);
    expect(isSameLanguage('Table 2', 'ja', 'en')).toBe(false);
    expect(isSameLanguage('Data quality', 'en', 'en')).toBe(true);
    expect(isSameLanguage('Table 2', 'en', 'en')).toBe(true);
  });

  it('does not treat Latin body as Japanese because a running header is Japanese', () => {
    const body =
      'Methodological evaluation uses cyclomatic complexity metrics across sampled modules.';
    expect(pdfBlockLanguage(body)).toBeNull();
    expect(isSameLanguage(body, 'ja', 'ja')).toBe(false);
    expect(
      pdfPageLanguage([
        block('heading', '5. 結論と今後の課題について述べる。'),
        block(
          'prose',
          'The collector walks the document rather than selecting tags on this page and keeps every paragraph.',
        ),
      ]),
    ).toBe('en');
  });
});
