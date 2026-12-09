import { matchGlob } from './policy.js';

const JS_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TS_RE = /\.(?:[cm]?ts|tsx)$/;
const PY_RE = /\.py$/;
// Path-based: generated output is not the agent's own code. `.d.ts` and lockfiles are emitted by tools.
const GENERATED_PATH_RE = /(?:^|\/)(?:generated|__generated__|gen)\/|\.(?:generated|gen|min)\.[^/]+$|\.d\.ts$|(?:^|\/)[^/]*\.lock$/;
// A generator's header in the first lines (`// GENERATED from …`, `@generated`, "do not edit").
const GENERATED_HEADER_RE = /@generated|do not edit|^\s*(?:\/\/|#|\/\*+)\s*GENERATED\b/im;
// Run on comment-blanked code, so a catch holding only comments is blank inside. No two `\s*` touch, so text the PR
// author controls cannot make it backtrack.
const EMPTY_CATCH_RE = /\bcatch(?:\s*\([^()]*(?:\([^()]*\)[^()]*)*\))?\s*\{\s*\}/g;

// Longest directive key read from a multi-line block comment.
const KEY_MAX = 2048;
const JS_LINE_PATTERNS = [/eslint-disable/, /@ts-(?:ignore|expect-error|nocheck)/, /ast-grep-ignore/];
const TS_LINE_PATTERNS = [/\bas\s+any\b/g, /:\s*any\b/g];
const PY_LINE_PATTERNS = [/#\s*type:\s*ignore/, /#\s*noqa/, /#\s*pylint:\s*disable/, /ast-grep-ignore/];

/** Only JS/TS and Python files are scanned. */
export const isScannedPath = (path: string): boolean => JS_RE.test(path) || PY_RE.test(path);

export function isGeneratedFile(path: string, text: string): boolean {
  // Strings are blanked first: the marker counts only in a header comment, not in an early string literal.
  return GENERATED_PATH_RE.test(path) || GENERATED_HEADER_RE.test(blankStrings(text.split('\n', 5).join('\n'), PY_RE.test(path)));
}

/**
 * Replaces the inside of string literals (multi-line template and Python triple-quoted ones too) with `""`-style blanks,
 * keeping newlines, so a fixture quoting a suppression does not match. Comments are kept unless `blankComments` is set.
 */
export function blankStrings(text: string, python: boolean, blankComments = false): string {
  const comment = (body: string): string => (blankComments ? body.replace(/[^\n]/g, ' ') : body);
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if ((python ? c === '#' : text.startsWith('//', i))) {
      const end = text.indexOf('\n', i);
      const stop = end === -1 ? text.length : end;
      out += comment(text.slice(i, stop));
      i = stop;
    } else if (!python && text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += comment(text.slice(i, stop));
      i = stop;
    } else if (c === '"' || c === "'" || (!python && c === '`')) {
      const quote = python && text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      const multiline = quote.length === 3 || c === '`';
      let j = i + quote.length;
      while (j < text.length && !text.startsWith(quote, j) && (multiline || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
      const stop = text.startsWith(quote, j) ? j + quote.length : Math.min(j, text.length);
      out += `${quote}${text.slice(i + quote.length, stop).replace(/[^\n]/g, ' ')}`;
      i = stop;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/**
 * Every suppression with its source line. A comment directive's key is the directive with its form and rule list up to the
 * end of its comment (`eslint-disable-next-line no-console`), so narrowing or broadening it is a new suppression while
 * editing the code beside it is not; `as any` / `: any` key on the match, an empty catch on `catch`.
 * `as any` / `: any` are not looked for in test files (mocks use them).
 */
export function suppressionHits(path: string, text: string, isTest: (path: string) => boolean): Array<{ line: number; key: string; text: string }> {
  const js = JS_RE.test(path);
  const py = PY_RE.test(path);
  if ((!js && !py) || isGeneratedFile(path, text)) return [];
  const patterns = [...(js ? JS_LINE_PATTERNS : []), ...(py ? PY_LINE_PATTERNS : [])];
  // `any` is a type, so it is looked for in code only: prose like "// any value works" is not a suppression.
  const typePatterns = TS_RE.test(path) && !isTest(path) ? TS_LINE_PATTERNS : [];
  const cleaned = blankStrings(text, py);
  const code = js ? blankStrings(text, py, true) : '';
  const codeOnly = code.split('\n');
  const hits: Array<{ line: number; key: string; text: string }> = [];
  const lines = cleaned.split('\n');
  let lineStart = 0;
  lines.forEach((l, line) => {
    const text = l.trim();
    for (const p of patterns) {
      const m = p.exec(l);
      if (!m) continue;
      // A block comment's rule list can go on over later lines: read the key through its `*/` with one indexOf,
      // capped so a file of unclosed comments stays linear.
      const from = lineStart + m.index;
      // In a block comment when the comment-blanked code has the directive blanked and no `//` opens it on this line;
      // the opener may be on an earlier line.
      const lineComment = l.lastIndexOf('//', m.index);
      const inBlock = js && code[from] === ' ' && (lineComment === -1 || l.slice(lineComment, m.index).includes('*/'));
      const window = inBlock ? cleaned.slice(from, from + KEY_MAX) : l.slice(m.index);
      hits.push({ line, text, key: window.split('*/')[0]!.replace(/\s+/g, ' ').trim() });
    }
    for (const p of typePatterns) {
      for (const m of (codeOnly[line] ?? '').matchAll(p)) hits.push({ line, text, key: m[0].replace(/\s+/g, ' ') });
    }
    lineStart += l.length + 1;
  });
  if (js) {
    // Matches come in source order, so a running cursor finds each one's line in linear time.
    let line = 0;
    let pos = 0;
    for (const m of code.matchAll(EMPTY_CATCH_RE)) {
      for (; pos < m.index; pos += 1) if (code[pos] === '\n') line += 1;
      hits.push({ line, key: 'catch', text: lines[line]!.trim() });
    }
  }
  return hits;
}

/**
 * Lines in `head` carrying a suppression that `base` does not have (multiset of keys, so a moved line nets out and a
 * duplicate added next to a moved one still counts). A line counts once however many suppressions it adds.
 */
export function countSuppressionsAdded(path: string, base: string, head: string, isTest: (path: string) => boolean, excludeGlobs: readonly string[]): number {
  if (isSuppressionExcluded(path, excludeGlobs)) return 0;
  const take = (bag: Map<string, number>, k: string): boolean => {
    const left = bag.get(k) ?? 0;
    if (left > 0) bag.set(k, left - 1);
    return left > 0;
  };
  const exact = new Map<string, number>();
  const byKey = new Map<string, number>();
  for (const { key, text } of suppressionHits(path, base, isTest)) {
    exact.set(`${key}\0${text}`, (exact.get(`${key}\0${text}`) ?? 0) + 1);
    byKey.set(key, (byKey.get(key) ?? 0) + 1);
  }
  const headHits = suppressionHits(path, head, isTest);
  // Unchanged lines claim their base suppression first, so a new line above one cannot take its match.
  const unmatched = headHits.filter(({ key, text }) => {
    if (!take(exact, `${key}\0${text}`)) return true;
    take(byKey, key);
    return false;
  });
  const addedLines = new Set<number>();
  for (const { line, key } of unmatched) if (!take(byKey, key)) addedLines.add(line);
  return addedLines.size;
}

export const isSuppressionExcluded = (path: string, excludeGlobs: readonly string[]): boolean => excludeGlobs.some((g) => matchGlob(g, path));
