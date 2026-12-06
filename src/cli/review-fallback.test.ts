import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentError } from '../core/errors.js';
import { buildPullRequestReviewComment } from '../runners/pr-review.js';
import { fallbackReviewNote } from '../core/primary-failure.js';
import { publishReviewVerdict } from '../pipeline/review-publish.js';
import { recordPrimaryFailure, takePrimaryFailure } from './review-fallback.js';

const env = (): NodeJS.ProcessEnv => ({ RUNNER_TEMP: mkdtempSync(join(tmpdir(), 'rf-')), GITHUB_RUN_ID: '42' });

describe('primary failure hand-off between the two review calls', () => {
  it('fallback after an auth failure: classified as auth and consumed once', () => {
    const e = env();
    recordPrimaryFailure('o/r', '7', 'codex', new AgentError('refresh token was already used. log out and sign in again'), e);
    expect(takePrimaryFailure('o/r', '7', 'claude', e)).toEqual({ provider: 'codex', kind: 'auth' });
    expect(takePrimaryFailure('o/r', '7', 'claude', e)).toBeUndefined();
  });
  it('fallback after a non-auth failure: generic kind', () => {
    const e = env();
    recordPrimaryFailure('o/r', '7', 'codex', new AgentError('socket hang up'), e);
    expect(takePrimaryFailure('o/r', '7', 'claude', e)).toEqual({ provider: 'codex', kind: 'error' });
  });
  it('primary success: nothing recorded, no note', () => {
    expect(takePrimaryFailure('o/r', '7', 'codex', env())).toBeUndefined();
  });
  it('ignores a failure of the same provider and a run outside Actions', () => {
    const e = env();
    recordPrimaryFailure('o/r', '7', 'codex', new AgentError('x'), e);
    expect(takePrimaryFailure('o/r', '7', 'codex', e)).toBeUndefined();
    recordPrimaryFailure('o/r', '7', 'codex', new AgentError('x'), {});
    expect(takePrimaryFailure('o/r', '7', 'claude', {})).toBeUndefined();
  });
});

describe('the review comment', () => {
  it('carries the note only when the fallback reviewed', () => {
    const note = fallbackReviewNote({ provider: 'codex', kind: 'auth' }, 'claude');
    expect(buildPullRequestReviewComment('Verdict: pass', 'abc', { fallbackNote: note })).toContain(`> ${note}`);
    expect(buildPullRequestReviewComment('Verdict: pass', 'abc')).not.toContain('primary reviewer');
  });
  it('main-loop review puts the note under the heading', async () => {
    const posted: string[][] = [];
    const gh = async (args: string[]): Promise<string> => { posted.push(args); return ''; };
    const outcome = { name: 'reviewer', result: { finalText: 'looks fine', completed: true } } as never;
    const base = { prUrl: 'https://github.com/o/r/pull/3', headSha: 'abcdef1234', reviewerOutcome: outcome, attribution: 'claude', gh };
    await publishReviewVerdict({ ...base, fallbackNote: 'NOTE-X' });
    await publishReviewVerdict(base);
    const body = (i: number): string => posted[i]![posted[i]!.indexOf('--body') + 1]!;
    expect(body(0).split('\n\n')[1]).toBe('> NOTE-X');
    expect(body(1)).not.toContain('NOTE-X');
  });
});
