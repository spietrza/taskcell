import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const fsSpy = vi.hoisted(() => ({ writes: [] as string[], renames: [] as [string, string][] }));
vi.mock('node:fs/promises', async (orig) => {
  const real = await orig<typeof import('node:fs/promises')>();
  return {
    ...real,
    writeFile: (async (...a: Parameters<typeof real.writeFile>) => { fsSpy.writes.push(String(a[0])); return real.writeFile(...a); }) as typeof real.writeFile,
    rename: (async (from: string, to: string) => { fsSpy.renames.push([from, to]); return real.rename(from, to); }) as typeof real.rename,
  };
});
import {
  aggregateScores, classifyMatch, datasetHash, findingsOfReply, formatBenchReport, locateFinding, matchFindings,
  parseAacrDataset, runReviewerBench, samePath, samplePrs, scorePr, withDiffs, JUDGE_WINDOW, LINE_TOLERANCE,
} from './reviewer-bench.js';
import type { BenchIssue, BenchPr } from './reviewer-bench.js';
import type { Finding } from '../wire.js';

const gitDiff = (line = 'x', path = 'f'): string => `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`;
const GIT_DIFF = gitDiff();
/** Real `git diff --binary` output: a forward and a reverse block, each ending in a blank line. */
const BINARY_DIFF = 'diff --git a/i.bin b/i.bin\nindex 20b5be9..735a958 100644\nGIT binary patch\nliteral 5\nMcmYdHVn|K_00f)?ivR!s\n\nliteral 3\nKcmYdfNCE%>hycU@\n\n';
const BINARY_FORWARD = BINARY_DIFF.slice(0, BINARY_DIFF.indexOf('literal 3'));
const issue = (file: string, start: number, end = start): BenchIssue => ({ file, startLine: start, endLine: end, text: 'x' });
const finding = (evidence: string, severity: Finding['severity'] = 'medium'): Finding => ({ severity, kind: 'correctness', title: 't', evidence });
const pr = (id: string, issues: BenchIssue[]): BenchPr => ({ id, repo: 'o/r', title: '', body: '', diff: 'd', issues });

describe('locateFinding / samePath', () => {
  it('reads file:line and file:a-b from evidence, falling back to the title', () => {
    expect(locateFinding(finding('see src/a.ts:42 here'))).toMatchObject({ file: 'src/a.ts', line: 42 });
    expect(locateFinding({ ...finding('no loc'), title: 'lib/b.py:7-9 bad' })).toMatchObject({ file: 'lib/b.py', line: 7 });
    expect(locateFinding(finding('no location')).file).toBeUndefined();
  });
  it('matches on a path-boundary suffix only', () => {
    expect(samePath('a/src/x.ts', 'src/x.ts')).toBe(true);
    expect(samePath('a/xsrc/x.ts', 'src/x.ts')).toBe(false);
    expect(samePath('b/src/x.ts', 'src/x.ts')).toBe(true);
  });
});

describe('classifyMatch', () => {
  const i = issue('src/a.ts', 10, 20);
  const at = (line: number) => ({ ...finding(''), file: 'src/a.ts', line });
  it('is a match inside the range and within the tolerance', () => {
    expect(classifyMatch(at(15), i)).toBe('match');
    expect(classifyMatch(at(20 + LINE_TOLERANCE), i)).toBe('match');
    expect(classifyMatch(at(10 - LINE_TOLERANCE), i)).toBe('match');
  });
  it('is a close call just past the tolerance, or with no line', () => {
    expect(classifyMatch(at(20 + LINE_TOLERANCE + 1), i)).toBe('close');
    expect(classifyMatch({ ...finding(''), file: 'src/a.ts' }, i)).toBe('close');
  });
  it('is none beyond the judge window, in another file, or with no file', () => {
    expect(classifyMatch(at(20 + JUDGE_WINDOW + 1), i)).toBe('none');
    expect(classifyMatch({ ...at(15), file: 'src/b.ts' }, i)).toBe('none');
    expect(classifyMatch(finding(''), i)).toBe('none');
  });
});

describe('matchFindings', () => {
  it('matches one-to-one: two findings on one issue count once', async () => {
    const pairs = await matchFindings([finding('src/a.ts:10'), finding('src/a.ts:11')], [issue('src/a.ts', 10)]);
    expect(pairs).toEqual([{ finding: 0, issue: 0 }]);
  });
  it('asks the judge only for close calls, and honours a no', async () => {
    const asked: string[] = [];
    const judge = async (f: { evidence: string }): Promise<boolean> => (asked.push(f.evidence), f.evidence.includes('yes'));
    const pairs = await matchFindings(
      [finding('src/a.ts:100 no'), finding('src/a.ts:100 yes'), finding('src/a.ts:10 exact')],
      [issue('src/a.ts', 10), issue('src/a.ts', 120)],
      judge,
    );
    expect(pairs).toEqual([{ finding: 2, issue: 0 }, { finding: 1, issue: 1 }]);
    expect(asked).toEqual(['src/a.ts:100 no', 'src/a.ts:100 yes']);
  });
  it('without a judge a close call is not a match', async () => {
    expect(await matchFindings([finding('src/a.ts:100')], [issue('src/a.ts', 120)])).toEqual([]);
  });
});

describe('scoring', () => {
  it('splits blocking from non-blocking and aggregates precision/recall/F1', async () => {
    const p = pr('p1', [issue('a.ts', 10), issue('b.ts', 5), issue('c.ts', 1), issue('d.ts', 1)]);
    const s = await scorePr(p, {
      findings: [finding('a.ts:10', 'high'), finding('b.ts:5', 'low'), finding('z.ts:1', 'critical'), finding('y.ts:1', 'low')],
      completed: true, tokens: 100, costUsd: 0.5, durationMs: 1000,
    });
    expect(s).toMatchObject({ findings: 4, matchedFindings: 2, issues: 4, blocking: 2, blockingMatched: 1 });
    const m = aggregateScores('m', [s]);
    expect(m).toMatchObject({ precision: 0.5, recall: 0.5, f1: 0.5, nonBlocking: 2, nonBlockingMatched: 1, costUsd: 0.5 });
  });
  it('is all zeros, not NaN, with no findings and omits an unpriced cost', () => {
    const m = aggregateScores('m', [{ prId: 'p', findings: 0, issues: 3, matchedFindings: 0, matchedIssues: 0, blocking: 0, blockingMatched: 0, completed: false, tokens: 0, durationMs: 0 }]);
    expect(m).toMatchObject({ precision: 0, recall: 0, f1: 0, incomplete: 1 });
    expect(m.costUsd).toBeUndefined();
  });
  it('reads findings from a reply block', () => {
    const reply = '<findings>[{"severity":"high","kind":"security","title":"t","evidence":"a.ts:1"}]</findings>';
    expect(findingsOfReply(reply)).toHaveLength(1);
    expect(findingsOfReply('no block')).toEqual([]);
  });
});

describe('dataset', () => {
  const rec = (id: string) => ({ id, repo: 'o/r', title: 'T', diff: 'diff', comments: [{ path: 'a.ts', line: 3, text: 'bug' }] });
  it('parses JSONL and JSON arrays, dropping records without a diff or issues', () => {
    const good = rec('1');
    const text = [JSON.stringify(good), JSON.stringify({ ...rec('2'), diff: undefined }), JSON.stringify({ ...rec('3'), comments: [] })].join('\n');
    expect(parseAacrDataset(text).map((p) => p.id)).toEqual(['1']);
    expect(parseAacrDataset(JSON.stringify([good]))[0]?.issues[0]).toMatchObject({ file: 'a.ts', startLine: 3, endLine: 3 });
  });
  it('hashes content and samples deterministically', () => {
    expect(datasetHash('a')).toBe(datasetHash('a'));
    expect(datasetHash('a')).not.toBe(datasetHash('b'));
    const prs = Array.from({ length: 10 }, (_, i) => pr(`p${i}`, []));
    expect(samplePrs(prs, 3).map((p) => p.id)).toEqual(samplePrs([...prs].reverse(), 3).map((p) => p.id));
    expect(samplePrs(prs, 3)).toHaveLength(3);
  });
});

describe('runReviewerBench / formatBenchReport', () => {
  it('runs each model over each PR and prints dataset hash and per-model metrics', async () => {
    const prs = [pr('p1', [issue('a.ts', 1)])];
    const models = await runReviewerBench({
      prs,
      models: ['codex/gpt-6-sol', 'claude/opus'],
      review: async (model) => ({ findings: model.startsWith('codex') ? [finding('a.ts:1')] : [], completed: true, tokens: 10, durationMs: 2000 }),
    });
    expect(models.map((m) => m.recall)).toEqual([1, 0]);
    const out = formatBenchReport({ dataset: 'd', version: 'data/v2', datasetHash: 'sha256:abc', sampleSize: 1, models });
    expect(out).toContain('sha256:abc');
    expect(out).toContain('data/v2');
    expect(out).toContain('precision 100.0%');
    expect(out).toContain('claude/opus');
  });
});

describe('v2 flat schema and diff fetching', () => {
  // Four records from two PRs, verbatim from the live data/v2/dataset.json (944 records, sha256 98ef74e4…4129).
  const text = readFileSync(fileURLToPath(new URL('./fixtures/aacr-bench-v2-sample.json', import.meta.url)), 'utf8');
  // v2: pr_source_commit is the PR base, pr_target_commit the reviewed head.
  const base1 = '8a04621f436a36b35346ff474fb980469b61647d';
  const head1 = 'd67628cd7e7aeeba2a60bea273c5cfc08714120c';
  it('groups live records by PR', () => {
    const prs = parseAacrDataset(text);
    expect(prs.map((p) => [p.id, p.issues.length])).toEqual([['ClickHouse/ClickHouse#72920', 2], ['ClickHouse/ClickHouse#74715', 2]]);
    expect(prs[0]).toMatchObject({ repo: 'ClickHouse/ClickHouse', baseSha: base1, headSha: head1, diff: '' });
    expect(prs[0]?.issues[0]).toMatchObject({
      file: 'src/Processors/Executors/PipelineExecutor.cpp', startLine: 381, endLine: 386, side: 'right', category: 'Code Defect',
    });
    expect(prs[1]?.issues[1]?.text).toContain('```suggestion');
  });
  it('fetches once, reuses the cache, and skips failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aacr-'));
    const calls: string[] = [];
    const fetchDiff = async (_repo: string, _base: string, head: string): Promise<string> => {
      calls.push(head);
      if (head !== head1) throw new Error('HTTP 404');
      return GIT_DIFF;
    };
    const first = await withDiffs(parseAacrDataset(text), { fetchDiff, cacheDir: dir });
    expect(first.prs.map((p) => p.diff)).toEqual([GIT_DIFF]);
    expect(first.skipped).toEqual([{ prId: 'ClickHouse/ClickHouse#74715', reason: 'HTTP 404' }]);
    const second = await withDiffs(parseAacrDataset(text).slice(0, 1), { fetchDiff, cacheDir: dir });
    expect(second.prs.map((p) => p.diff)).toEqual([GIT_DIFF]);
    expect(calls).toEqual([head1, '79224f240cf020f73a9f492ce293d046fc0b7949']);
    await rm(dir, { recursive: true });
  });
  it('rejects a non-diff response uncached, and treats an invalid cached body as a miss', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aacr-'));
    const [p] = parseAacrDataset(text);
    const html = await withDiffs([p!], { fetchDiff: async () => '<html>rate limited</html>', cacheDir: dir });
    expect(html.skipped[0]?.reason).toMatch(/not a unified diff/);
    expect(await readdir(dir)).toEqual([]);
    await writeFile(join(dir, `${p!.repo.replace('/', '__')}__${p!.baseSha}..${p!.headSha}.diff`), '<html>stale</html>');
    const ok = await withDiffs([p!], { fetchDiff: async () => GIT_DIFF, cacheDir: dir });
    expect(ok.prs[0]?.diff).toBe(GIT_DIFF);
    expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    await rm(dir, { recursive: true });
  });
  it('rejects HTML that merely contains a diff header line, or a bare header', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aacr-'));
    const [p] = parseAacrDataset(text);
    for (const body of ['<html>\ndiff --git a/x b/x\n--- a/x\n</html>', 'diff --git a/x b/x\n<html>', 'diff --git a/x b/x']) {
      const r = await withDiffs([p!], { fetchDiff: async () => body, cacheDir: dir });
      expect(r.skipped[0]?.reason).toMatch(/not a unified diff/);
    }
    expect(await readdir(dir)).toEqual([]);
    await rm(dir, { recursive: true });
  });
  it('rejects a malformed body behind a plausible diff prefix, fetched or cached', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aacr-'));
    const [p] = parseAacrDataset(text);
    const bodies = [
      'diff --git a/f b/f\nindex 1..2 100644\n<html>rate limited</html>',
      'diff --git a/f b/f\nindex 1..2 100644\n--- a/f\n+++ b/f\n<html>rate limited</html>',
      `${GIT_DIFF}<html>trailing junk</html>\n`,
      gitDiff().replace('+x\n', ''), // truncated hunk
      'diff --git a/f b/f\nindex 1..2 100644\n', // index alone says nothing changed
      'diff --git a/i.bin b/i.bin\nindex 1..2 100644\nGIT binary patch\n', // marker with no payload
      `${BINARY_FORWARD}literal 3\n`, // reverse block cut off
      BINARY_DIFF.replace('McmYdHVn|K_00f)?ivR!s', 'McmYdHVn|K_00f'), // base85 line shorter than its length char
      BINARY_DIFF.replace('ivR!s\n\n', 'ivR!s\n'), // forward block missing its blank terminator
      'diff --git a/old b/new\nsimilarity index 100%\nrename from old\n', // rename from without rename to
      'diff --git a/old b/new\nrename to new\n',
      'diff --git a/old b/new\nsimilarity index 100%\n',
      'diff --git a/s b/s\nold mode 100644\n',
      'diff --git a/s b/s\nnew mode 100755\n',
      'diff --git a/c b/d\ncopy from c\n',
      `${GIT_DIFF}\\unexpected trailer\n`, // a backslash line that is not git's no-newline marker
      gitDiff().replace('+x\n', '\\ stray\n+x\n'), // inside a hunk too
      gitDiff().replace('@@\n', '@@\n\\ No newline at end of file\n'), // a marker before any hunk line
      gitDiff().replace('+x\n', '+x\n\\ No newline at end of file\n\\ No newline at end of file\n'), // a repeated marker
      gitDiff().replace('-old\n', '-old\n\\ No newline at end of file\n\\ No newline at end of file\n'), // repeated inside the hunk
      'diff --git a/f b/f\nindex 1..2 100644\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-a\n\\ No newline at end of file\n-b\n+c\n+d\n', // a line after the old side's EOF
      GIT_DIFF.slice(0, -2), // a download cut mid-line
      'diff --git a/f b/f\nindex 1..2 100644\n--- a/f\n+++ b/f\n@@ -0,0 +0,0 @@\n', // a hunk with no lines
    ];
    for (const body of bodies) {
      const r = await withDiffs([p!], { fetchDiff: async () => body, cacheDir: dir });
      expect(r.skipped[0]?.reason, body).toMatch(/not a unified diff/);
    }
    expect(await readdir(dir)).toEqual([]);
    const cached = join(dir, `${p!.repo.replace('/', '__')}__${p!.baseSha}..${p!.headSha}.diff`);
    for (const body of bodies) {
      await writeFile(cached, body);
      const fetchDiff = vi.fn(async () => GIT_DIFF);
      expect((await withDiffs([p!], { fetchDiff, cacheDir: dir })).prs[0]?.diff, body).toBe(GIT_DIFF);
      expect(fetchDiff).toHaveBeenCalledOnce();
    }
    await rm(dir, { recursive: true });
  });
  it('accepts git diffs with unquoted spaced paths, quoted paths, renames, mode changes and binaries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aacr-'));
    const [p] = parseAacrDataset(text);
    const spaced = 'docs/design/Taskcell Desktop (standalone).html';
    const bodies = [
      gitDiff('<p>hi</p>', spaced),
      'diff --git "a/t\\303\\251st" "b/t\\303\\251st"\nindex 1..2 100644\n--- "a/t\\303\\251st"\n+++ "b/t\\303\\251st"\n@@ -1,2 +1,2 @@\n ctx\n-a\n+b\n\\ No newline at end of file\n',
      'diff --git a/old name b/new name\nsimilarity index 100%\nrename from old name\nrename to new name\n',
      'diff --git a/s.sh b/s.sh\nold mode 100644\nnew mode 100755\n' + GIT_DIFF,
      'diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n',
      BINARY_DIFF,
      BINARY_FORWARD + GIT_DIFF, // forward block only, then another file
      'diff --git a/a b/b\nsimilarity index 90%\ncopy from a\ncopy to b\n' + GIT_DIFF.slice(GIT_DIFF.indexOf('---')),
      'diff --git a/n b/n\nnew file mode 100644\nindex 0..1\n',
    ];
    for (const body of bodies) {
      const r = await withDiffs([p!], { fetchDiff: async () => body, cacheDir: dir });
      expect(r.skipped, body).toEqual([]);
      expect(r.prs[0]?.diff).toBe(body);
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('publishes cache entries by renaming a unique same-directory temp file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aacr-'));
    const [p] = parseAacrDataset(text);
    const final = join(dir, `${p!.repo.replace('/', '__')}__${p!.baseSha}..${p!.headSha}.diff`);
    fsSpy.writes.length = 0;
    fsSpy.renames.length = 0;
    await withDiffs([p!], { fetchDiff: async () => GIT_DIFF, cacheDir: dir });
    await rm(final);
    await withDiffs([p!], { fetchDiff: async () => GIT_DIFF, cacheDir: dir });
    expect(fsSpy.writes).not.toContain(final);
    expect(fsSpy.renames.map(([, to]) => to)).toEqual([final, final]);
    const temps = fsSpy.renames.map(([from]) => from);
    expect(temps.every((t) => t !== final && t.startsWith(dir) && t.endsWith('.tmp') && !t.slice(dir.length + 1).includes('/'))).toBe(true);
    expect(new Set(temps).size).toBe(2);
    expect(fsSpy.writes).toEqual(temps);
    await rm(dir, { recursive: true });
  });
  it('keys the cache by base and head, so a different base refetches', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aacr-'));
    const fetchDiff = async (_repo: string, base: string): Promise<string> => gitDiff(base);
    const [p] = parseAacrDataset(text);
    const other = 'f'.repeat(40);
    const a = await withDiffs([p!], { fetchDiff, cacheDir: dir });
    const b = await withDiffs([{ ...p!, baseSha: other }], { fetchDiff, cacheDir: dir });
    expect([a.prs[0]?.diff, b.prs[0]?.diff]).toEqual([gitDiff(base1), gitDiff(other)]);
    await rm(dir, { recursive: true });
  });
  it('keys the cache by repository too, so identical short SHAs in two repos fetch separately', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aacr-'));
    const fetchDiff = async (repo: string): Promise<string> => gitDiff(repo);
    const pr = { id: 'x', title: '', body: '', diff: '', issues: [], baseSha: 'abcdef1', headSha: '1234567' };
    const a = await withDiffs([{ ...pr, repo: 'a/one' }], { fetchDiff, cacheDir: dir });
    const b = await withDiffs([{ ...pr, repo: 'b/two' }], { fetchDiff, cacheDir: dir });
    expect([a.prs[0]?.diff, b.prs[0]?.diff]).toEqual([gitDiff('a/one'), gitDiff('b/two')]);
    await rm(dir, { recursive: true });
  });
  it('accepts only github.com PR URLs and skips a repo that is not a plain owner/name', async () => {
    const rec = { path: 'a.ts', from_line: 1, pr_source_commit: 'a'.repeat(40), pr_target_commit: 'b'.repeat(40) };
    const bad = ['https://evil.example/o/r/pull/1', 'https://github.com/o/r?x=/pull/1', 'https://github.com/o/r/pull/1x', 'http://github.com/o/r/pull/1'];
    expect(parseAacrDataset(JSON.stringify(bad.map((pr_url) => ({ ...rec, pr_url }))))).toEqual([]);
    expect(parseAacrDataset(JSON.stringify([{ ...rec, pr_url: 'https://github.com/o/r/pull/1' }])).map((p) => p.id)).toEqual(['o/r#1']);
    const fetchDiff = vi.fn(async () => GIT_DIFF);
    const { skipped } = await withDiffs([{ id: 'x', repo: 'o/..', title: '', body: '', diff: '', issues: [], baseSha: 'abcdef1', headSha: '1234567' }], { fetchDiff, cacheDir: tmpdir() });
    expect(skipped[0]?.reason).toMatch(/invalid repository/);
    expect(fetchDiff).not.toHaveBeenCalled();
  });
});

describe('legacy and side handling', () => {
  it('keeps legacy records that carry pr_url with an annotations array', () => {
    const rec = { pr_url: 'https://github.com/o/r/pull/1', diff: 'd', annotations: [{ path: 'a.ts', line: 2, text: 'x' }] };
    expect(parseAacrDataset(JSON.stringify([rec])).map((p) => [p.diff, p.issues.length])).toEqual([['d', 1]]);
  });
  it('does not match a head-side finding against a base-side annotation', () => {
    const issue: BenchIssue = { file: 'a.ts', startLine: 3, endLine: 3, text: '', side: 'left' };
    expect(classifyMatch({ severity: 'low', kind: 'style', title: 't', evidence: '', file: 'a.ts', line: 3 }, issue)).toBe('none');
  });
  it('leaves base-side annotations out of the recall denominator and reports them', async () => {
    const p = pr('p', [issue('a.ts', 3), { ...issue('b.ts', 5), side: 'left' }]);
    const s = await scorePr(p, { findings: [finding('a.ts:3')], completed: true, tokens: 0, durationMs: 0 });
    expect(s).toMatchObject({ issues: 1, excludedIssues: 1, matchedIssues: 1 });
    const m = aggregateScores('m', [s]);
    expect(m).toMatchObject({ recall: 1, excludedIssues: 1 });
    const out = formatBenchReport({ dataset: 'd', version: 'v', datasetHash: 'h', sampleSize: 1, models: [m] });
    expect(out).toContain('1 base-side (left) issues excluded from recall');
  });
});
