import { afterEach, describe, expect, it, vi } from 'vitest';
import { readdir, rm } from 'node:fs/promises';
import { execa } from 'execa';
import { BENCH_FINDINGS_INSTRUCTION, makeScratchRepo, makeCloseCallJudge, parseBenchModel, reviewerBenchCommand } from './eval-reviewer-bench.js';
import { buildPullRequestReviewPrompt } from '../runners/pr-review.js';
import { findingsOfReply, locateFinding } from '../evals/reviewer-bench.js';
import { parseCli } from './args.js';

const dataset = JSON.stringify([{ id: 'p1', repo: 'o/r', diff: 'd', comments: [{ path: 'a.ts', line: 3, text: 'bug' }] }]);
const cmd = { kind: 'eval' as const, json: false, suggest: false, repoPath: '.', reviewerBench: true, benchModels: 'codex/gpt-6-sol' };

afterEach(() => vi.restoreAllMocks());

describe('reviewerBenchCommand', () => {
  it('prints the dataset hash and per-model metrics using the injected reviewer', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await reviewerBenchCommand(cmd, {
      readDataset: async () => dataset,
      review: async () => ({ findings: [{ severity: 'high', kind: 'correctness', title: 't', evidence: 'a.ts:3' }], completed: true, tokens: 5, durationMs: 1000 }),
    });
    const out = String(log.mock.calls[0]?.[0]);
    expect(out).toContain('data/v2');
    expect(out).toMatch(/sha256:[0-9a-f]{64}/);
    expect(out).toContain('precision 100.0%');
  });
  it('fails with no results when every sampled PR is skipped', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const flat = JSON.stringify([{ pr_url: 'https://github.com/o/r/pull/1', path: 'a.ts', from_line: 1, pr_source_commit: 'a'.repeat(40), pr_target_commit: 'b'.repeat(40) }]);
    await expect(reviewerBenchCommand(cmd, { readDataset: async () => flat, fetchDiff: async () => { throw new Error('HTTP 404'); }, cacheDir: '/nonexistent-aacr-cache', review: async () => { throw new Error('no review expected'); } })).rejects.toThrow(/all 1 sampled PRs were skipped/);
    expect(log).not.toHaveBeenCalled();
  });
  it('requires --bench-models', async () => {
    await expect(reviewerBenchCommand({ kind: 'eval', json: false, suggest: false, repoPath: '.', reviewerBench: true }, { readDataset: async () => dataset })).rejects.toThrow(/bench-models/);
  });
});

describe('helpers', () => {
  it('parses provider/model and rejects unknown providers', () => {
    expect(parseBenchModel('codex/gpt-6-sol')).toEqual({ provider: 'codex', model: 'gpt-6-sol' });
    expect(parseBenchModel('claude')).toEqual({ provider: 'claude' });
    expect(() => parseBenchModel('nope/x')).toThrow(/unknown provider/);
  });
  it('judge says yes only for a YES reply', async () => {
    const f = { severity: 'low' as const, kind: 'style' as const, title: 't', evidence: 'e' };
    const i = { file: 'a', startLine: 1, endLine: 1, text: 'x' };
    expect(await makeCloseCallJudge(async () => 'YES')(f, i)).toBe(true);
    expect(await makeCloseCallJudge(async () => 'NO, YES')(f, i)).toBe(false);
  });
  it('parses the eval bench flags', () => {
    expect(parseCli(['eval', '--reviewer-bench', '--bench-sample', '7', '--bench-models', 'a/b'], '/repo')).toMatchObject({ kind: 'eval', reviewerBench: true, benchSample: 7, benchModels: 'a/b' });
  });
});

describe('findings instruction', () => {
  it('goes into the trusted task instructions, and a reply that follows it is scorable', () => {
    const pr = { repoSlug: 'o/r', number: 0, title: '', body: '', url: '', author: 'b', headRefName: 'h', headRefOid: 'x', baseRefName: 'main', isCrossRepository: false, headRepositoryOwner: '', diff: 'd', labels: [] };
    const prompt = buildPullRequestReviewPrompt(pr, { extraInstructions: [BENCH_FINDINGS_INSTRUCTION] });
    const at = prompt.indexOf(BENCH_FINDINGS_INSTRUCTION);
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(prompt.indexOf('</task_instructions>'));
    expect(buildPullRequestReviewPrompt(pr)).not.toContain('<findings>');
    const reply = 'Verdict: BLOCKING\n\n- bug\n\n<findings>[{"severity":"high","kind":"correctness","title":"t","evidence":"src/a.ts:12 off by one"}]</findings>';
    expect(findingsOfReply(reply).map(locateFinding)).toMatchObject([{ file: 'src/a.ts', line: 12 }]);
  });
});

describe('makeScratchRepo', () => {
  it('is an empty git repo on main, not the working checkout', async () => {
    const dir = await makeScratchRepo();
    try {
      expect((await execa('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'])).stdout).toBe('main');
      expect((await readdir(dir)).filter((f) => f !== '.git')).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
