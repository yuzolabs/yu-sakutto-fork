const SURNAME = String.raw`\p{Sk}*\p{Lu}[\p{L}\p{M}\p{Pd}\p{Sk}'’]*`;
const AUTHOR_NAME = new RegExp(
  String.raw`^(?:\p{Sk}*\p{L}\.(?:\p{Pd}\p{Lu}\.)*\s*){1,5}(?:\p{Ll}+\s+){0,3}${SURNAME}(?:\s+(?:\p{Ll}+\s+){0,3}${SURNAME}){0,4}$`,
  'u',
);

export function hasReferenceAuthors(text: string): boolean {
  const authors = text
    .trim()
    .replace(/(?<=\p{L})-\s+(?=\p{Ll})/gu, '-')
    .replace(/\s+(?=\p{Sk}+\p{Ll})/gu, '')
    .replace(/(?:,\s*|\s+)et al\.$/u, '');
  if (/^\p{Pd}{2,}$/u.test(authors)) return true; // Repeated authors in a numbered bibliography.
  return authors
    .split(/\s*,\s*(?:and\s+)?|\s+and\s+/u)
    .every((author) => AUTHOR_NAME.test(author.trim()));
}
