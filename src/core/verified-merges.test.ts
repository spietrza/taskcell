import { describe, it, expect } from 'vitest';
import { verifiedMergeReport, formatVerifiedMerges } from './verified-merges.js';
import type { GhRunner } from '../tasks/github.js';

const url = (n: number, repo = 'o/r'): string => `https://github.com/${repo}/pull/${n}`;
const review = (sha: string, verdict = 'Verdict: NO BLOCKING FINDINGS', at = '2026-01-01T00:00:00Z', heading = '## Taskcell Review'): object => ({
  author: { login: 'github-actions' }, state: 'COMMENTED', submittedAt: at,
  body: `${heading}\n\n${verdict}\n\n<!-- taskcell-pr-review: ${sha} -->`,
});
const commit = (sha: string, ...parents: string[]): { sha: string; parents: Array<{ sha: string }> } => ({ sha, parents: parents.map((p) => ({ sha: p })) });
/** `old.ts>new.ts` is a rename. */
const files = (...names: string[]): { status: string; files: Array<{ filename: string; previous_filename?: string; patch?: string }> } => ({
  status: 'ahead',
  files: names.map((n) => {
    const [from, to] = n.split('>');
    return to === undefined ? { filename: n } : { filename: to, previous_filename: from! };
  }),
});
/** `files` with a patch for each name in `patches`. */
const withPatches = (patches: Record<string, string>, ...names: string[]): ReturnType<typeof files> => {
  const f = files(...names);
  return { ...f, files: f.files.map((x) => (x.filename in patches ? { ...x, patch: patches[x.filename]! } : x)) };
};

interface Pr { head: string; reviews: object[]; restReviews?: object[]; commits?: unknown[]; commitsFail?: boolean }

/** Fake GitHub: `pr view`, the PR's commit list and `compare` answers keyed `a...b`. */
function fakeGh(prs: Record<number, Pr>, compares: Record<string, unknown> = {}): GhRunner {
  return async (args) => {
    if (args[0] === 'pr') {
      const pr = prs[Number(args[2])]!;
      return JSON.stringify({ state: 'MERGED', headRefOid: pr.head, baseRefName: 'main', reviews: pr.reviews, comments: [] });
    }
    const path = args.at(-1) ?? '';
    const restReviews = /pulls\/(\d+)\/reviews$/.exec(path);
    if (restReviews !== null) return JSON.stringify([prs[Number(restReviews[1])]!.restReviews ?? []]);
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

// The base side changed b.ts (and c.ts), the PR side a.ts (and c.ts); a clean merge takes the base's b.ts and keeps the PR's a.ts.
// `patches` optionally gives per-file patches for each comparison.
const baseMergeCompares = (fromOwn: string[], fromBase: string[] = ['a.ts'], both: string[] = [], patches: Partial<Record<'base' | 'pr' | 'fromOwn' | 'fromBase', Record<string, string>>> = {}): Record<string, unknown> => ({
  'bad1111...main': { status: 'ahead', files: [] },
  'abc1111...bad1111': withPatches(patches.base ?? {}, 'b.ts', ...both),
  'bad1111...abc1111': withPatches(patches.pr ?? {}, 'a.ts', ...both),
  'abc1111...fed1111': withPatches(patches.fromOwn ?? {}, ...fromOwn),
  'bad1111...fed1111': withPatches(patches.fromBase ?? {}, ...fromBase),
});

describe('verifiedMergeReport', () => {
  it('verifies a merge on the reviewed head, an update-branch merge, and not a hand commit', async () => {
    const gh = fakeGh(
      {
        1: { head: 'abc1111', reviews: [review('abc1111')] },
        2: { head: 'def2222', reviews: [review('abc2222')], commits: [commit('abc2222', 'eee0000'), commit('def2222', 'abc2222')] },
        3: { head: 'fed1111', reviews: [review('abc1111')], commits: [commit('abc1111', 'eee0000'), commit('fed1111', 'abc1111', 'bad1111')] },
      },
      baseMergeCompares(['b.ts']),
    );
    const r = await verifiedMergeReport('o/r', [url(1), url(2), url(3)], gh);
    expect(r.rows.map((x) => x.verified)).toEqual([true, false, true]);
    expect(r.rows[1]).toMatchObject({ reviewedSha: 'abc2222', mergedHeadSha: 'def2222' });
    expect(formatVerifiedMerges(r)).toContain('2/3 (66.7%)');
  });

  it('counts one PR once across URL spellings', async () => {
    const r = await verifiedMergeReport('o/r', [url(1), 'https://github.com/O/R/pull/1'], fakeGh({ 1: { head: 'abc1111', reviews: [review('abc1111')] } }, {}));
    expect([r.merged, r.verified]).toEqual([1, 1]);
  });

  it('rejects a base merge that edits code the base does not differ in, or whose second parent is off the base', async () => {
    const pr: Pr = { head: 'fed1111', reviews: [review('abc1111')], commits: [commit('abc1111', 'eee0000'), commit('fed1111', 'abc1111', 'bad1111')] };
    const edited = await verifiedMergeReport('o/r', [url(3)], fakeGh({ 3: pr }, baseMergeCompares(['b.ts', 'evil.ts'])));
    expect(edited.rows[0]?.verified).toBe(false);
    // c.ts changed on both sides; the merge's c.ts differs from both parents, which filenames alone cannot tell from an extra edit.
    const both = await verifiedMergeReport('o/r', [url(3)], fakeGh({ 3: pr }, baseMergeCompares(['b.ts', 'c.ts'], ['a.ts', 'c.ts'], ['c.ts'])));
    expect(both.rows[0]?.verified).toBe(false);
    const offBase = await verifiedMergeReport('o/r', [url(3)], fakeGh({ 3: pr }, { ...baseMergeCompares(['b.ts']), 'bad1111...main': { status: 'diverged' } }));
    expect(offBase.rows[0]?.verified).toBe(false);
  });

  it('counts a file both sides edited only when the merge combines exactly the two sides\' changed lines', async () => {
    const pr: Pr = { head: 'fed1111', reviews: [review('abc1111')], commits: [commit('abc1111', 'eee0000'), commit('fed1111', 'abc1111', 'bad1111')] };
    // The merge's diffs carry the other side's lines under different context, moved by the lines this side added before them.
    const baseHunk = '@@ -1,2 +1,3 @@\n ctx\n-old1\n+new1\n+more1';
    const prHunk = '@@ -9,2 +9,2 @@\n ctx\n-old9\n+new9';
    const ownMerge = baseHunk.replace(' ctx', ' other');
    const baseMerge = '@@ -10,2 +11,2 @@\n other\n-old9\n+new9';
    const run = async (fromOwnPatch: string | undefined, prSidePatch: string | null = prHunk, fromBasePatch = baseMerge, basePatch = baseHunk): Promise<boolean | undefined> => {
      const compares = baseMergeCompares(['b.ts', 'c.ts'], ['a.ts', 'c.ts'], ['c.ts'], {
        base: { 'c.ts': basePatch },
        ...(prSidePatch === null ? {} : { pr: { 'c.ts': prSidePatch } }),
        ...(fromOwnPatch === undefined ? {} : { fromOwn: { 'c.ts': fromOwnPatch } }),
        fromBase: { 'c.ts': fromBasePatch },
      });
      return (await verifiedMergeReport('o/r', [url(3)], fakeGh({ 3: pr }, compares))).rows[0]?.verified;
    };
    expect(await run(ownMerge)).toBe(true);
    expect(await run(`${ownMerge}\n+extra`)).toBe(false);
    expect(await run(undefined)).toBe(false);
    expect(await run(ownMerge, null)).toBe(false);
    // All four patches present; the diff against the base parent has a same-length mismatch with the PR side's lines.
    expect(await run(ownMerge, prHunk, baseMerge.replace('+new9', '+bad9'))).toBe(false);
    // The PR side's lines, but not where a clean merge puts them.
    expect(await run(ownMerge, prHunk, baseMerge.replace('@@ -10,2 +11,2 @@', '@@ -20,2 +21,2 @@'))).toBe(false);
    // Both sides inserted different lines at one place and the merge kept both: each merge diff is exactly the other
    // side's addition, but the edits overlap, so the result is a hand resolution, not a clean merge.
    const insert = (l: string): string => `@@ -4,2 +4,3 @@\n a\n+${l}\n b`;
    expect(await run(insert('base'), insert('pr'), insert('pr'), insert('base'))).toBe(false);
    // Edits on adjacent lines conflict in git, so they stay unverified too.
    expect(await run('@@ -4,1 +4,1 @@\n-x4\n+y4', '@@ -5,1 +5,1 @@\n-x5\n+y5', '@@ -5,1 +5,1 @@\n-x5\n+y5', '@@ -4,1 +4,1 @@\n-x4\n+y4')).toBe(false);
    // Replacements of lines 2 and 4 with line 3 unchanged between them merge cleanly.
    const line2 = '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c';
    const line4 = '@@ -3,3 +3,3 @@\n c\n-d\n+D\n e';
    expect(await run(line2, line4, line4, line2)).toBe(true);
    // Both sides made the same edit and the merge keeps it: absent from the merge's own comparisons, so it stays verified.
    const identical = baseMergeCompares(['b.ts'], ['a.ts'], ['c.ts']);
    expect((await verifiedMergeReport('o/r', [url(3)], fakeGh({ 3: pr }, identical))).rows[0]?.verified).toBe(true);
  });

  it('verifies a base rename of a file the PR left alone, not one of the reviewed file, whether the merge keeps or drops the edit', async () => {
    const pr: Pr = { head: 'fed1111', reviews: [review('abc1111')], commits: [commit('abc1111', 'eee0000'), commit('fed1111', 'abc1111', 'bad1111')] };
    const verified = async (rename: string, fromOwn: string[], fromBase: string[]): Promise<boolean | undefined> => {
      const compares = { ...baseMergeCompares(fromOwn, fromBase), 'abc1111...bad1111': files(rename) };
      return (await verifiedMergeReport('o/r', [url(3)], fakeGh({ 3: pr }, compares))).rows[0]?.verified;
    };
    // The base renamed b0.ts, which the PR never touched; the merge takes the rename and keeps the PR's a.ts.
    expect(await verified('b0.ts>b.ts', ['b0.ts>b.ts'], ['a.ts'])).toBe(true);
    // The base renamed the PR's a.ts to n.ts and the merge took the base's n.ts wholesale, dropping the reviewed edit.
    expect(await verified('a.ts>n.ts', ['a.ts>n.ts'], [])).toBe(false);
    // The merge carried the reviewed edit into n.ts: a content merge the compare API cannot check, so it stays unverified too.
    expect(await verified('a.ts>n.ts', ['a.ts>n.ts'], ['n.ts'])).toBe(false);
  });

  it('leaves a merge unverified when a file comparison reaches the 300-file cap or omits its files', async () => {
    const pr: Pr = { head: 'fed1111', reviews: [review('abc1111')], commits: [commit('abc1111', 'eee0000'), commit('fed1111', 'abc1111', 'bad1111')] };
    const baseFiles = (n: number): string[] => Array.from({ length: n }, (_, k) => `b${k}.ts`);
    // The base changed n files and the merge takes them all: every listed path passes the one-sided checks.
    const verified = async (n: number, patch: Record<string, unknown> = {}): Promise<boolean | undefined> => {
      const compares = { ...baseMergeCompares(baseFiles(n)), 'abc1111...bad1111': files(...baseFiles(n)), ...patch };
      return (await verifiedMergeReport('o/r', [url(3)], fakeGh({ 3: pr }, compares))).rows[0]?.verified;
    };
    expect(await verified(299)).toBe(true);
    // At the cap, a merge-only edit could sit past the listed files in both merge comparisons.
    expect(await verified(300)).toBe(false);
    expect(await verified(299, { 'bad1111...fed1111': { status: 'ahead' } })).toBe(false);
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

  it('counts only independent reviews: a later main-loop verdict, a comment or another bot cannot supply the reviewed SHA', async () => {
    const later = '2026-01-02T00:00:00Z';
    const gh: GhRunner = async () => JSON.stringify({
      state: 'MERGED', headRefOid: 'def5555', baseRefName: 'main',
      reviews: [
        review('abc5555', 'Verdict: BLOCKING'),
        review('def5555', 'Verdict: NO BLOCKING FINDINGS', later, '## Taskcell Review\n\nReviewed by the main loop'),
        { ...(review('def5555', 'Verdict: NO BLOCKING FINDINGS', later) as object), author: { login: 'other[bot]' } },
      ],
      comments: [{ author: { login: 'github-actions' }, createdAt: later, body: `## Taskcell Review\n\nVerdict: NO BLOCKING FINDINGS\n\n<!-- taskcell-pr-review: def5555 -->` }],
    });
    const r = await verifiedMergeReport('o/r', [url(5)], gh);
    expect(r.rows[0]).toMatchObject({ reviewedSha: 'abc5555', clean: false, verified: false });
  });

  it('counts the hub App review (bare slug in gh pr view, Bot `<slug>[bot]` over REST) only when it is passed as a review author', async () => {
    const later = '2026-01-02T00:00:00Z';
    // GraphQL shape: the App's review under its bare slug.
    const graphql = { ...review('abc6666', 'Verdict: NO BLOCKING FINDINGS', later), author: { login: 'taskcell-app' } };
    const rest = (type: string): object => ({ user: { login: 'taskcell-app[bot]', type }, state: 'COMMENTED', submitted_at: later, body: (review('abc6666') as { body: string }).body });
    const prs = (type: string): Record<number, Pr> => ({ 6: { head: 'abc6666', reviews: [review('abc5555', 'Verdict: BLOCKING'), graphql], restReviews: [rest(type)] } });
    const withHub = await verifiedMergeReport('o/r', [url(6)], fakeGh(prs('Bot')), ['github-actions', 'taskcell-app[bot]']);
    expect(withHub.rows[0]).toMatchObject({ reviewedSha: 'abc6666', clean: true, verified: true });
    const without = await verifiedMergeReport('o/r', [url(6)], fakeGh(prs('Bot')));
    expect(without.rows[0]).toMatchObject({ reviewedSha: 'abc5555', clean: false });
    // A user account named like the App counts neither by its bare slug nor as a non-Bot REST actor.
    const spoofed = await verifiedMergeReport('o/r', [url(6)], fakeGh(prs('User')), ['github-actions', 'taskcell-app[bot]']);
    expect(spoofed.rows[0]).toMatchObject({ reviewedSha: 'abc5555', clean: false });
  });

  it('on a submittedAt tie the later-submitted review wins, hub or workflow', async () => {
    const at = '2026-01-02T00:00:00Z';
    const body = (sha: string, verdict: string): string => (review(sha, verdict) as { body: string }).body;
    const workflowGql = { ...review('abc1111', 'Verdict: BLOCKING', at), id: 'W' };
    const workflowRest = (id: number): object => ({ id, node_id: 'W', user: { login: 'github-actions[bot]', type: 'Bot' }, state: 'COMMENTED', submitted_at: at, body: body('abc1111', 'Verdict: BLOCKING') });
    const hubRest = (id: number): object => ({ id, node_id: 'H', user: { login: 'taskcell-app[bot]', type: 'Bot' }, state: 'COMMENTED', submitted_at: at, body: body('abc2222', 'Verdict: NO BLOCKING FINDINGS') });
    const run = async (workflowId: number, hubId: number): Promise<unknown> => {
      const prs: Record<number, Pr> = { 7: { head: 'abc2222', reviews: [workflowGql], restReviews: [workflowRest(workflowId), hubRest(hubId)] } };
      return (await verifiedMergeReport('o/r', [url(7)], fakeGh(prs), ['github-actions', 'taskcell-app[bot]'])).rows[0];
    };
    expect(await run(1, 2)).toMatchObject({ reviewedSha: 'abc2222', clean: true });
    expect(await run(2, 1)).toMatchObject({ reviewedSha: 'abc1111', clean: false });
  });

  it('ignores PRs of other repositories', async () => {
    const r = await verifiedMergeReport('o/r', [url(1), url(2, 'x/y')], fakeGh({ 1: { head: 'abc1111', reviews: [review('abc1111')] } }));
    expect(r.merged).toBe(1);
  });
});
