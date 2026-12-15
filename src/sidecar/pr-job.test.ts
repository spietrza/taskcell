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

/** A PR with labels and a `gh` that edits them; `failEdit` fails the next label edit that adds `label`. */
function labelled(initial: string[]): { labels: string[]; gh: (a: string[]) => Promise<string>; failAdd: Set<string> } {
  const labels = [...initial];
  const failAdd = new Set<string>();
  const gh = async (a: string[]): Promise<string> => {
    if (a[0] === 'pr' && a[1] === 'view') return JSON.stringify({ labels: labels.map((name) => ({ name })) });
    if (a[0] === 'pr' && a[1] === 'edit') {
      if (a.some((v, i) => v === '--add-label' && failAdd.has(a[i + 1]!))) throw new Error('HTTP 502');
      a.forEach((v, i) => { if (v === '--remove-label') labels.splice(labels.indexOf(a[i + 1]!), 1); if (v === '--add-label') labels.push(a[i + 1]!); });
    }
    if (a[0] === 'label' && a[1] === 'list') return JSON.stringify([{ name: 'taskcell:rate-limited' }, { name: 'ready for taskcell review' }]);
    return '';
  };
  return { labels, gh, failAdd };
}

test('park: the marker is posted before the hold; a failed marker writes no hold and gives the trigger back', async () => {
  const pr = labelled(['taskcell:reviewing']);
  const order: string[] = [];
  commentPullRequest.mockImplementationOnce(async () => { order.push(`comment with ${pr.labels.join(',')}`); throw new Error('HTTP 502'); });
  reviewPullRequest.mockRejectedValueOnce(new ProviderLimitError('rate_limit_error: usage limit reached'));
  await expect(runPrJob(job, { ...(deps as object), gh: pr.gh } as never)).rejects.toThrow(/parking PR #5 on the provider limit failed \(the marker comment, nothing was held: HTTP 502\); the review trigger is back/);
  expect(order).toEqual(['comment with taskcell:reviewing']); // no hold before the marker
  expect(pr.labels).toEqual(['ready for taskcell review']);
});

test('park: a hold that fails after the marker gives the trigger back and fails the run', async () => {
  const pr = labelled(['taskcell:reviewing']);
  pr.failAdd.add('taskcell:rate-limited');
  reviewPullRequest.mockRejectedValueOnce(new ProviderLimitError('rate_limit_error: usage limit reached'));
  await expect(runPrJob(job, { ...(deps as object), gh: pr.gh } as never)).rejects.toThrow(/\(the hold label: HTTP 502\); the review trigger is back/);
  expect(commentPullRequest).toHaveBeenCalled();
  expect(pr.labels).toEqual(['ready for taskcell review']);
});

test('park: marker and trigger restore both failing leaves the in-flight claim, which the PR loop recovers once stale (hub/pr-loop.test.ts)', async () => {
  const pr = labelled(['taskcell:reviewing']);
  commentPullRequest.mockImplementationOnce(async () => { throw new Error('HTTP 502'); });
  pr.failAdd.add('ready for taskcell review');
  reviewPullRequest.mockRejectedValueOnce(new ProviderLimitError('rate_limit_error: usage limit reached'));
  await expect(runPrJob(job, { ...(deps as object), gh: pr.gh } as never)).rejects.toThrow(/restoring the review trigger failed too/);
  expect(pr.labels).toEqual(['taskcell:reviewing']);
});

test('a blocking review of a factory PR hands it to revise (the hub job calls the hand-off)', async () => {
  const head = 'a'.repeat(40);
  const edits: string[][] = [];
  const gh = async (a: string[]): Promise<string> => {
    if (a[0] === 'api' && a[1] === 'graphql') return JSON.stringify({ data: { repository: { pullRequest: { isDraft: false, headRefOid: head, commits: { nodes: [] }, reviewThreads: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: [] } } } } });
    if (a[0] === 'pr' && a[1] === 'view') return JSON.stringify({ headRefOid: head, labels: [{ name: 'taskcell:reviewing' }] });
    if (a[0] === 'pr' && a[1] === 'edit') edits.push(a);
    return '';
  };
  const pr = { repoSlug: 'o/r', number: 5, url: 'u', author: 'app/github-actions', headRefName: 'chore/taskcell-gh-o-r-5-x', headRefOid: head, isCrossRepository: false, labels: ['taskcell:reviewing'] };
  reviewPullRequest.mockResolvedValueOnce({ pr, verdict: 'blocking', commentBody: '## Taskcell Review\n\nVerdict: BLOCKING\n\n## Blocking\n\n- `src/a.ts` loses data' });
  await runPrJob(job, { ...(deps as object), gh } as never);
  expect(edits.some((e) => e.includes('needs revision'))).toBe(true);
});

test('a blocking review of a human PR is not handed to revise by the hub job', async () => {
  const head = 'a'.repeat(40);
  const edits: string[][] = [];
  const gh = async (a: string[]): Promise<string> => {
    if (a[0] === 'pr' && a[1] === 'edit') edits.push(a);
    return '';
  };
  const pr = { repoSlug: 'o/r', number: 6, url: 'u', author: 'alice', headRefName: 'feature/x', headRefOid: head, isCrossRepository: false, labels: ['taskcell:reviewing'] };
  reviewPullRequest.mockResolvedValueOnce({ pr, verdict: 'blocking', commentBody: '## Taskcell Review\n\nVerdict: BLOCKING\n\n## Blocking\n\n- `src/a.ts` loses data' });
  await runPrJob(job, { ...(deps as object), gh } as never);
  expect(edits.some((e) => e.includes('needs revision'))).toBe(false);
});
