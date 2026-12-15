import { describe, expect, it, vi } from 'vitest';
import { inRunReviewHandOff, onlyCiConfigFindings, reviseAfterBlockingReview } from './auto-revise.js';
import type { PullRequestForReview } from './pr-review.js';
import { revisionMarker } from './pr-feedback.js';
import { buildPullRequestReviewComment } from './pr-review.js';

const pr = (over: Partial<PullRequestForReview> = {}): PullRequestForReview => ({
  repoSlug: 'o/r', number: 7, title: 't', body: '', url: 'u', author: 'app/bot', headRefName: 'chore/taskcell-gh-o-r-1-x', headRefOid: 'abc', baseRefName: 'main',
  isCrossRepository: false, headRepositoryOwner: 'o', diff: '', labels: [], ...over,
});
const blocking = (file: string): string => `## Taskcell Review\n\nVerdict: BLOCKING\n\n## Blocking\n\n- [high] Broken check in \`${file}\`\n`;
const feedback = (rounds: number): string => JSON.stringify({ data: { repository: { pullRequest: {
  headRefOid: 'abc', isDraft: false, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
  comments: { nodes: Array.from({ length: rounds }, (_, i) => ({ body: revisionMarker(`sha${i}`), author: { login: 'github-actions' }, createdAt: `2026-01-0${i + 1}T00:00:00Z`, authorAssociation: 'NONE' })) },
} } } });

const run = async (p: PullRequestForReview, body: string, rounds = 0): Promise<{ added: boolean; edits: string[][] }> => {
  const edits: string[][] = [];
  const gh = vi.fn(async (args: string[]): Promise<string> => {
    if (args[0] === 'api' && args[1] === 'graphql') return feedback(rounds);
    if (args[0] === 'pr' && args[1] === 'edit') edits.push(args);
    if (args[0] === 'label') return JSON.stringify([]);
    return '[]';
  });
  const added = await reviseAfterBlockingReview(p, body, { gh });
  return { added, edits };
};

describe('reviseAfterBlockingReview', () => {
  it('labels a factory PR below the cap', async () => {
    const r = await run(pr(), blocking('src/a.ts'));
    expect(r.added).toBe(true);
    expect(r.edits.flat()).toContain('needs revision');
  });
  it('does not label at the cap', async () => {
    expect((await run(pr(), blocking('src/a.ts'), 2)).added).toBe(false);
  });
  it('does not label when every finding is on CI config', async () => {
    expect((await run(pr(), blocking('.github/workflows/ci.yml'))).added).toBe(false);
  });
  it('does not label a non-factory PR', async () => {
    const r = await run(pr({ author: 'someone', headRefName: 'feature/x' }), blocking('src/a.ts'));
    expect(r.added).toBe(false);
    expect(r.edits).toEqual([]);
  });
});

describe('inRunReviewHandOff', () => {
  const text = 'Verdict: BLOCKING\n\n- [high] bug in `src/a.ts`\n';
  it('hands off a draft whose review still blocks', () => {
    expect(inRunReviewHandOff(text, { reviewUnavailable: false, budgetSpent: false })).toEqual({ blocking: true, handOff: true });
  });
  it('does not hand off when the budget was spent', () => {
    expect(inRunReviewHandOff(text, { reviewUnavailable: false, budgetSpent: true }).handOff).toBe(false);
  });
  it('does not hand off CI-config-only findings', () => {
    expect(inRunReviewHandOff('Verdict: BLOCKING\n\n## Blocking\n\n- [high] bad `.github/workflows/ci.yml`\n', { reviewUnavailable: false, budgetSpent: false })).toEqual({ blocking: true, handOff: false });
  });
  it('ignores a clean review', () => {
    expect(inRunReviewHandOff('Verdict: NO BLOCKING FINDINGS', { reviewUnavailable: false, budgetSpent: false }).blocking).toBe(false);
  });
});

describe('onlyCiConfigFindings', () => {
  it('needs every finding on CI config', () => {
    expect(onlyCiConfigFindings(['x `.github/workflows/a.yml`', 'y src/a.ts'])).toBe(false);
    expect(onlyCiConfigFindings([])).toBe(false);
  });
});

describe('CI-only filter', () => {
  it('a source finding that mentions a workflow is not CI-only', () => {
    expect(onlyCiConfigFindings(['Fix `src/check.ts`: it breaks `.github/workflows/ci.yml`'])).toBe(false);
    expect(onlyCiConfigFindings(['bad `.github/workflows/ci.yml:12`'])).toBe(true);
  });
});

describe('host notes before the verdict', () => {
  it.each([
    ['the fallback-provider note', { fallbackNote: '⚠️ Reviewed by codex because the primary reviewer failed.' }],
    ['the truncation note', { completed: false }],
  ])('keeps a CI-only blocking review carrying %s out of revise', async (_why, opts) => {
    const body = buildPullRequestReviewComment('Verdict: BLOCKING\n\n## Blocking\n\n- [high] bad `.github/workflows/ci.yml`\n', 'abc', opts);
    expect((await run(pr(), body)).added).toBe(false);
  });
});
