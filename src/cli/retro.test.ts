import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { parseCli } from './args.js';
import { retroCommand } from './retro.js';
import { appendBranchLines } from '../core/metrics-branch.js';

describe('retro flags', () => {
  it('parses defaults and flags', () => {
    expect(parseCli(['retro'], '/w')).toMatchObject({ kind: 'retro', json: false });
    expect(parseCli(['retro', '--branch', 'b', '--since', '7d', '--json', '--repo', '/x'], '/w')).toMatchObject({ kind: 'retro', json: true, branch: 'b', since: '7d' });
  });
  it('rejects a bad --since', () => {
    expect(parseCli(['retro', '--since', 'soon'], '/w')).toMatchObject({ kind: 'error' });
    expect(parseCli(['retro', '--since', '0d'], '/w')).toMatchObject({ kind: 'error' });
  });
});

describe('retroCommand', () => {
  let root: string;
  let repo: string;
  const logs: string[] = [];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'tc-retro-'));
    const origin = join(root, 'origin.git');
    await execa('git', ['init', '--quiet', '--bare', origin]);
    repo = join(root, 'repo');
    await execa('git', ['clone', '--quiet', origin, repo]);
    logs.length = 0;
    vi.spyOn(console, 'log').mockImplementation((s: unknown) => void logs.push(String(s)));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it('prints [] in JSON mode when the branch is missing', async () => {
    await retroCommand({ kind: 'retro', repoPath: repo, json: true });
    expect(logs).toEqual(['[]']);
  });

  it("counts only the checkout's own repo, even when foreign rows outnumber it", async () => {
    const now = new Date('2026-12-16T12:00:00Z');
    const dec = (repoSlug: string, pr: number): string => JSON.stringify({ repo: repoSlug, prNumber: pr, timestamp: '2026-12-15T12:00:00Z', headSha: 'abcdef1', review: { verdict: null, sha: null } });
    await appendBranchLines(repo, [...[1, 2, 3, 4].map((pr) => dec('x/y', pr)), ...[1, 2, 3].map((pr) => dec('o/r', pr))], { file: 'decisions.jsonl' });
    await retroCommand({ kind: 'retro', repoPath: repo, json: true }, now, async () => 'https://github.com/o/r.git');
    const findings = JSON.parse(logs.join('\n')) as { count: number; evidence: { prUrl: string }[] }[];
    expect(findings).toHaveLength(1);
    expect(findings[0]!.count).toBe(3);
    expect(findings[0]!.evidence.every((e) => e.prUrl.startsWith('https://github.com/o/r/'))).toBe(true);
  });
});
