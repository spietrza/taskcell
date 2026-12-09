import { expect, test, vi } from 'vitest';
import { ProviderLimitError } from '../core/errors.js';

const reviewPullRequest = vi.fn();
vi.mock('../runners/pr-review.js', () => ({ reviewPullRequest: (...a: unknown[]): unknown => reviewPullRequest(...a), commentPullRequest: async (): Promise<void> => undefined }));
const { runPrJob } = await import('./pr-job.js');

const job = { kind: 'review' as const, pr: 5, repoSlug: 'o/r' };
const deps = { choice: {}, sandboxContext: { proxyMode: false, destroy: async () => undefined }, repoPath: '/r', gh: async (): Promise<string> => '' } as never;

test('a review reports its outcome to the PR loop: reviewed when it completed, parked when a provider limit parked it', async () => {
  reviewPullRequest.mockResolvedValueOnce({ pr: { url: 'https://github.com/o/r/pull/5', headRefOid: 'abc' }, commentBody: 'x' });
  await expect(runPrJob(job, deps)).resolves.toEqual({ prUrl: 'https://github.com/o/r/pull/5', prJobOutcome: 'reviewed', prJobHeadSha: 'abc' });
  reviewPullRequest.mockRejectedValueOnce(new ProviderLimitError('rate_limit_error: usage limit reached'));
  await expect(runPrJob(job, deps)).resolves.toEqual({ prJobOutcome: 'parked' });
});
