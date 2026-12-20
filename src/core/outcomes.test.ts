import { describe, it, expect } from 'vitest';
import { outcomeReport, formatOutcomes, OUTCOME_BATCH } from './outcomes.js';
import type { MetricRecord } from './stats.js';
import type { GhRunner } from '../tasks/github.js';

const pr = (n: number): string => `https://github.com/o/r/pull/${n}`;
const rec = (taskId: string, ts: string, prUrl?: string): MetricRecord => ({ taskId, ts, ...(prUrl !== undefined ? { prUrl } : {}) }) as MetricRecord;

/** Fake GitHub: answers each aliased GraphQL query from a PR-number -> state table. */
function fakeGh(states: Record<number, string>, calls: string[][] = []): GhRunner {
  return async (args) => {
    calls.push(args);
    const query = args[3] ?? '';
    const data: Record<string, unknown> = {};
    for (const m of query.matchAll(/(r\d+): repository\([^)]*\) \{ pullRequest\(number: (\d+)\)/g)) {
      const state = states[Number(m[2])];
      data[m[1] as string] = { pullRequest: state === undefined ? null : { state } };
    }
    return JSON.stringify({ data });
  };
}

describe('outcomeReport', () => {
  it('uses each task\'s last PR and counts merged, closed, open, no PR and unknown', async () => {
    const records = [
      rec('a', '2026-01-02T00:00:00Z', pr(2)),
      rec('a', '2026-01-01T00:00:00Z', pr(1)),
      { ...rec('revise-o-r-2', '2026-01-03T00:00:00Z', pr(2)), runKind: 'revise' as const },
      rec('pr-review-o-r-3', '2026-01-03T00:00:00Z', pr(3)),
      rec('b', '2026-01-01T00:00:00Z', pr(3)),
      rec('c', '2026-01-01T00:00:00Z', pr(4)),
      rec('d', '2026-01-01T00:00:00Z'),
      rec('e', '2026-01-01T00:00:00Z', pr(99)),
    ];
    const r = await outcomeReport(records, 'all recorded runs', fakeGh({ 1: 'CLOSED', 2: 'MERGED', 3: 'CLOSED', 4: 'OPEN' }));
    expect(r.tasks).toBe(5);
    expect(r.counts).toEqual({ merged: 1, closed: 1, open: 1, 'no-pr': 1, unknown: 1 });
    expect(r.rows.find((x) => x.taskId === 'a')).toEqual({ taskId: 'a', prUrl: pr(2), outcome: 'merged' });
    const text = formatOutcomes(r);
    expect(text).toContain('window: all recorded runs');
    expect(text).toContain('denominator: 5');
    for (const row of r.rows) expect(text).toContain(row.taskId);
  });

  it('reads 500 tasks in batches, not one call per PR', async () => {
    const records = Array.from({ length: 500 }, (_, i) => rec(`t${i}`, '2026-01-01T00:00:00Z', pr(i + 1)));
    const calls: string[][] = [];
    const states = Object.fromEntries(records.map((_, i) => [i + 1, 'MERGED']));
    const r = await outcomeReport(records, 'w', fakeGh(states, calls));
    expect(r.counts.merged).toBe(500);
    expect(OUTCOME_BATCH).toBe(50);
    expect(calls).toHaveLength(10);
  });

  it('selects tasks by the window but takes their last PR from the full history', async () => {
    const day = 86_400_000;
    const ago = (d: number): string => new Date(Date.now() - d * day).toISOString();
    const records = [rec('a', ago(10), pr(1)), rec('a', ago(1)), rec('old', ago(10), pr(2))];
    const r = await outcomeReport(records, 'last 7d', fakeGh({ 1: 'MERGED', 2: 'MERGED' }), 7 * day);
    expect(r.tasks).toBe(1);
    expect(r.rows).toEqual([{ taskId: 'a', prUrl: pr(1), outcome: 'merged' }]);
  });

  it('leaves PR numbers outside the GraphQL Int range unknown without failing their batch', async () => {
    const calls: string[][] = [];
    const records = [rec('a', '2026-01-01T00:00:00Z', pr(1)), rec('b', '2026-01-01T00:00:00Z', 'https://github.com/o/r/pull/99999999999')];
    const r = await outcomeReport(records, 'w', fakeGh({ 1: 'OPEN' }, calls));
    expect(r.counts).toMatchObject({ open: 1, unknown: 1 });
    expect(calls[0]?.[3]).not.toContain('99999999999');
  });

  it('escapes control characters and line breaks in task ids and PR urls', async () => {
    const r = await outcomeReport([rec('a\n  forged  merged\u001b[2K', '2026-01-01T00:00:00Z', 'x\ny')], 'w', fakeGh({}));
    const text = formatOutcomes(r);
    expect(text).not.toContain('\u001b');
    expect(text).toContain('a?  forged  merged?[2K');
    expect(text).toContain('x?y');
  });

  it('reports zero tasks with the window and definitions for an empty source', async () => {
    const text = formatOutcomes(await outcomeReport([], 'last 30d', fakeGh({})));
    expect(text).toContain('window: last 30d');
    expect(text).toContain('denominator: 0');
    expect(text).toContain('no run of the task recorded a PR url');
  });

  it('marks a batch unknown when the query fails', async () => {
    const r = await outcomeReport([rec('a', '2026-01-01T00:00:00Z', pr(1))], 'w', async () => { throw new Error('boom'); });
    expect(r.counts.unknown).toBe(1);
  });
});

describe('outcomeReport failed outcomes', () => {
  const day = 86_400_000;
  const mergedAt = '2026-01-01T00:00:00Z';
  const at = (d: number): string => new Date(Date.parse(mergedAt) + d * day).toISOString();
  /** Fake GitHub that, like the real API, returns a field only when the query selects it. */
  const ghWith = (pull: Record<string, unknown>, commits: string[] = []): GhRunner => async (args) => {
    const q = args[3] ?? '';
    if (q.includes('history(')) return JSON.stringify({ data: { c0: { defaultBranchRef: { target: { history: { nodes: commits.map((message) => ({ message })) } } } } } });
    const p: Record<string, unknown> = { state: 'MERGED', mergedAt, mergeCommit: { oid: 'abc123' } };
    if (q.includes('CROSS_REFERENCED_EVENT') && pull.timelineItems !== undefined) p.timelineItems = pull.timelineItems;
    if (q.includes('REOPENED_EVENT') && pull.closingIssuesReferences !== undefined) p.closingIssuesReferences = pull.closingIssuesReferences;
    return JSON.stringify({ data: { r0: { pullRequest: p } } });
  };
  const revertPr = (d: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ timelineItems: { nodes: [{ source: { title: 'Revert "feat: x"', headRefName: 'revert-1-feat-x', body: 'Reverts o/r#1', repository: { nameWithOwner: 'o/r' }, state: 'MERGED', mergedAt: at(d), ...extra } }] } });
  const records = [rec('a', '2026-01-01T00:00:00Z', pr(1))];

  it('counts a merged PR with a later merged revert PR as failed', async () => {
    const r = await outcomeReport(records, 'w', ghWith(revertPr(3)));
    expect(r.failed).toBe(1);
    expect(r.counts.merged).toBe(1);
    expect(r.rows[0]?.failure).toBe('reverted');
    expect(formatOutcomes(r)).toContain('merged (reverted)');
  });

  it('ignores an unmerged revert PR and one merged after the window', async () => {
    expect((await outcomeReport(records, 'w', ghWith(revertPr(3, { state: 'CLOSED', mergedAt: null })))).failed).toBe(0);
    expect((await outcomeReport(records, 'w', ghWith(revertPr(20)))).failed).toBe(0);
  });

  it('counts a revert commit on the default branch in the window', async () => {
    expect((await outcomeReport(records, 'w', ghWith({}, ['Revert "x"\n\nThis reverts commit abc123.']))).rows[0]?.failure).toBe('reverted');
    expect((await outcomeReport(records, 'w', ghWith({}, ['Revert "feat: x (#1)"']))).failed).toBe(1);
    expect((await outcomeReport(records, 'w', ghWith({}, ['feat: unrelated (#2)']))).failed).toBe(0);
  });

  it('counts a merged PR whose issue was reopened as failed, even after the revert window', async () => {
    const reopen = (d: number): Record<string, unknown> => ({ closingIssuesReferences: { nodes: [{ timelineItems: { nodes: [{ createdAt: at(d) }] } }] } });
    expect((await outcomeReport(records, 'w', ghWith(reopen(2)))).rows[0]?.failure).toBe('reopened');
    expect((await outcomeReport(records, 'w', ghWith(reopen(30)))).failed).toBe(1);
  });

  it('honours a configurable revert window', async () => {
    const gh = ghWith(revertPr(20));
    expect((await outcomeReport(records, 'w', gh, undefined, undefined, 30)).failed).toBe(1);
  });

  it('ignores ordinary cross-references', async () => {
    const gh = ghWith({ timelineItems: { nodes: [{ source: { title: 'Follow-up', headRefName: 'fix-y', state: 'MERGED', mergedAt: at(1) } }] } });
    expect((await outcomeReport(records, 'w', gh)).failed).toBe(0);
  });
  it('ignores a merged revert PR of another PR that mentions this one, and cross-repository number collisions', async () => {
    const src = (extra: Record<string, unknown>): Record<string, unknown> => ({ timelineItems: { nodes: [{ source: { title: 'Revert "feat: y"', headRefName: 'revert-5-feat-y', body: 'Reverts o/r#5\n\nBroke after #1 landed.', repository: { nameWithOwner: 'o/r' }, state: 'MERGED', mergedAt: at(1), ...extra } }] } });
    expect((await outcomeReport(records, 'w', ghWith(src({})))).failed).toBe(0);
    expect((await outcomeReport(records, 'w', ghWith(src({ title: 'Revert "feat: z (#1)"', headRefName: 'revert-1-feat-z', body: 'Reverts other/r#1', repository: { nameWithOwner: 'other/r' } })))).failed).toBe(0);
    expect((await outcomeReport(records, 'w', ghWith(src({ title: 'Revert "feat: x"', headRefName: 'x', body: 'Reverts o/r#1', repository: { nameWithOwner: 'other/r' } })))).failed).toBe(1);
    expect((await outcomeReport(records, 'w', ghWith({}, ['Revert "feat: x (other/repo#1)"']))).failed).toBe(0);
    // The explicit target wins over a contextual mention, and a subject names only the PR in its trailing `(#N)`.
    expect((await outcomeReport(records, 'w', ghWith(src({ title: 'Revert "Fix the fallout from #1 (#5)"', headRefName: 'x' })))).failed).toBe(0);
    expect((await outcomeReport(records, 'w', ghWith(src({ title: 'Revert "Fix the fallout from #1 (#5)"', body: '' })))).failed).toBe(0);
    expect((await outcomeReport(records, 'w', ghWith(src({ title: 'Revert "Fix the fallout from #5 (#1)"', headRefName: 'x', body: '' })))).failed).toBe(1);
    expect((await outcomeReport(records, 'w', ghWith({}, ['Revert "Fix the fallout from #1 (#5)"']))).failed).toBe(0);
    expect((await outcomeReport(records, 'w', ghWith({}, ['Revert "feat: x (#1)" (#7)']))).failed).toBe(1);
  });
  it('matches a repository slug containing a regex metacharacter literally', async () => {
    const dotted = [rec('a', '2026-01-01T00:00:00Z', 'https://github.com/o.r/r/pull/1')];
    const src = (repo: string): Record<string, unknown> => ({ timelineItems: { nodes: [{ source: { title: 'Revert', headRefName: 'x', body: `Reverts ${repo}#1`, repository: { nameWithOwner: 'other/r' }, state: 'MERGED', mergedAt: at(1) } }] } });
    expect((await outcomeReport(dotted, 'w', ghWith(src('o.r/r')))).failed).toBe(1);
    expect((await outcomeReport(dotted, 'w', ghWith(src('oxr/r')))).failed).toBe(0);
  });
  it('lets the revert line decide over a conflicting subject, and prose mentioning another revert not hide the real target', async () => {
    expect((await outcomeReport(records, 'w', ghWith({}, ['Revert "feat: x (#1)"\n\nThis reverts commit fff999.']))).failed).toBe(0);
    const src = { title: 'Revert "Fix parser (#1)"', headRefName: 'revert-1-fix-parser', body: 'This supersedes the earlier attempt to revert #5.', repository: { nameWithOwner: 'o/r' }, state: 'MERGED', mergedAt: at(1) };
    expect((await outcomeReport(records, 'w', ghWith({ timelineItems: { nodes: [{ source: src }] } }))).failed).toBe(1);
  });

  /** Fake GitHub serving each connection in pages: the cursor `cN` reads page N; `'fail'` makes that page's request throw. */
  const pagedGh = (pages: { timeline?: unknown[][]; issues?: unknown[][]; history?: (unknown[] | 'fail')[] }, calls: string[] = []): GhRunner => async (args) => {
    const q = args[3] ?? '';
    calls.push(q);
    const n = Number(/after: "c(\d+)"/.exec(q)?.[1] ?? 0);
    const conn = (list: (unknown[] | 'fail')[] | undefined): unknown => {
      const nodes = list?.[n] ?? [];
      if (nodes === 'fail') throw new Error('boom');
      return { pageInfo: { hasNextPage: n < (list?.length ?? 0) - 1, endCursor: `c${n + 1}` }, nodes };
    };
    if (q.includes('history(')) return JSON.stringify({ data: { [q.includes('c0:') ? 'c0' : 'p']: { defaultBranchRef: { target: { history: conn(pages.history) } } } } });
    if (q.includes('p: ')) return JSON.stringify({ data: { p: { pullRequest: q.includes('CROSS_REFERENCED_EVENT') ? { timelineItems: conn(pages.timeline) } : { closingIssuesReferences: conn(pages.issues) } } } });
    return JSON.stringify({ data: { r0: { pullRequest: { state: 'MERGED', mergedAt, mergeCommit: { oid: 'abc123' }, timelineItems: conn(pages.timeline), closingIssuesReferences: conn(pages.issues) } } } });
  };
  const other = { source: { title: 'Follow-up', state: 'MERGED', mergedAt: at(1) } };

  it('pages cross-references, linked issues and default-branch history until a match', async () => {
    const revert = (revertPr(2).timelineItems as { nodes: unknown[] }).nodes;
    expect((await outcomeReport(records, 'w', pagedGh({ timeline: [[other], [other], revert] }))).rows[0]?.failure).toBe('reverted');
    const reopened = [{ timelineItems: { nodes: [{ createdAt: at(1) }] } }];
    expect((await outcomeReport(records, 'w', pagedGh({ issues: [Array(10).fill({}), reopened] }))).rows[0]?.failure).toBe('reopened');
    const calls: string[] = [];
    const r = await outcomeReport(records, 'w', pagedGh({ history: [[{ message: 'chore' }], [{ message: 'Revert "x"\n\nThis reverts commit abc123.' }], [{ message: 'unread' }]] }, calls));
    expect(r.rows[0]?.failure).toBe('reverted');
    expect(calls.filter((q) => q.includes('history(')).length).toBe(2);
  });

  it('marks a merged PR unchecked, not unfailed, when its history lookup fails', async () => {
    const r = await outcomeReport(records, 'w', pagedGh({ history: ['fail'] }));
    expect(r.counts.merged).toBe(1);
    expect(r.failed).toBe(0);
    expect(r.rows[0]).toMatchObject({ outcome: 'merged', failureUnchecked: true });
    expect(formatOutcomes(r)).toContain('1 merged PR(s) not fully checked');
    expect((await outcomeReport(records, 'w', pagedGh({ history: [[], 'fail'] }))).rows[0]?.failureUnchecked).toBe(true);
    expect((await outcomeReport(records, 'w', pagedGh({ timeline: [[], 'fail'] as unknown[][] }))).rows[0]?.failureUnchecked).toBe(true);
    expect((await outcomeReport(records, 'w', pagedGh({ history: [[]] }))).rows[0]?.failureUnchecked).toBeUndefined();
    for (const reply of [{ data: {} }, { data: { c0: { defaultBranchRef: null } } }, { data: { c0: { defaultBranchRef: { target: { history: null } } } } }]) {
      const gh: GhRunner = async (args) => (args[3] ?? '').includes('history(') ? JSON.stringify(reply) : JSON.stringify({ data: { r0: { pullRequest: { state: 'MERGED', mergedAt, mergeCommit: { oid: 'abc123' } } } } });
      expect((await outcomeReport(records, 'w', gh)).rows[0]?.failureUnchecked).toBe(true);
    }
  });
});
