import { afterEach, describe, expect, it, vi } from 'vitest';
import { readdir, rm } from 'node:fs/promises';
import { execa } from 'execa';
import { BENCH_FINDINGS_INSTRUCTION, makeScratchRepo, makeCloseCallJudge, parseBenchModel, publicCompareDiff, reviewerBenchCommand } from './eval-reviewer-bench.js';
import { buildPullRequestReviewPrompt } from '../runners/pr-review.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BenchPr } from '../evals/reviewer-bench.js';
import { findingsOfReply, locateFinding, withDiffs } from '../evals/reviewer-bench.js';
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

describe('publicCompareDiff', () => {
  const bodyOf = (chunks: string[], stall = false): typeof fetch => (async (_u: unknown, init?: RequestInit) => {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c): void { init?.signal?.addEventListener('abort', () => c.error(new Error('aborted'))); },
      pull(c): void { const next = chunks.shift(); if (next !== undefined) c.enqueue(enc.encode(next)); else if (!stall) c.close(); },
    });
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  it('returns the body', async () => {
    expect(await publicCompareDiff('o/r', 'a', 'b', { fetchImpl: bodyOf(['diff ', '--git']) })).toBe('diff --git');
  });
  it('counts bytes, not characters, against the limit', async () => {
    // 4 two-byte characters: 4 characters but 8 bytes.
    await expect(publicCompareDiff('o/r', 'a', 'b', { fetchImpl: bodyOf(['éééé']), maxBytes: 6 })).rejects.toThrow(/larger than 6 bytes/);
    expect(await publicCompareDiff('o/r', 'a', 'b', { fetchImpl: bodyOf(['éééé']), maxBytes: 8 })).toBe('éééé');
  });
  it('fails when the body exceeds the byte limit', async () => {
    await expect(publicCompareDiff('o/r', 'a', 'b', { fetchImpl: bodyOf(['xxxx', 'xxxx']), maxBytes: 6 })).rejects.toThrow(/larger than 6 bytes/);
  });
  it('fails when the body read outlives the deadline', async () => {
    await expect(publicCompareDiff('o/r', 'a', 'b', { fetchImpl: bodyOf(['diff'], true), timeoutMs: 20 })).rejects.toThrow(/timed out/);
  });
  it.each([
    ['oversized', { maxBytes: 8 }, /larger than 8 bytes/],
    ['stalled', { timeoutMs: 20 }, /timed out/],
  ] as const)('skips a PR whose download is %s and still fetches the next', async (_n, limits, reason) => {
    const dir = await mkdtemp(join(tmpdir(), 'aacr-'));
    const good = 'diff --git a/f b/f\nindex 1..2\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b\n';
    const pr = (id: string, headSha: string): BenchPr => ({ id, repo: 'o/r', title: '', body: '', diff: '', issues: [], baseSha: 'abcdef1', headSha });
    const fetchDiff = (repo: string, base: string, head: string): Promise<string> => publicCompareDiff(repo, base, head, {
      ...limits,
      fetchImpl: head === '1111111' ? bodyOf(['x'.repeat(64)], true) : bodyOf([good]),
      ...(head === '1111111' ? {} : { maxBytes: 1000, timeoutMs: 1000 }),
    });
    const { prs, skipped } = await withDiffs([pr('bad', '1111111'), pr('ok', '2222222')], { fetchDiff, cacheDir: dir });
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ prId: 'bad' });
    expect(skipped[0]?.reason).toMatch(reason);
    expect(prs.map((p) => [p.id, p.diff])).toEqual([['ok', good]]);
  });
});
