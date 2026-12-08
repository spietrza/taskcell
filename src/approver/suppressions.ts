import { matchGlob } from './policy.js';

const JS_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TS_RE = /\.(?:[cm]?ts|tsx)$/;
const PY_RE = /\.py$/;
// Path-based: generated output is not the agent's own code. `.d.ts` and lockfiles are emitted by tools.
const GENERATED_PATH_RE = /(?:^|\/)(?:generated|__generated__|gen)\/|\.(?:generated|gen|min)\.[^/]+$|\.d\.ts$|(?:^|\/)[^/]*\.lock$/;
// A generator's header in the first lines (`// GENERATED from …`, `@generated`, "do not edit").
const GENERATED_HEADER_RE = /@generated|do not edit|^\s*(?:\/\/|#|\/\*+)\s*GENERATED\b/im;
// Each alternative is unambiguous (a line comment runs to the end of its line, a block comment cannot
// span its own `*/`), so text the PR author controls cannot make this backtrack exponentially.
const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{(?:\s|\/\/[^\n]*(?![^\n])|\/\*(?:[^*]|\*(?!\/))*\*\/)*\}/g;

const JS_LINE_PATTERNS = [/eslint-disable/, /@ts-(?:ignore|expect-error|nocheck)/, /ast-grep-ignore/];
const TS_LINE_PATTERNS = [/\bas\s+any\b/, /:\s*any\b/];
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
 * One key per suppression: the directive text itself (`@ts-ignore`, `as any`, …) or `catch` for an empty catch, so
 * editing code next to an existing directive, or the comment inside an empty catch, does not make it new.
 * `as any` / `: any` are not looked for in test files (mocks use them).
 */
export function suppressionKeys(path: string, text: string, isTest: (path: string) => boolean): string[] {
  const js = JS_RE.test(path);
  const py = PY_RE.test(path);
  if ((!js && !py) || isGeneratedFile(path, text)) return [];
  const patterns = [...(js ? JS_LINE_PATTERNS : []), ...(py ? PY_LINE_PATTERNS : [])];
  // `any` is a type, so it is looked for in code only: prose like "// any value works" is not a suppression.
  const typePatterns = TS_RE.test(path) && !isTest(path) ? TS_LINE_PATTERNS : [];
  const cleaned = blankStrings(text, py);
  const codeOnly = typePatterns.length > 0 ? blankStrings(text, py, true).split('\n') : [];
  const keys: string[] = [];
  const lineHasKey = new Set<number>();
  cleaned.split('\n').forEach((l, n) => {
    const hits = [
      ...patterns.map((p) => p.exec(l)?.[0]),
      ...typePatterns.map((p) => p.exec(codeOnly[n] ?? '')?.[0]),
    ].filter((h): h is string => h !== undefined);
    for (const h of hits) keys.push(h.replace(/\s+/g, ' '));
    if (hits.length > 0) lineHasKey.add(n);
  });
  if (js) {
    // Matches come in source order, so a running cursor finds each one's line in linear time.
    let line = 0;
    let pos = 0;
    for (const m of cleaned.matchAll(EMPTY_CATCH_RE)) {
      for (; pos < m.index; pos += 1) if (cleaned[pos] === '\n') line += 1;
      // One suppression per line: a catch next to a directive, or a second catch, adds nothing.
      if (!lineHasKey.has(line)) keys.push('catch');
      lineHasKey.add(line);
    }
  }
  return keys;
}

/** Suppressions in `head` beyond those in `base` (multiset of keys): a moved line nets out, a duplicate added next to a moved one still counts. */
export function countSuppressionsAdded(path: string, base: string, head: string, isTest: (path: string) => boolean, excludeGlobs: readonly string[]): number {
  if (excludeGlobs.some((g) => matchGlob(g, path))) return 0;
  const remaining = new Map<string, number>();
  for (const k of suppressionKeys(path, base, isTest)) remaining.set(k, (remaining.get(k) ?? 0) + 1);
  let added = 0;
  for (const k of suppressionKeys(path, head, isTest)) {
    const left = remaining.get(k) ?? 0;
    if (left > 0) remaining.set(k, left - 1);
    else added += 1;
  }
  return added;
}
