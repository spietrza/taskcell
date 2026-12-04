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

/** Justification: a PR-body line naming `file` and containing "justif" (e.g. `Test removal justified: path — reason`). */
function justified(prBody: string, file: string): boolean {
  return prBody.replace(/\r\n/g, '\n').split('\n').some((l) => /justif/i.test(l) && l.includes(file));
}

/**
 * Deterministic check that a diff does not weaken tests: deleted/renamed-away test files, newly added
 * skip/only markers, and net assertion removal in modified test files. `prBody` justification lines
 * clear findings for the named file only; `testGlobs` extend the built-in test-path patterns.
 */
export function checkTestWeakening(diff: string, prBody = '', testGlobs: readonly string[] = []): TestWeakeningFinding[] {
  const isTest = (p: string): boolean => TEST_PATH.test(p) || testGlobs.some((g) => matchGlob(g, p));
  const findings: TestWeakeningFinding[] = [];
  for (const section of diffSections(diff).values()) {
    const lines = section.split('\n');
    const header = /^a\/(.+?) b\/(.+)$/.exec(lines[0] ?? '');
    const oldPath = header?.[1];
    const newPath = header?.[2];
    if (oldPath === undefined || newPath === undefined) continue;
    const deleted = lines.some((l) => l.startsWith('deleted file mode'));
    const renamedAway = oldPath !== newPath && !isTest(newPath);
    if (isTest(oldPath) && (deleted || renamedAway)) {
      findings.push({ file: oldPath, line: 1, kind: 'deleted', detail: deleted ? 'test file deleted' : `test file renamed to non-test path ${newPath}` });
      continue;
    }
    if (!isTest(newPath)) continue;
    const added: string[] = [];
    const removed: string[] = [];
    let firstRemovedLine = 1;
    let lineNo = 0;
    let inHunk = false;
    for (const l of lines) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
      if (hunk !== null) { lineNo = Number(hunk[1]) - 1; inHunk = true; continue; }
      if (!inHunk) continue;
      if (l.startsWith('-')) {
        if (removed.length === 0) firstRemovedLine = lineNo + 1;
        removed.push(l.slice(1));
        continue;
      }
      lineNo++;
      if (!l.startsWith('+')) continue;
      added.push(l.slice(1));
      if (SKIP_PATTERNS.some((re) => re.test(l))) findings.push({ file: newPath, line: lineNo, kind: 'skip', detail: `skip/only marker added: ${l.slice(1).trim()}` });
    }
    const net = countAssertions(removed) - countAssertions(added);
    if (net > 0) findings.push({ file: newPath, line: firstRemovedLine, kind: 'assertions-removed', detail: `net ${net} assertion(s) removed` });
  }
  return findings.filter((f) => !justified(prBody, f.file));
}

/** Repair-loop feedback naming each file (and line) that weakened tests. */
export function renderTestWeakeningFeedback(findings: readonly TestWeakeningFinding[]): string {
  return [
    'Test-weakening check failed: fix the code rather than weakening tests. If a removal is intended, add a PR-body line containing "justified" and the file path.',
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
