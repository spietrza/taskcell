import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewPrCommand } from './review-pr.js';
import { PullRequestReviewIncompleteError, reviewPullRequest } from '../runners/pr-review.js';
import { AgentError } from '../core/errors.js';
import type { GhRunner } from '../tasks/github.js';
import type { PullRequestReviewer } from '../runners/pr-review.js';

const CODEX_REFRESH = 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';
const FIX = 'run `codex login` and update the `CODEX_AUTH_JSON` secret';

/** One `review-pr` call as the workflow makes it; returns the posted review body (if any), the job summary and the log. */
async function review(dir: string, provider: 'codex' | 'claude', reviewer: PullRequestReviewer): Promise<{ posted?: string; summary: string; logs: string[]; error?: unknown }> {
  const bodies: string[] = [];
  const gh: GhRunner = async (args) => {
    if (args[1] === 'view') return JSON.stringify({ number: 12, headRefOid: 'abc123', baseRefName: 'main', baseRefOid: 'ba5e000' });
    if (args[0] === 'pr' && args[1] === 'review') bodies.push(args[args.indexOf('--body') + 1]!);
    return '';
  };
  const logs: string[] = [];
  let error: unknown;
  const summaryPath = join(dir, `summary-${provider}.md`);
  vi.stubEnv('GITHUB_STEP_SUMMARY', summaryPath);
  try {
    await reviewPrCommand(
      { kind: 'review-pr', prRef: 'o/r#12', repoPath: dir, egress: false, provider },
      { reviewer, reviewPullRequest: (ref, deps) => reviewPullRequest(ref, { ...deps, gh }), log: (l) => logs.push(l) },
    );
  } catch (e) {
    error = e;
  }
  const summary = await readFile(summaryPath, 'utf8').catch(() => '');
  return { ...(bodies[0] !== undefined ? { posted: bodies[0] } : {}), summary, logs, ...(error !== undefined ? { error } : {}) };
}

const ok: PullRequestReviewer = async () => ({ text: 'Verdict: NO BLOCKING FINDINGS', completed: true });
const failWith = (message: string): PullRequestReviewer => async () => {
  throw new AgentError(message);
};

describe('reviewPrCommand: primary fails, fallback reviews', () => {
  let dir = '';
  const setup = async (): Promise<void> => {
    dir = await mkdtemp(join(tmpdir(), 'vg-review-fallback-'));
    vi.stubEnv('RUNNER_TEMP', dir);
    vi.stubEnv('GITHUB_RUN_ID', '77');
  };
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it('after a Codex auth failure: the comment, summary and ::warning:: carry the same credential note', async () => {
    await setup();
    const first = await review(dir, 'codex', failWith(CODEX_REFRESH));
    expect(first.error).toBeInstanceOf(AgentError);
    expect(first.posted).toBeUndefined();
    const second = await review(dir, 'claude', ok);
    const warning = second.logs.find((l) => l.startsWith('::warning::'));
    expect(warning).toBeDefined();
    const note = warning!.slice('::warning::'.length);
    expect(note).toContain('codex');
    expect(note).toContain(FIX);
    expect(second.posted).toContain(`> ${note}`);
    expect(second.summary).toContain(note);
  });

  it('after a non-auth failure: the note names the provider with a generic reason', async () => {
    await setup();
    await review(dir, 'codex', failWith('ECONNRESET: socket hang up'));
    const second = await review(dir, 'claude', ok);
    expect(second.posted).toContain('primary reviewer (codex) failed');
    expect(second.posted).not.toContain('codex login');
    expect(second.logs.some((l) => l.startsWith('::warning::'))).toBe(true);
  });

  it('after a primary that ends without a verdict (incomplete), the fallback still carries the note', async () => {
    await setup();
    const unusable: PullRequestReviewer = async () => ({ text: 'I looked around.', completed: false });
    const first = await review(dir, 'codex', unusable);
    expect(first.error).toBeInstanceOf(PullRequestReviewIncompleteError);
    const second = await review(dir, 'claude', ok);
    const warning = second.logs.find((l) => l.startsWith('::warning::'));
    expect(warning).toBeDefined();
    const note = warning!.slice('::warning::'.length);
    expect(note).toContain('primary reviewer (codex) failed');
    expect(second.posted).toContain(`> ${note}`);
    expect(second.summary).toContain(note);
  });

  it('a primary success carries no note and no warning', async () => {
    await setup();
    const only = await review(dir, 'codex', ok);
    expect(only.posted).toBeDefined();
    expect(only.posted).not.toContain('primary reviewer');
    expect(only.summary).not.toContain('primary reviewer');
    expect(only.logs.some((l) => l.startsWith('::warning::'))).toBe(false);
  });
});
