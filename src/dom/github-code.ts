import { looksLikeCodeLine } from '@sakutto/pdf/layout';
import { hasCjkProse } from '@sakutto/pdf/prose-detect';

const CODE_ROW = 'div.react-file-line';
const FILE_BODY = '.react-code-file-contents, .react-code-lines';
// A single surviving file marker is enough to protect a subtree. Translating a
// comment requires the stronger row and token checks below.
const CODE_REGION = [
  FILE_BODY,
  CODE_ROW,
  '.react-code-text',
  '[data-testid="code-cell"]',
  '[id^="LC"]',
].join(', ');
const PAGE_PROSE =
  '.markdown-body, header, nav, footer, aside, button, [role="navigation"], [role="dialog"], [role="button"]';
const CODE_LINE_ID = /^LC\d+$/u;
const CONFIG_FILE = /\.(?:cfg|ini)$/iu;
const SECTION = /^\[[^\]\r\n]+\]\s*(?:[#;].*)?$/u;
const CONFIG_KEY = /^[\p{L}\p{M}\p{N}_.[\] \t-]+$/u;
const EXPLANATION =
  /^(?:notes?|tips?|hint|warning|caution|important|todo|fixme|example)\s*:\s*\p{L}[\p{L}\p{M}'’-]*\s+\p{L}/iu;
export const GITHUB_CODE_COMMENT = 'span.pl-c';

// Syntax highlighters also mark compiler directives and disabled code as comments.
// Check the payload after stripping delimiters, including on inline comments.
const DIRECTIVE =
  /^(?:@|!|-\*-|go:|type\s*:|frozen_string_literal\s*:|(?:eslint|prettier|tslint|nolint|noqa|pragma|pylint|mypy|fmt|clang-format)\b)/iu;
const STATEMENT =
  /^(?:return|yield|import|export|from\s+\S+\s+import|require|const|let|var|def|function|class|echo|git|npm|pnpm|pip|sudo|[GM]\d+|[A-Z]+_[A-Z_]+)\s/u;
const CODE_SYNTAX = /[={}]|;\s*$|(?:^|\s)--?\w|\w\(/u;
const BLOCK_HEADER =
  /^(?:async\s+)?(?:if|elif|else|for|while|with|def|class|try|except|finally|match|case)\b/u;
const WORD_PAIR = /(?:^|\s)\p{L}[\p{L}\p{M}'’-]*\s+\p{L}[\p{L}\p{M}'’-]*(?=$|[\s.,:;!?])/u;

/** Require evidence of prose before translating automatically. Selection stays independent. */
function isGitHubCommentProse(source: string): boolean {
  if (DIRECTIVE.test(source) || STATEMENT.test(source) || CODE_SYNTAX.test(source)) return false;
  // A colon can introduce a configuration example as well as a code block.
  if (source.endsWith(':') && BLOCK_HEADER.test(source)) return false;
  if (looksLikeCodeLine(source)) return false;
  // Short explanations such as "Enable heating" need only two words. Use the
  // existing sentence-length check for scripts that do not separate words.
  if (WORD_PAIR.test(source) || hasCjkProse(source)) return true;
  // Quoted options can interrupt a sentence after a model number. Count the
  // words inside them only when a word also introduces a quote.
  return (
    /(?:^|\s)\p{L}+\s+\p{Quotation_Mark}/u.test(source) &&
    WORD_PAIR.test(source.replace(/\p{Quotation_Mark}/gu, ' '))
  );
}

// Unhighlighted files can still be code. Only known prose filenames opt out.
function isGitHubProseFile(pathname: string): boolean {
  const name = pathname.slice(pathname.lastIndexOf('/') + 1);
  return /\.(?:txt|text)$/iu.test(name) || /^(?:LICENSE|COPYING|NOTICE|AUTHORS)$/u.test(name);
}

export function isGitHubCodeFileView(document: Document | null): boolean {
  const location = document?.location;
  return (
    location?.hostname === 'github.com' &&
    /^\/[^/]+\/[^/]+\/blob\/.+/u.test(location.pathname) &&
    !isGitHubProseFile(location.pathname)
  );
}

/** The caller has already scoped the walk to a GitHub file URL. */
export function isGitHubCodeRegion(element: Element): boolean {
  return element.matches(CODE_REGION);
}

/** Unknown file markup must never fall through to generic div translation. */
export function isGitHubPageProse(element: Element): boolean {
  if (element.closest(CODE_REGION)) return false;
  if (element.closest(PAGE_PROSE)) return true;
  // A paragraph beside a recognized viewer is page copy. If the viewer itself
  // disappears, only the positively identified UI and preview above are safe.
  const paragraph = element.closest('p, h1, h2, h3, h4, h5, h6');
  const viewer = paragraph?.parentElement?.querySelector(`${FILE_BODY}, ${CODE_ROW}`);
  return !!viewer && (viewer.matches(FILE_BODY) || isGitHubCodeRow(viewer));
}

function isGitHubCodeRow(element: Element): boolean {
  if (!element.matches(CODE_ROW) || !isGitHubCodeFileView(element.ownerDocument)) return false;
  // GitHub's non-virtualized file view can omit data-testid; its code text rows keep LC<number>.
  return (
    element.getAttribute('data-testid') === 'code-cell' ||
    (element.classList.contains('react-code-text') && CODE_LINE_ID.test(element.id))
  );
}

export function isGitHubCodeComment(element: Element): boolean {
  if (!element.matches(GITHUB_CODE_COMMENT)) return false;
  const row = element.closest(CODE_ROW);
  if (!row || !isGitHubCodeRow(row)) return false;
  const outerComment = element.parentElement?.closest(GITHUB_CODE_COMMENT) ?? null;
  return !row.contains(outerComment);
}

// Use the normal page block only when the comment is the sole content of the
// line. A mixed line must never lend code or indentation to a translated span.
export function githubCommentRow(comment: Element): Element | null {
  const row = comment.parentElement;
  return row && row.childNodes.length === 1 && isGitHubCodeRow(row) ? row : null;
}

// Recheck the markup when the page session rebuilds a block after a DOM change.
export function githubCommentForBlock(block: Element): Element | null {
  if (isGitHubCodeComment(block)) return block;
  const child = block.firstElementChild;
  return child && githubCommentRow(child) === block && isGitHubCodeComment(child) ? child : null;
}

/** Keep indentation outside the segment. A trailing comment on code is not a full line. */
export function standaloneCommentRow(comment: Element): Element | undefined {
  const row = comment.parentElement;
  if (!row || !isGitHubCodeRow(row)) return undefined;
  for (const node of row.childNodes) {
    if (node !== comment && (node.nodeType !== Node.TEXT_NODE || node.textContent?.trim())) {
      return undefined;
    }
  }
  return row;
}

// In the virtualized viewer each code cell lives in its own wrapper. Sibling
// wrappers can skip unmounted rows, so also check their source line numbers.
export function previousCodeRow(row: Element): Element | null {
  const wrapper = row.closest('.react-code-line-contents');
  const sibling = wrapper ? wrapper.previousElementSibling : row.previousElementSibling;
  if (!sibling) return null;
  const previous = wrapper
    ? sibling.matches('.react-code-line-contents') && sibling.querySelector(CODE_ROW)
    : sibling;
  if (!previous || !isGitHubCodeRow(previous)) return null;
  if (!wrapper && !CODE_LINE_ID.test(previous.id) && !CODE_LINE_ID.test(row.id)) return previous;
  return CODE_LINE_ID.test(previous.id) && row.id === `LC${Number(previous.id.slice(2)) + 1}`
    ? previous
    : null;
}

const COMMENT_START = /^\s*(?:(?:<!--|\(\*+|\{-+|\/\*+!?|\/{2,}!?|--+|[#;%*]+)\s*)?/u;
const COMMENT_END = /(?:-->|\*\)|-\}|\*\/)$/u;

/** Delimiters are ignored only for classification. The ordinary page translator
 * receives the original markup and decides how to batch adjacent lines. */
export function shouldTranslateGitHubComment(comment: Element): boolean {
  const text = (comment.textContent ?? '').trim();
  if (isCommentedGitHubConfigLine(comment, text)) return false;
  const body = text.replace(COMMENT_START, '').replace(COMMENT_END, '').trim();
  if (isGitHubCommentProse(body)) return true;

  // A wrapped sentence can end with a single word. Keep isolated labels out.
  if (!/^\p{Ll}[\p{L}\p{M}'’-]+[.!?]$/u.test(body)) return false;
  const row = githubCommentRow(comment);
  const previous = row && previousCodeRow(row);
  const token = previous && githubCommentForBlock(previous);
  if (!token) return false;
  const before = (token.textContent ?? '').trim();
  return (
    !/[.!?:;]$/u.test(before) &&
    !isCommentedGitHubConfigLine(token, before) &&
    isGitHubCommentProse(before.replace(COMMENT_START, ''))
  );
}

/** Preserve commented-out settings and section headers that can be copied and enabled. */
function isCommentedGitHubConfigLine(block: Element, comment: string): boolean {
  const pathname = block.ownerDocument.location?.pathname ?? '';
  if (!CONFIG_FILE.test(pathname)) return false;
  const line = block.closest(CODE_ROW)?.textContent?.trim() ?? '';
  if (!/^[#;]/u.test(line)) return false; // An inline comment after active code.
  // A split marker or value is not a self-contained comment. Do not translate
  // fragments independently, even when one of them reads like prose.
  if (line !== comment) return true;

  const body = line.replace(/^[#;]+\s*/u, '');
  if (SECTION.test(body)) return true;
  const separator = body.search(/[:=]/u);
  if (separator < 1 || EXPLANATION.test(body)) return false;
  const key = body.slice(0, separator).trimEnd();
  if (!CONFIG_KEY.test(key)) return false;
  // A multiword introduction can end with a colon. With a value after it,
  // even a key containing spaces (e.g. "Window Title") may be a setting.
  const introduction = body.slice(separator) === ':' && /\s/u.test(key);
  return !introduction;
}
