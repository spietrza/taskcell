import { matchGlob } from '../approver/policy.js';
import { diffSections } from './conformance-gate.js';

export interface TestWeakeningFinding {
  file: string;
  /** 1-based post-image line number (first removed/added line; 1 for a deleted file). */
  line: number;
  kind: 'deleted' | 'skip' | 'assertions-removed';
  detail: string;
}

const TEST_PATH = /(?:^|\/)(?:__tests__\/|[^/]+\.(?:test|spec)\.[^/]+$|test_[^/]+\.py$|[^/]+_test\.(?:py|go)$)/;
const SKIP_PATTERNS = [
  // Any chained form: it.skip, it.each([...])('x').skip, test.concurrent.only, describe.todo ...
  /\b(?:it|test|describe|suite|context|bench)\b.*\.(?:skip|only|todo)\b/,
  /\b(?:xit|xdescribe|xtest)\s*\(/,
  /@pytest\.mark\.skip/,
  /\bt\.Skip(?:Now|f)?\s*\(/,
  /#\[ignore\]/,
];
const ASSERTION = /\bexpect\s*\(|\bassert[\w.]*\s*\(|^\s*assert\s/g;
const COMMENT = /^\s*(?:\/\/|#|\*|\/\*)/;

/** Assertion calls, every one on a line counted (comments excluded, so prose like "assertion" can never offset a removal). */
const countAssertions = (lines: string[]): number =>
  lines.reduce((n, l) => (COMMENT.test(l) ? n : n + (l.match(ASSERTION)?.length ?? 0)), 0);

/** Whether `line` names `file` as a whole path, not as the tail of a longer one (pkg/${file}). */
const namesFile = (line: string, file: string): boolean => {
  const at = line.indexOf(file);
  if (at === -1) return false;
  const before = at === 0 || !/[\w./-]/.test(line[at - 1]!);
  // Allow-list the end: whitespace, quotes, brackets, `,;:!?` or a sentence-ending period. Anything else
  // (`src/a.test.tsx`, `src/a.test.ts..bak`) is a different path.
  const next = line.slice(at + file.length);
  const after = /^(?:$|[\s`'")\]>,;:!?]|\.(?:$|\s))/.test(next);
  return (before && after) || namesFile(line.slice(at + 1), file);
};

/** Lines of `text` naming one of `files` and containing "justif" (e.g. `Test removal justified: path — reason`): from the PR body or the implementer's in-run report, carried into the PR body for the reviewers to judge. */
export function justifyingLines(text: string, files: readonly string[]): string[] {
  return text.replace(/\r\n/g, '\n').split('\n').filter((l) => /justif/i.test(l) && files.some((f) => namesFile(l, f)));
}

interface TestSection {
  oldPath: string;
  newPath: string;
  /** Why the test file is gone (deleted, or renamed to a non-test path); undefined for a surviving test file. */
  gone: string | undefined;
  /** A deleted file may be a move; a rename to a non-test path never is. */
  deleted: boolean;
  added: string[];
  removed: string[];
  firstRemovedLine: number;
  skips: TestWeakeningFinding[];
}

const isAssertionLine = (l: string): boolean => !COMMENT.test(l) && countAssertions([l]) > 0;

/**
 * Deterministic check that a diff does not weaken tests: deleted/renamed-away test files, newly added
 * skip/only markers, and net assertion removal in modified test files. An assertion line removed from one
 * test file and added (same trimmed text) to another in the same diff is a move, not a removal. Justification
 * lines in `prBody` (or the implementer's in-run report) clear findings for the named file only; `testGlobs`
 * extend the built-in test-path patterns.
 */
export function checkTestWeakening(diff: string, prBody = '', testGlobs: readonly string[] = []): TestWeakeningFinding[] {
  const isTest = (p: string): boolean => TEST_PATH.test(p) || testGlobs.some((g) => matchGlob(g, p));
  const sections: TestSection[] = [];
  for (const section of diffSections(diff).values()) {
    const lines = section.split('\n');
    const header = /^a\/(.+?) b\/(.+)$/.exec(lines[0] ?? '');
    const oldPath = header?.[1];
    const newPath = header?.[2];
    if (oldPath === undefined || newPath === undefined) continue;
    const deleted = lines.some((l) => l.startsWith('deleted file mode'));
    const renamedAway = oldPath !== newPath && !isTest(newPath);
    const gone = isTest(oldPath) && (deleted || renamedAway) ? (deleted ? 'test file deleted' : `test file renamed to non-test path ${newPath}`) : undefined;
    if (gone === undefined && !isTest(newPath)) continue;
    const s: TestSection = { oldPath, newPath, gone, deleted, added: [], removed: [], firstRemovedLine: 1, skips: [] };
    let lineNo = 0;
    let inHunk = false;
    for (const l of lines) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
      if (hunk !== null) { lineNo = Number(hunk[1]) - 1; inHunk = true; continue; }
      if (!inHunk) continue;
      if (l.startsWith('-')) {
        if (s.removed.length === 0) s.firstRemovedLine = lineNo + 1;
        s.removed.push(l.slice(1));
        continue;
      }
      lineNo++;
      if (!l.startsWith('+') || gone !== undefined) continue;
      s.added.push(l.slice(1));
      if (SKIP_PATTERNS.some((re) => re.test(l))) s.skips.push({ file: newPath, line: lineNo, kind: 'skip', detail: `skip/only marker added: ${l.slice(1).trim()}` });
    }
    sections.push(s);
  }
  // Pair each removed assertion line with an unpaired added one (same trimmed text) in a different file: a move.
  const pool = new Map<string, Map<TestSection, number>>();
  for (const s of sections) {
    for (const l of s.added.filter(isAssertionLine)) {
      const byFile = pool.get(l.trim()) ?? new Map<TestSection, number>();
      byFile.set(s, (byFile.get(s) ?? 0) + 1);
      pool.set(l.trim(), byFile);
    }
  }
  // A file that removes and re-adds the same assertion keeps its own added line first, so another file's
  // removal cannot consume it and leave the finding on the wrong file.
  const reserved = new Map<TestSection, Set<number>>();
  for (const s of sections) {
    const own = new Set<number>();
    reserved.set(s, own);
    s.removed.forEach((l, i) => {
      const byFile = isAssertionLine(l) ? pool.get(l.trim()) : undefined;
      const n = byFile?.get(s) ?? 0;
      if (byFile === undefined || n === 0) return;
      byFile.set(s, n - 1);
      own.add(i);
    });
  }
  const movedIn = new Map<TestSection, number>();
  const unmoved = new Map<TestSection, string[]>();
  for (const s of sections) {
    const own = reserved.get(s)!;
    const rest: string[] = [];
    for (const [i, l] of s.removed.entries()) {
      if (own.has(i)) { rest.push(l); continue; }
      const byFile = isAssertionLine(l) ? pool.get(l.trim()) : undefined;
      const donor = byFile === undefined ? undefined : [...byFile].find(([o, n]) => o !== s && n > 0)?.[0];
      if (byFile === undefined || donor === undefined) { rest.push(l); continue; }
      byFile.set(donor, byFile.get(donor)! - 1);
      movedIn.set(donor, (movedIn.get(donor) ?? 0) + countAssertions([l]));
    }
    unmoved.set(s, rest);
  }
  const findings: TestWeakeningFinding[] = [];
  for (const s of sections) {
    const rest = unmoved.get(s)!;
    if (s.gone !== undefined) {
      // Gone, with no assertion lines to account for or some that did not reappear elsewhere.
      if (!s.deleted || !s.removed.some(isAssertionLine) || rest.some(isAssertionLine)) findings.push({ file: s.oldPath, line: 1, kind: 'deleted', detail: s.gone });
      continue;
    }
    findings.push(...s.skips);
    const net = countAssertions(rest) - (countAssertions(s.added) - (movedIn.get(s) ?? 0));
    if (net > 0) findings.push({ file: s.newPath, line: s.firstRemovedLine, kind: 'assertions-removed', detail: `net ${net} assertion(s) removed` });
  }
  return findings.filter((f) => justifyingLines(prBody, [f.file]).length === 0);
}

/** Repair-loop feedback naming each file (and line) that weakened tests. */
export function renderTestWeakeningFeedback(findings: readonly TestWeakeningFinding[]): string {
  return [
    'Test-weakening check failed: fix the code rather than weakening tests. If a removal is intended (assertions moved to another test file are not removals), write a line containing "justified" and the file path in your final report or deviation table.',
    ...findings.map((f) => `- ${f.file}:${f.line}: ${f.detail}`),
  ].join('\n');
}

/** PR-body warning block for findings still standing at delivery; empty when there are none. */
export function testWeakeningWarningBlock(findings: readonly TestWeakeningFinding[]): string {
  if (findings.length === 0) return '';
  return [
    '## ⚠️ Tests weakened',
    '',
    'This change deletes or weakens existing tests, so it is a partial delivery. To accept an intended removal, add a line to this PR description containing "justified" and the file path.',
    '',
    ...findings.map((f) => `- \`${f.file}:${f.line}\`: ${f.detail.replace(/[`\r\n]/g, ' ')}`),
  ].join('\n');
}

/** Justification lines of a PR body (excluding the generated warning's own instructions), to carry across body re-derivation. */
export function justificationLines(prBody: string): string {
  return prBody.replace(/\r\n/g, '\n').split('\n').filter((l) => /justif/i.test(l) && !l.startsWith('This change deletes')).join('\n');
}

const WARNING_BLOCK_RE = /## ⚠️ Tests weakened\n\nThis change deletes or weakens existing tests[^\n]*\n\n- [^\n]*(?:\n- [^\n]*)*/;

/** `body` with its tests-weakened warning replaced in place by `block` (appended when absent, removed when `block` is empty). */
export function withTestWeakeningBlock(body: string, block: string): string {
  const old = WARNING_BLOCK_RE.exec(body)?.[0];
  if (old === undefined) return block === '' ? body : `${body}\n\n${block}`;
  if (block !== '') return body.replace(old, () => block);
  return body.includes(`\n\n${old}`) ? body.replace(`\n\n${old}`, '') : body.replace(old, '').replace(/^\n+/, '');
}
