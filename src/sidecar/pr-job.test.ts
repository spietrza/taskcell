import { expect, test, vi } from 'vitest';
import { ProviderLimitError } from '../core/errors.js';

const reviewPullRequest = vi.fn();
const commentPullRequest = vi.fn(async (): Promise<void> => undefined);
vi.mock('../runners/pr-review.js', () => ({ reviewPullRequest: (...a: unknown[]): unknown => reviewPullRequest(...a), commentPullRequest: (): Promise<void> => commentPullRequest() }));
const { runPrJob } = await import('./pr-job.js');

const job = { kind: 'review' as const, pr: 5, repoSlug: 'o/r' };
const deps = { choice: {}, sandboxContext: { proxyMode: false, destroy: async () => undefined }, repoPath: '/r', gh: async (): Promise<string> => '' } as never;

test('a review reports its outcome to the PR loop: reviewed when it completed, parked when a provider limit parked it', async () => {
  reviewPullRequest.mockResolvedValueOnce({ pr: { url: 'https://github.com/o/r/pull/5', headRefOid: 'abc' }, commentBody: 'x' });
  await expect(runPrJob(job, deps)).resolves.toEqual({ prUrl: 'https://github.com/o/r/pull/5', prJobOutcome: 'reviewed', prJobHeadSha: 'abc' });
  reviewPullRequest.mockRejectedValueOnce(new ProviderLimitError('rate_limit_error: usage limit reached'));
  await expect(runPrJob(job, deps)).resolves.toEqual({ prJobOutcome: 'parked' });
});

test('a park whose marker comment fails is undone: the hold comes off, the review trigger goes back, and the run fails', async () => {
  const labels = ['taskcell:reviewing'];
  const calls: string[][] = [];
  const gh = async (a: string[]): Promise<string> => {
    calls.push(a);
    if (a[0] === 'pr' && a[1] === 'view') return JSON.stringify({ labels: labels.map((name) => ({ name })) });
    if (a[0] === 'pr' && a[1] === 'edit') a.forEach((v, i) => { if (v === '--remove-label') labels.splice(labels.indexOf(a[i + 1]!), 1); if (v === '--add-label') labels.push(a[i + 1]!); });
    if (a[0] === 'label' && a[1] === 'list') return JSON.stringify([{ name: 'taskcell:rate-limited' }, { name: 'ready for taskcell review' }]);
    return '';
  };
  reviewPullRequest.mockRejectedValueOnce(new ProviderLimitError('rate_limit_error: usage limit reached'));
  commentPullRequest.mockRejectedValueOnce(new Error('HTTP 502'));
  await expect(runPrJob(job, { ...(deps as object), gh } as never)).rejects.toThrow(/parking PR #5 on the provider limit failed .*502.*the review trigger is back/);
  expect(labels).toEqual(['ready for taskcell review']);
});
