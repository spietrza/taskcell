import { describe, it, expect } from 'vitest';
import { verifiedMergeReport, formatVerifiedMerges } from './verified-merges.js';
import type { GhRunner } from '../tasks/github.js';

const url = (n: number, repo = 'o/r'): string => `https://github.com/${repo}/pull/${n}`;
const review = (sha: string, verdict = 'Verdict: NO BLOCKING FINDINGS', at = '2026-01-01T00:00:00Z'): object => ({
  author: { login: 'github-actions' }, authorAssociation: 'NONE', state: 'COMMENTED', submittedAt: at,
  body: `## Review\n\n${verdict}\n\n<!-- taskcell-pr-review: ${sha} -->`,
});
const commit = (sha: string, ...parents: string[]): { sha: string; parents: Array<{ sha: string }> } => ({ sha, parents: parents.map((p) => ({ sha: p })) });
const files = (...names: string[]): { status: string; files: Array<{ filename: string }> } => ({ status: 'ahead', files: names.map((filename) => ({ filename })) });

interface Pr { head: string; reviews: object[]; commits?: unknown[]; commitsFail?: boolean }

/** Fake GitHub: `pr view`, the PR's commit list and `compare` answers keyed `a...b`. */
function fakeGh(prs: Record<number, Pr>, compares: Record<string, unknown> = {}): GhRunner {
  return async (args) => {
    if (args[0] === 'pr') {
      const pr = prs[Number(args[2])]!;
      return JSON.stringify({ state: 'MERGED', headRefOid: pr.head, baseRefName: 'main', reviews: pr.reviews, comments: [] });
    }
    const path = args.at(-1) ?? '';
    const commits = /pulls\/(\d+)\/commits$/.exec(path);
    if (commits !== null) {
      const pr = prs[Number(commits[1])]!;
      if (pr.commitsFail === true) throw new Error('boom');
      return JSON.stringify([pr.commits]);
    }
    const key = path.replace(/^repos\/[^/]+\/[^/]+\/compare\//, '');
    if (!(key in compares)) throw new Error(`no compare ${key}`);
    return JSON.stringify(compares[key]);
  };
}

const baseMergeCompares = (mergedFiles: string[]): Record<string, unknown> => ({
  'bad1111...main': { status: 'ahead', files: [] },
  'abc1111...bad1111': files('a.ts', 'b.ts'),
  'abc1111...fed1111': files(...mergedFiles),
  'bad1111...fed1111': files('a.ts'),
  'bad1111...abc1111': files('a.ts'),
});

describe('verifiedMergeReport', () => {
  it('verifies a merge on the reviewed head, an update-branch merge, and not a hand commit', async () => {
    const gh = fakeGh(
      {
        1: { head: 'abc1111', reviews: [review('abc1111')] },
        2: { head: 'def2222', reviews: [review('abc2222')], commits: [commit('abc2222', 'eee0000'), commit('def2222', 'abc2222')] },
        3: { head: 'fed1111', reviews: [review('abc1111')], commits: [commit('abc1111', 'eee0000'), commit('fed1111', 'abc1111', 'bad1111')] },
      },
      baseMergeCompares(['a.ts']),
    );
    const r = await verifiedMergeReport('o/r', [url(1), url(2), url(3)], gh);
    expect(r.rows.map((x) => x.verified)).toEqual([true, false, true]);
    expect(r.rows[1]).toMatchObject({ reviewedSha: 'abc2222', mergedHeadSha: 'def2222' });
    expect(formatVerifiedMerges(r)).toContain('2/3 (66.7%)');
  });

  it('rejects a base merge that edits code the base does not differ in, or whose second parent is off the base', async () => {
    const pr: Pr = { head: 'fed1111', reviews: [review('abc1111')], commits: [commit('abc1111', 'eee0000'), commit('fed1111', 'abc1111', 'bad1111')] };
    const edited = await verifiedMergeReport('o/r', [url(3)], fakeGh({ 3: pr }, baseMergeCompares(['a.ts', 'evil.ts'])));
    expect(edited.rows[0]?.verified).toBe(false);
    const offBase = await verifiedMergeReport('o/r', [url(3)], fakeGh({ 3: pr }, { ...baseMergeCompares(['a.ts']), 'bad1111...main': { status: 'diverged' } }));
    expect(offBase.rows[0]?.verified).toBe(false);
  });

  it('rejects a commit list that does not end at the merged head', async () => {
    const pr: Pr = { head: 'def3333', reviews: [review('abc1111')], commits: [commit('abc1111', 'eee0000')] };
    expect((await verifiedMergeReport('o/r', [url(3)], fakeGh({ 3: pr }))).rows[0]?.verified).toBe(false);
  });

  it('keeps a merged PR in the denominator when its history cannot be read', async () => {
    const gh = fakeGh({ 1: { head: 'abc1111', reviews: [review('abc1111')] }, 2: { head: 'def4444', reviews: [review('abc2222')], commitsFail: true } });
    const r = await verifiedMergeReport('o/r', [url(1), url(2)], gh);
    expect(r).toMatchObject({ merged: 2, verified: 1 });
    expect(r.rows[1]).toMatchObject({ reviewedSha: 'abc2222', mergedHeadSha: 'def4444', verified: false });
  });

  it('reads the last published verdict, not a blocking one before a clean one or a missing review', async () => {
    const gh = fakeGh({
      1: { head: 'abc2222', reviews: [review('abc1111', 'Verdict: BLOCKING', '2026-01-01T00:00:00Z'), review('abc2222', 'Verdict: NO BLOCKING FINDINGS', '2026-01-02T00:00:00Z')] },
      2: { head: 'abc2222', reviews: [review('abc2222', 'Verdict: NO BLOCKING FINDINGS', '2026-01-01T00:00:00Z'), review('abc2222', 'Verdict: BLOCKING', '2026-01-02T00:00:00Z')] },
      3: { head: 'abc3333', reviews: [] },
    });
    const r = await verifiedMergeReport('o/r', [url(1), url(2), url(3)], gh);
    expect(r.rows.map((x) => x.verified)).toEqual([true, false, false]);
  });

  it('ignores PRs of other repositories', async () => {
    const r = await verifiedMergeReport('o/r', [url(1), url(2, 'x/y')], fakeGh({ 1: { head: 'abc1111', reviews: [review('abc1111')] } }));
    expect(r.merged).toBe(1);
  });
});
