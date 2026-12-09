import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  aggregateScores, classifyMatch, datasetHash, findingsOfReply, formatBenchReport, locateFinding, matchFindings,
  parseAacrDataset, runReviewerBench, samePath, samplePrs, scorePr, withDiffs, JUDGE_WINDOW, LINE_TOLERANCE,
} from './reviewer-bench.js';
import type { BenchIssue, BenchPr } from './reviewer-bench.js';
import type { Finding } from '../wire.js';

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
      return 'diff --git';
    };
    const first = await withDiffs(parseAacrDataset(text), { fetchDiff, cacheDir: dir });
    expect(first.prs.map((p) => p.diff)).toEqual(['diff --git']);
    expect(first.skipped).toEqual([{ prId: 'ClickHouse/ClickHouse#74715', reason: 'HTTP 404' }]);
    const second = await withDiffs(parseAacrDataset(text).slice(0, 1), { fetchDiff, cacheDir: dir });
    expect(second.prs.map((p) => p.diff)).toEqual(['diff --git']);
    expect(calls).toEqual([head1, '79224f240cf020f73a9f492ce293d046fc0b7949']);
    await rm(dir, { recursive: true });
  });
  it('keys the cache by base and head, so a different base refetches', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aacr-'));
    const fetchDiff = async (_repo: string, base: string): Promise<string> => `diff from ${base}`;
    const [p] = parseAacrDataset(text);
    const other = 'f'.repeat(40);
    const a = await withDiffs([p!], { fetchDiff, cacheDir: dir });
    const b = await withDiffs([{ ...p!, baseSha: other }], { fetchDiff, cacheDir: dir });
    expect([a.prs[0]?.diff, b.prs[0]?.diff]).toEqual([`diff from ${base1}`, `diff from ${other}`]);
    await rm(dir, { recursive: true });
  });
  it('keys the cache by repository too, so identical short SHAs in two repos fetch separately', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aacr-'));
    const fetchDiff = async (repo: string): Promise<string> => `diff of ${repo}`;
    const pr = { id: 'x', title: '', body: '', diff: '', issues: [], baseSha: 'abcdef1', headSha: '1234567' };
    const a = await withDiffs([{ ...pr, repo: 'a/one' }], { fetchDiff, cacheDir: dir });
    const b = await withDiffs([{ ...pr, repo: 'b/two' }], { fetchDiff, cacheDir: dir });
    expect([a.prs[0]?.diff, b.prs[0]?.diff]).toEqual(['diff of a/one', 'diff of b/two']);
    await rm(dir, { recursive: true });
  });
  it('accepts only github.com PR URLs and skips a repo that is not a plain owner/name', async () => {
    const rec = { path: 'a.ts', from_line: 1, pr_source_commit: 'a'.repeat(40), pr_target_commit: 'b'.repeat(40) };
    const bad = ['https://evil.example/o/r/pull/1', 'https://github.com/o/r?x=/pull/1', 'https://github.com/o/r/pull/1x', 'http://github.com/o/r/pull/1'];
    expect(parseAacrDataset(JSON.stringify(bad.map((pr_url) => ({ ...rec, pr_url }))))).toEqual([]);
    expect(parseAacrDataset(JSON.stringify([{ ...rec, pr_url: 'https://github.com/o/r/pull/1' }])).map((p) => p.id)).toEqual(['o/r#1']);
    const fetchDiff = vi.fn(async () => 'd');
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
