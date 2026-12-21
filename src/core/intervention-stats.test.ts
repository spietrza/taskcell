import { describe, expect, it } from 'vitest';
import { classifyPr, formatInterventions, interventionReportForPrUrls, pushersBySha, rollupInterventions } from './intervention-stats.js';
import type { InterventionInput } from './intervention-stats.js';

const bot = { login: 'taskcell[bot]', type: 'Bot' };
const maintainer = { login: 'alice', type: 'User' };
const botCommit = { sha: 'a1', pusherLogin: 'taskcell[bot]' };
const base: InterventionInput = {
  commits: [botCommit],
  prTimeline: [
    { event: 'labeled', actor: bot, label: { name: 'ready for taskcell review' }, created_at: '2026-01-02T00:00:00Z' },
    { event: 'merged', actor: maintainer, created_at: '2026-01-03T00:00:00Z' },
  ],
  issueTimeline: [{ event: 'labeled', actor: bot, label: { name: 'ready for agent' }, created_at: '2026-01-01T00:00:00Z' }],
  issueEdits: [],
};

describe('classifyPr', () => {
  it.each([['agentLabel', 'go-agent'], ['specLabel', 'go-spec']])('counts a human re-adding a custom %s as a restart', (key, name) => {
    const at = (label: string, actor: typeof bot, created_at: string) => ({ event: 'labeled', actor, label: { name: label }, created_at });
    const issueTimeline = [at(name, bot, '2026-01-01T00:00:00Z'), at(name, maintainer, '2026-01-02T00:00:00Z')];
    expect(classifyPr({ ...base, issueTimeline }).labels).toBe(0);
    expect(classifyPr({ ...base, issueTimeline }, new Set(), { [key]: name }).labels).toBe(1);
  });
  it('ignores a default label added after the merge when deciding whether a configured label applies', () => {
    const at = (label: string, actor: typeof bot, created_at: string) => ({ event: 'labeled', actor, label: { name: label }, created_at });
    const issueTimeline = [at('go-agent', bot, '2026-01-01T00:00:00Z'), at('go-agent', maintainer, '2026-01-02T00:00:00Z'), at('ready for agent', maintainer, '2026-01-04T00:00:00Z')];
    const issueEdits = [{ login: 'alice', at: '2026-01-01T12:00:00Z' }];
    expect(classifyPr({ ...base, issueTimeline, issueEdits }, new Set(), { agentLabel: 'go-agent' })).toMatchObject({ labels: 1, issueEdits: 1 });
  });
  it('still counts a restart on the default agent label when a custom one is configured (e.g. the hub label)', () => {
    const at = (actor: typeof bot, created_at: string) => ({ event: 'labeled', actor, label: { name: 'ready for agent' }, created_at });
    const issueTimeline = [at(bot, '2026-01-01T00:00:00Z'), at(maintainer, '2026-01-02T00:00:00Z')];
    expect(classifyPr({ ...base, issueTimeline }, new Set(), { agentLabel: 'hub-ready' }).labels).toBe(1);
  });
  it('keeps the default assignment when an unused configured label (e.g. the hub label) came first', () => {
    const at = (label: string, created_at: string) => ({ event: 'labeled', actor: maintainer, label: { name: label }, created_at });
    const input = { ...base, issueTimeline: [at('hub-ready', '2026-01-01T00:00:00Z'), at('ready for agent', '2026-01-02T00:00:00Z')], issueEdits: [{ login: 'alice', at: '2026-01-01T12:00:00Z' }] };
    expect(classifyPr(input)).toMatchObject({ labels: 0, issueEdits: 0 });
    expect(classifyPr(input, new Set(), { agentLabel: 'hub-ready' })).toEqual(classifyPr(input));
  });
  it('counts a human-added configured label after a default assignment (mixed history) as a restart', () => {
    const at = (label: string, actor: typeof bot, created_at: string) => ({ event: 'labeled', actor, label: { name: label }, created_at });
    const mixed = (actor: typeof bot) => ({ ...base, issueTimeline: [at('ready for agent', bot, '2026-01-01T00:00:00Z'), at('go-agent', actor, '2026-01-02T00:00:00Z')] });
    expect(classifyPr(mixed(maintainer), new Set(), { agentLabel: 'go-agent' })).toMatchObject({ labels: 1, total: 1 });
    expect(classifyPr(mixed(bot), new Set(), { agentLabel: 'go-agent' }).labels).toBe(0);
  });
  it('counts no intervention, and records the maintainer merge as governance', () => {
    expect(classifyPr(base)).toEqual({ humanCommits: 0, unknownCommits: 0, complete: true, labels: 0, issueEdits: 0, merge: { by: 'alice', byHuman: true }, total: 0 });
  });

  it('counts a commit pushed by a human, and not one pushed by the factory', () => {
    expect(classifyPr({ ...base, commits: [{ ...botCommit, pusherLogin: 'alice' }] }).humanCommits).toBe(1);
    expect(classifyPr(base).humanCommits).toBe(0);
  });

  it('marks a commit with no known pusher unknown and the record incomplete', () => {
    expect(classifyPr({ ...base, commits: [{ sha: 'b', pusherLogin: null }] })).toMatchObject({ humanCommits: 0, unknownCommits: 1, complete: false });
    expect(classifyPr({ ...base, truncated: true }).complete).toBe(false);
  });

  it('counts a manual re-review label', () => {
    const r = classifyPr({ ...base, prTimeline: [...base.prTimeline, { event: 'labeled', actor: maintainer, label: { name: 'ready for vanguard review' } }] });
    expect(r).toMatchObject({ labels: 1, total: 1 });
  });

  it('counts a human restart and edits between assignment and merge, including before the PR exists', () => {
    const r = classifyPr({
      ...base,
      issueTimeline: [...base.issueTimeline, { event: 'labeled', actor: maintainer, label: { name: 'ready for agent' }, created_at: '2026-01-02T00:00:00Z' }],
      issueEdits: [{ login: 'alice', at: '2026-01-01T00:30:00Z' }, { login: 'alice', at: '2025-12-31T03:00:00Z' }],
    });
    expect(r).toMatchObject({ labels: 1, issueEdits: 1, total: 2 });
  });

  it('ignores labels and edits after the merge', () => {
    const late = '2026-01-04T00:00:00Z';
    const r = classifyPr({
      ...base,
      prTimeline: [...base.prTimeline, { event: 'labeled', actor: maintainer, label: { name: 'ready for vanguard review' }, created_at: late }],
      issueTimeline: [...base.issueTimeline, { event: 'labeled', actor: maintainer, label: { name: 'ready for agent' }, created_at: late }],
      issueEdits: [{ login: 'alice', at: late }],
    });
    expect(r.total).toBe(0);
  });

  it('does not count the first human-added assignment as a restart', () => {
    const r = classifyPr({ ...base, issueTimeline: [{ event: 'labeled', actor: maintainer, label: { name: 'ready for agent' }, created_at: '2026-01-01T00:00:00Z' }] });
    expect(r.labels).toBe(0);
  });
});

describe('pushersBySha', () => {
  const zero = '0'.repeat(40);
  const push = (login: string, before: string, head: string): { type: string; actor: { login: string }; payload: { ref: string; before: string; head: string } } =>
    ({ type: 'PushEvent', actor: { login }, payload: { ref: 'refs/heads/x', before, head } });

  it('attributes every commit in a pushed range, newest-first feed', () => {
    const m = pushersBySha(['c1', 'c2', 'c3', 'c4'], [push('alice', 'c2', 'c4'), push('taskcell[bot]', zero, 'c2')], 'x');
    expect(Object.fromEntries(m)).toEqual({ c1: 'taskcell[bot]', c2: 'taskcell[bot]', c3: 'alice', c4: 'alice' });
  });

  it('attributes a human fast-forward from the base tip the branch was created at', () => {
    // The bot creates x at base B; alice fast-forwards it to H: the PR's commits are only [H], whose parent is B.
    const m = pushersBySha(['H'], [push('alice', 'B', 'H'), push('taskcell[bot]', zero, 'B')], 'x', 'B');
    expect(Object.fromEntries(m)).toEqual({ H: 'alice' });
  });

  it('leaves the commits of a force push unknown', () => {
    expect(pushersBySha(['n1', 'n2'], [push('alice', 'old', 'n2')], 'x').size).toBe(0);
  });

  it('does not credit a bot force push with a retained human-pushed commit', () => {
    // alice pushes A and B; the bot replaces B with C, keeping A: the final branch is [A, C].
    const m = pushersBySha(['A', 'C'], [push('taskcell[bot]', 'B', 'C'), push('alice', zero, 'B')], 'x');
    expect(m.has('A')).toBe(false);
    expect(m.has('C')).toBe(false);
  });
});

describe('rollupInterventions', () => {
  it('reports autonomous rate over all merged PRs and over classified PRs, per-PR records and definitions', () => {
    const r = rollupInterventions([
      { pr: 1, ...classifyPr(base) },
      { pr: 2, ...classifyPr({ ...base, commits: [{ ...botCommit, pusherLogin: 'alice' }] }) },
      { pr: 3, ...classifyPr({ ...base, commits: [{ sha: 'u' }] }) },
    ]);
    expect(r).toMatchObject({ mergedPrs: 3, classified: 2, autonomous: 1, autonomousRate: 1 / 3, classifiedAutonomousRate: 0.5, mergesByHuman: 3 });
    expect(r.prs.map((p) => p.pr)).toEqual([1, 2, 3]);
    expect(formatInterventions(r)).toContain('governance');
    expect(formatInterventions(r)).toContain('33% (1/3 merged; lower bound, 1 unclassified)');
  });
});

describe('interventionReportForPrUrls', () => {
  const ghFor = (events: () => string, calls: string[] = []) => async (args: string[]): Promise<string> => {
    const p = args.join(' ');
    calls.push(p);
    if (args[0] === 'pr') return JSON.stringify({ mergedAt: '2026-01-03T00:00:00Z', body: 'Part of #7', headRefName: 'x' });
    if (/\/pulls\/\d+\/commits/.test(p)) return JSON.stringify([[{ sha: 'c1' }, { sha: 'c2' }]]);
    if (p.endsWith('/events')) return events();
    if (p.includes('/timeline')) return JSON.stringify([[{ event: 'labeled', actor: bot, label: { name: 'ready for agent' }, created_at: '2026-01-01T00:00:00Z' }]]);
    if (!p.includes('after=')) return JSON.stringify({ data: { repository: { issue: { userContentEdits: { pageInfo: { hasNextPage: true, endCursor: 'k' }, nodes: [] } } } } });
    return JSON.stringify({ data: { repository: { issue: { userContentEdits: { pageInfo: { hasNextPage: false }, nodes: [{ createdAt: '2026-01-01T12:00:00Z', editor: { login: 'alice' } }] } } } } });
  };

  it('uses the push range actor, follows edit cursors and fetches the events feed once', async () => {
    const calls: string[] = [];
    const gh = ghFor(() => JSON.stringify([[{ type: 'PushEvent', actor: { login: 'alice' }, payload: { ref: 'refs/heads/x', before: '0'.repeat(40), head: 'c2' } }]]), calls);
    const r = await interventionReportForPrUrls('o/r', ['https://github.com/o/r/pull/5', 'https://github.com/o/r/pull/6'], new Set(), gh);
    expect(r.prs[0]).toMatchObject({ pr: 5, humanCommits: 2, issueEdits: 1, complete: true, total: 3 });
    expect(calls.filter((c) => c.endsWith('/events'))).toHaveLength(1);
  });

  it('keeps a merged PR whose details fail to fetch in the merged denominators, and counts unknown merge status apart', async () => {
    const ok = ghFor(() => JSON.stringify([[{ type: 'PushEvent', actor: { login: 'taskcell[bot]' }, payload: { ref: 'refs/heads/x', before: '0'.repeat(40), head: 'c2' } }]]));
    const gh = async (args: string[]): Promise<string> => {
      const p = args.join(' ');
      if (p.includes('pulls/6/commits')) throw new Error('boom');
      if (args[0] === 'pr' && args[2] === '7') throw new Error('boom');
      return ok(args);
    };
    const r = await interventionReportForPrUrls('o/r', ['https://github.com/o/r/pull/5', 'https://github.com/o/r/pull/6', 'https://github.com/o/r/pull/7'], new Set(), gh);
    expect(r.prs.map((p) => [p.pr, p.complete])).toEqual([[5, true], [6, false]]);
    expect(r).toMatchObject({ mergedPrs: 2, failedPrs: 1 });
  });

  it('leaves a PR unclassified when the events feed fails', async () => {
    const gh = ghFor(() => { throw new Error('boom'); });
    const r = await interventionReportForPrUrls('o/r', ['https://github.com/o/r/pull/5'], new Set(), gh);
    expect(r.prs[0]).toMatchObject({ humanCommits: 0, unknownCommits: 2, complete: false, issueEdits: 1 });
    expect(r).toMatchObject({ classified: 1, autonomous: 0 });
  });
});
