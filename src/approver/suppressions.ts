import { matchGlob } from './policy.js';

const JS_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TS_RE = /\.(?:[cm]?ts|tsx)$/;
const PY_RE = /\.py$/;
// Path-based: generated output is not the agent's own code. `.d.ts` and lockfiles are emitted by tools.
const GENERATED_PATH_RE = /(?:^|\/)(?:generated|__generated__|gen)\/|\.(?:generated|gen|min)\.[^/]+$|\.d\.ts$|(?:^|\/)[^/]*\.lock$/;
// A generator's header in the first lines (`// GENERATED from …`, `@generated`, "do not edit"). The indent never crosses a
// line terminator (`^` anchors after any of them), so each anchor scans only its own line: linear.
const GENERATED_HEADER_RE = /@generated|do not edit|^[^\S\n\r\u2028\u2029]*(?:\/\/|#|\/\*+)\s*GENERATED\b/im;
const CATCH_RE = /\bcatch\b/g;

const JS_LINE_PATTERNS = [/eslint-disable/g, /@ts-(?:ignore|expect-error|nocheck)/g, /ast-grep-ignore/g];
const TS_LINE_PATTERNS = [/\bas\s+any\b/g, /:\s*any\b/g];
const PY_LINE_PATTERNS = [/#\s*type:\s*ignore/g, /#\s*noqa/g, /#\s*pylint:\s*disable/g, /ast-grep-ignore/g];
// A `/` after one of these words starts a regex literal, not a division.
const CONTROL_WORDS = new Set(['if', 'while', 'for', 'with']);
const REGEX_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/** Only JS/TS and Python files are scanned. */
export const isScannedPath = (path: string): boolean => JS_RE.test(path) || PY_RE.test(path);

export function isGeneratedFile(path: string, text: string): boolean {
  // Only comments count: the marker in an early string literal does not.
  if (GENERATED_PATH_RE.test(path)) return true;
  // Code is masked in place (not to spaces), so the anchored marker still needs its comment to open the line.
  const head = text.split('\n', 5).join('\n');
  let last = 0;
  let kept = '';
  // A comment inside a template interpolation is part of a string value, never a file header.
  for (const c of scan(head, PY_RE.test(path)).comments.filter((x) => !x.interp)) {
    kept += head.slice(last, c.start).replace(/\S/g, '.') + head.slice(c.start, c.end);
    last = c.end;
  }
  return GENERATED_HEADER_RE.test(kept);
}

interface Comment { start: number; end: number; closed: boolean; block: boolean; interp: boolean } // interp: inside a template `${}`

const blank = (s: string): string => s.replace(/[^\n]/g, ' ');
// shortcut: any surrogate half counts as a word char (the scan walks UTF-16 units), so astral identifiers stay operands.
const isWord = (c: string): boolean => /[\p{ID_Continue}$\u200c\u200d\ud800-\udfff]/u.test(c);

/**
 * One linear pass over the source: comment spans, and `code` with every string, template, regex literal and comment
 * blanked to spaces (newlines kept, so offsets and lines match the source).
 */
function scan(text: string, python: boolean): { comments: Comment[]; code: string } {
  const comments: Comment[] = [];
  const parts: string[] = [];
  const tmpl: number[] = [];
  let depth = 0;
  let prev = ''; // last significant code char; 'a' after a word or a literal, 'c' after a control condition's `)`
  const parens: boolean[] = []; // per open `(`: does it start a control condition (`if (`, `while (`)?
  let word = '';
  let forAwait = false; // `word` is an `await` right after the keyword `for`
  let member = false; // the last word followed a `.`: a property name, so `obj.return / 2` divides
  let noRegexBefore = 0; // a regex scan failed on this line: skip regex detection until the next newline
  let i = 0;
  const n = text.length;
  // 'lit' keeps the opening delimiter, so an empty-looking literal still shows as code to the catch matcher.
  const emit = (to: number, as: 'blank' | 'code' | 'lit'): void => {
    parts.push(as === 'blank' ? blank(text.slice(i, to)) : as === 'lit' ? text[i]! + blank(text.slice(i + 1, to)) : text.slice(i, to));
    i = to;
  };
  // Template body from `i` (just past the opening backtick or `}`) to its closing backtick or the next `${`.
  // Returns whether it stopped at `${`: an expression starts there, so a `/` is a regex.
  const template = (): boolean => {
    let j = i;
    while (j < n && text[j] !== '`' && !(text[j] === '$' && text[j + 1] === '{')) j += text[j] === '\\' ? 2 : 1;
    j = Math.min(j, n);
    if (text[j] === '`') emit(j + 1, 'blank');
    else if (j < n) {
      tmpl.push(depth);
      emit(j + 2, 'blank');
      return true;
    } else emit(n, 'blank');
    return false;
  };
  while (i < n) {
    const c = text[i]!;
    if (python ? c === '#' : text.startsWith('//', i)) {
      const end = text.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      comments.push({ start: i, end: stop, closed: true, block: false, interp: tmpl.length > 0 });
      emit(stop, 'blank');
    } else if (!python && text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      comments.push({ start: i, end: stop, closed: end !== -1, block: true, interp: tmpl.length > 0 });
      emit(stop, 'blank');
    } else if (c === '"' || c === "'") {
      const quote = python && text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      const multiline = quote.length === 3;
      let j = i + quote.length;
      while (j < n && !text.startsWith(quote, j) && (multiline || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
      emit(text.startsWith(quote, j) ? j + quote.length : Math.min(j, n), 'lit');
      prev = ')';
    } else if (!python && c === '`') {
      i += 1;
      parts.push('`');
      prev = template() ? '(' : ')';
    } else if (!python && c === '}' && tmpl.length > 0 && tmpl[tmpl.length - 1] === depth) {
      tmpl.pop();
      i += 1;
      parts.push(' ');
      prev = template() ? '(' : ')';
    } else if (!python && c === '/' && i >= noRegexBefore && (prev === '' || (prev === 'a' ? !member && REGEX_WORDS.has(word) : !')]}'.includes(prev)))) {
      let j = i + 1;
      let inClass = false;
      while (j < n && text[j] !== '\n' && (inClass || text[j] !== '/')) {
        if (text[j] === '\\') {
          j += 1;
          if (text[j] === '\n') break; // a literal never spans lines: stay within this one
        }
        else if (text[j] === '[') inClass = true;
        else if (text[j] === ']') inClass = false;
        j += 1;
      }
      if (text[j] === '/') {
        j += 1;
        while (j < n && isWord(text[j]!)) j += 1;
        emit(j, 'lit');
        prev = ')';
      } else {
        // Not a regex: treat the slash as an operator, and do not retry on this line.
        noRegexBefore = text.indexOf('\n', i) === -1 ? n : text.indexOf('\n', i);
        parts.push(c);
        i += 1;
        prev = c;
      }
    } else if (isWord(c)) {
      let j = i + 1;
      while (j < n && isWord(text[j]!)) j += 1;
      forAwait = prev === 'a' && !member && word === 'for' && text.slice(i, j) === 'await';
      word = text.slice(i, j);
      member = prev === '.';
      emit(j, 'code');
      prev = 'a';
    } else {
      if (c === '{') depth += 1;
      else if (c === '}' && depth > 0) depth -= 1;
      else if (c === '(') parens.push(prev === 'a' && !member && (CONTROL_WORDS.has(word) || forAwait));
      const control = c === ')' && parens.pop() === true; // a statement follows, so `!` and `/` there are prefix
      // `++` / `--` is postfix as often as prefix; a `/` after it is a division. So is a `/` after a non-null `x!`.
      const postfixBang = c === '!' && (prev === 'a' ? member || !REGEX_WORDS.has(word) : ')]}'.includes(prev));
      if (!/\s/.test(c)) prev = control ? 'c' : ((c === '+' || c === '-') && prev === c) || postfixBang ? ')' : c;
      parts.push(c);
      i += 1;
    }
  }
  return { comments, code: parts.join('') };
}

/**
 * Every suppression with its source line. A comment directive's key is the directive with its form and rule list up to the
 * end of its comment (`eslint-disable-next-line no-console`), so narrowing or broadening it is a new suppression while
 * editing the code beside it is not; `as any` / `: any` key on the match, an empty catch on `catch`.
 * Directives are matched in comment tokens, the rest in code tokens (strings, templates, regexes and comments blanked).
 * `as any` / `: any` are not looked for in test files (mocks use them).
 */
export function suppressionHits(path: string, text: string, isTest: (path: string) => boolean): Array<{ line: number; key: string; text: string }> {
  const js = JS_RE.test(path);
  const py = PY_RE.test(path);
  if ((!js && !py) || isGeneratedFile(path, text)) return [];
  const patterns = [...(js ? JS_LINE_PATTERNS : []), ...(py ? PY_LINE_PATTERNS : [])];
  const typePatterns = TS_RE.test(path) && !isTest(path) ? TS_LINE_PATTERNS : [];
  const { comments, code } = scan(text, py);
  const lines = text.split('\n');
  // Line of every offset, built once.
  const lineAt = new Uint32Array(text.length + 1);
  for (let k = 0, line = 0; k < text.length; k += 1) {
    lineAt[k] = line;
    if (text[k] === '\n') line += 1;
  }
  lineAt[text.length] = lines.length - 1;
  const lineOf = (pos: number): number => lineAt[pos]!;
  const trimmed: string[] = [];
  const lineText = (line: number): string => (trimmed[line] ??= lines[line]!.trim());
  const hits: Array<{ line: number; key: string; text: string }> = [];
  const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();
  for (const c of comments) {
    const body = text.slice(c.start, c.block && c.closed ? c.end - 2 : c.end);
    for (const p of patterns) {
      const ms = [...body.matchAll(p)];
      ms.forEach((m, k) => {
        const line = lineOf(c.start + m.index);
        hits.push({ line, text: lineText(line), key: norm(body.slice(m.index, ms[k + 1]?.index)) });
      });
    }
  }
  for (const p of typePatterns) {
    for (const m of code.matchAll(p)) {
      const line = lineOf(m.index);
      hits.push({ line, text: lineText(line), key: norm(m[0]) });
    }
  }
  if (js) {
    // Matching parens once, so a binding with any nesting depth is skipped in constant time.
    const close = new Map<number, number>();
    const open: number[] = [];
    for (let i = 0; i < code.length; i += 1) {
      if (code[i] === '(') open.push(i);
      else if (code[i] === ')' && open.length > 0) close.set(open.pop()!, i);
    }
    const skipWs = (i: number): number => {
      let j = i;
      while (j < code.length && /\s/.test(code[j]!)) j += 1;
      return j;
    };
    for (const m of code.matchAll(CATCH_RE)) {
      let j = skipWs(m.index + 5);
      if (code[j] === '(') {
        const end = close.get(j);
        if (end === undefined) continue;
        j = skipWs(end + 1);
      }
      if (code[j] !== '{' || code[skipWs(j + 1)] !== '}') continue;
      const line = lineOf(m.index);
      hits.push({ line, key: 'catch', text: lineText(line) });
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
  // Line text is interned once per line to a small id, so matching a hit compares numbers, never the full line text.
  const ids = new Map<string, number>();
  const idOf = (): ((h: { line: number; text: string }) => number) => {
    const byLine = new Map<number, number>();
    return ({ line, text }) => {
      let id = byLine.get(line);
      if (id === undefined) {
        id = ids.get(text) ?? ids.size;
        ids.set(text, id);
        byLine.set(line, id);
      }
      return id;
    };
  };
  const exact = new Map<number, Map<string, number>>();
  const byKey = new Map<string, number>();
  const baseId = idOf();
  for (const hit of suppressionHits(path, base, isTest)) {
    const { key } = hit;
    const id = baseId(hit);
    const bag = exact.get(id) ?? new Map<string, number>();
    exact.set(id, bag);
    bag.set(key, (bag.get(key) ?? 0) + 1);
    byKey.set(key, (byKey.get(key) ?? 0) + 1);
  }
  const headHits = suppressionHits(path, head, isTest);
  // Unchanged lines claim their base suppression first, so a new line above one cannot take its match.
  const headId = idOf();
  const unmatched = headHits.filter((hit) => {
    const { key } = hit;
    const bag = exact.get(headId(hit));
    if (!bag || !take(bag, key)) return true;
    take(byKey, key);
    return false;
  });
  const addedLines = new Set<number>();
  for (const { line, key } of unmatched) if (!take(byKey, key)) addedLines.add(line);
  return addedLines.size;
}

export const isSuppressionExcluded = (path: string, excludeGlobs: readonly string[]): boolean => excludeGlobs.some((g) => matchGlob(g, path));
