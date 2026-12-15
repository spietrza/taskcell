import { describe, expect, it } from 'vitest';
import type { GhRunner } from '../tasks/github.js';
import { blockingOnlyOnCiConfig, handOffBlockingReview } from './review-handoff.js';
import { buildPullRequestReviewComment } from './pr-review.js';
import { extractCommentVerdict } from './review-prompt.js';
import { buildRevisionChecklist, currentBlockingReview } from './pr-feedback.js';
import type { PullRequestFeedback } from './pr-feedback.js';
import type { PullRequestForReview, ReviewPullRequestResult } from './pr-review.js';

const HEAD = 'a'.repeat(40);
const blocking = (finding: string): string => buildPullRequestReviewComment(`Verdict: BLOCKING\n\nRisk: low — x\n\n## Blocking\n\n- ${finding}`, HEAD);

function result(over: Partial<PullRequestForReview> = {}, body = blocking('`src/a.ts:3` loses data'), verdict: ReviewPullRequestResult['verdict'] = 'blocking'): ReviewPullRequestResult {
  const pr = { repoSlug: 'o/r', number: 7, title: '', body: '', url: '', author: 'app/github-actions', headRefName: 'chore/taskcell-gh-o-r-7-x', headRefOid: HEAD, baseRefName: 'main', isCrossRepository: false, headRepositoryOwner: 'o', diff: '', labels: ['taskcell:needs-human-review'], ...over } as PullRequestForReview;
  return { pr, commentBody: body, ...(verdict !== undefined ? { verdict } : {}) };
}

const revisionSummary = (n: number): unknown => ({ author: { login: 'github-actions' }, body: `## Revision Summary\n\n<!-- taskcell-revision: ${String(n).repeat(40)} -->`, createdAt: `2024-01-0${n}T00:00:00Z` });

function ghFor(opts: { rounds?: number; head?: string; labels?: string[] } = {}): { gh: GhRunner; edits: string[][] } {
  const edits: string[][] = [];
  const gh: GhRunner = async (args) => {
    if (args[0] === 'api' && args[1] === 'graphql') {
      return JSON.stringify({ data: { repository: { pullRequest: { isDraft: false, headRefOid: HEAD, commits: { nodes: [] }, reviewThreads: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: Array.from({ length: opts.rounds ?? 0 }, (_, i) => revisionSummary(i + 1)) } } } } });
    }
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: opts.head ?? HEAD, labels: (opts.labels ?? ['taskcell:needs-human-review']).map((name) => ({ name })) });
    if (args[0] === 'pr' && args[1] === 'edit') edits.push(args);
    return '';
  };
  return { gh, edits };
}

describe('handOffBlockingReview', () => {
  it('labels a blocking factory PR below the cap', async () => {
    const { gh, edits } = ghFor({ rounds: 1 });
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(true);
    expect(edits[0]).toContain('needs revision');
  });
  it('does not label at the cap', async () => {
    const { gh, edits } = ghFor({ rounds: 2 });
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
  it('does not label when every blocking finding is on CI config', async () => {
    const { gh, edits } = ghFor();
    expect(await handOffBlockingReview(result({}, blocking('`.github/workflows/ci.yml` leaks a secret')), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
  it('treats CI/CD and push/pull prose as no path', async () => {
    expect(blockingOnlyOnCiConfig(blocking('CI/CD push/pull handling is wrong in `.github/workflows/ci.yml`'))).toBe(true);
    expect(blockingOnlyOnCiConfig(blocking('CI/CD push/pull handling is wrong'))).toBe(false);
    expect(blockingOnlyOnCiConfig(blocking('`.github/workflows/ci.yml` and `src/a.ts` are wrong'))).toBe(false);
  });
  it('does not label a human PR or a fork PR', async () => {
    const { gh, edits } = ghFor();
    expect(await handOffBlockingReview(result({ author: 'alice' }), gh, () => undefined)).toBe(false);
    expect(await handOffBlockingReview(result({ headRefName: 'feature/x' }), gh, () => undefined)).toBe(false);
    expect(await handOffBlockingReview(result({ isCrossRepository: true }), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
  it('does not label a clean verdict', async () => {
    const { gh } = ghFor();
    expect(await handOffBlockingReview(result({}, 'x', 'clean'), gh, () => undefined)).toBe(false);
  });
  it('does not label when the head moved during the review', async () => {
    const { gh, edits } = ghFor({ head: 'b'.repeat(40) });
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
  it('does not label when the routing labels changed during the review', async () => {
    const { gh, edits } = ghFor({ labels: ['taskcell:revising'] });
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
});

describe('a blocking review in any posted format', () => {
  const fb = (body: string): PullRequestFeedback => ({ headRefOid: HEAD, headCommittedDate: '', isDraft: false, threads: [], items: [{ source: 'comment', author: 'github-actions', authorAssociation: 'NONE', authorIsBot: true, body, createdAt: '2024-01-02T00:00:00Z' } as PullRequestFeedback['items'][number]] });
  const marker = `<!-- taskcell-pr-review: ${HEAD} -->`;
  it.each([
    ['plain', buildPullRequestReviewComment('Verdict: BLOCKING\n\n## Blocking\n\n- a thing', HEAD)],
    ['fallback notice', buildPullRequestReviewComment('Verdict: BLOCKING\n\n## Blocking\n\n- a thing', HEAD, { fallbackNote: 'Primary failed.' })],
    ['reviewed by line', `## Taskcell Review\n\nReviewed by claude @ aaaaaaa:\n\nVerdict: BLOCKING\n\n## Blocking\n\n- a thing\n\n${marker}`],
  ])('%s is read as blocking and answered', (_name, body) => {
    expect(extractCommentVerdict(body)).toBe('blocking');
    expect(currentBlockingReview(fb(body))).toBeDefined();
    expect(buildRevisionChecklist(fb(body), []).length).toBeGreaterThan(0);
  });
  it('does not read a verdict quoted inside the notice', () => {
    expect(extractCommentVerdict('## Taskcell Review\n\n> Verdict: BLOCKING\n\ntext')).toBeUndefined();
  });
});

describe('hand-off details', () => {
  it('a root source file next to a CI path is not CI-only', () => {
    expect(blockingOnlyOnCiConfig(blocking('`.github/workflows/ci.yml` and `package.json` are wrong'))).toBe(false);
  });
  it('the legacy review trigger label counts as a routing label', async () => {
    const { gh, edits } = ghFor({ labels: ['taskcell:needs-human-review', 'ready for vanguard review'] });
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
  it('uses the cap from the repo revise caller', async () => {
    const edits: string[][] = [];
    const base = ghFor({ rounds: 3 }).gh;
    const gh: GhRunner = async (a, ...r) => {
      if (a[0] === 'api' && a[1]?.includes('contents/.github/workflows/taskcell-revise.yml')) return "with:\n      max-rounds: '5'\n";
      if (a[0] === 'pr' && a[1] === 'edit') edits.push(a);
      return base(a, ...r);
    };
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(true);
    expect(edits.length).toBe(1);
  });
  it('a completion warning before the verdict does not hide it from revise', () => {
    const body = buildPullRequestReviewComment('Verdict: BLOCKING\n\n## Blocking\n\n- a thing', HEAD, { completed: false });
    const fb: PullRequestFeedback = { headRefOid: HEAD, headCommittedDate: '', isDraft: false, threads: [], items: [{ source: 'comment', author: 'github-actions', authorAssociation: 'NONE', authorIsBot: true, body, createdAt: '2024-01-02T00:00:00Z' } as PullRequestFeedback['items'][number]] };
    expect(currentBlockingReview(fb)).toBeDefined();
  });
});
