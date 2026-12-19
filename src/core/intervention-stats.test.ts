import { describe, expect, it } from 'vitest';
import { classifyPr, formatInterventions, interventionReportForPrUrls, rollupInterventions } from './intervention-stats.js';
import type { InterventionInput } from './intervention-stats.js';

const bot = { login: 'taskcell[bot]', type: 'Bot' };
const maintainer = { login: 'alice', type: 'User' };
const botCommit = { sha: 'a1', pusherLogin: 'taskcell[bot]', authorLogin: 'taskcell[bot]', committerLogin: 'taskcell[bot]' };
const base: InterventionInput = {
  commits: [botCommit],
  prTimeline: [
    { event: 'labeled', actor: bot, label: { name: 'ready for taskcell review' }, created_at: '2026-01-02T00:00:00Z' },
    { event: 'merged', actor: maintainer, created_at: '2026-01-03T00:00:00Z' },
  ],
  issueTimeline: [{ event: 'labeled', actor: bot, label: { name: 'ready for agent' }, created_at: '2026-01-01T00:00:00Z' }],
  issueEdits: [],
  startedAt: '2026-01-01T06:00:00Z',
};

describe('classifyPr', () => {
  it('counts no intervention, and records the maintainer merge as governance', () => {
    expect(classifyPr(base)).toEqual({ humanCommits: 0, labels: 0, issueEdits: 0, merge: { by: 'alice', byHuman: true }, total: 0 });
  });

  it('counts a bot-authored commit pushed by a human, and ignores a human-authored commit pushed by the factory', () => {
    const viaHuman = classifyPr({ ...base, commits: [{ ...botCommit, pusherLogin: 'alice' }] });
    expect(viaHuman.humanCommits).toBe(1);
    const viaBot = classifyPr({ ...base, commits: [{ ...botCommit, authorLogin: 'alice', committerLogin: 'alice' }] });
    expect(viaBot.humanCommits).toBe(0);
  });

  it('falls back to commit accounts when no push is recorded', () => {
    expect(classifyPr({ ...base, commits: [{ sha: 'b', authorLogin: 'alice', committerLogin: 'alice' }] }).humanCommits).toBe(1);
  });

  it('counts a manual re-review label', () => {
    const r = classifyPr({ ...base, prTimeline: [...base.prTimeline, { event: 'labeled', actor: maintainer, label: { name: 'ready for vanguard review' } }] });
    expect(r).toMatchObject({ labels: 1, total: 1 });
  });

  it('counts a human restart after a bot-added assignment, and edits only after work started', () => {
    const r = classifyPr({
      ...base,
      issueTimeline: [...base.issueTimeline, { event: 'labeled', actor: maintainer, label: { name: 'ready for agent' }, created_at: '2026-01-02T00:00:00Z' }],
      issueEdits: [{ login: 'alice', at: '2026-01-01T12:00:00Z' }, { login: 'alice', at: '2026-01-01T03:00:00Z' }],
    });
    expect(r).toMatchObject({ labels: 1, issueEdits: 1, total: 2 });
  });

  it('does not count the first human-added assignment as a restart', () => {
    const r = classifyPr({ ...base, issueTimeline: [{ event: 'labeled', actor: maintainer, label: { name: 'ready for agent' }, created_at: '2026-01-01T00:00:00Z' }] });
    expect(r.labels).toBe(0);
  });
});

describe('rollupInterventions', () => {
  it('reports autonomous rate, per-PR records and definitions', () => {
    const r = rollupInterventions([{ pr: 1, ...classifyPr(base) }, { pr: 2, ...classifyPr({ ...base, commits: [{ ...botCommit, pusherLogin: 'alice' }] }) }]);
    expect(r).toMatchObject({ mergedPrs: 2, autonomous: 1, autonomousRate: 0.5, interventionsPerMergedPr: 0.5, mergesByHuman: 2 });
    expect(r.prs.map((p) => p.pr)).toEqual([1, 2]);
    expect(formatInterventions(r)).toContain('governance');
  });
});

describe('interventionReportForPrUrls', () => {
  it('uses the push event actor and a Part-of linked issue', async () => {
    const gh = async (args: string[]): Promise<string> => {
      const p = args.join(' ');
      if (args[0] === 'pr') return JSON.stringify({ mergedAt: '2026-01-03T00:00:00Z', createdAt: '2026-01-01T06:00:00Z', body: 'Part of #7', headRefName: 'x' });
      if (p.includes('/pulls/5/commits')) return JSON.stringify([[{ sha: 'c1', author: { login: 'taskcell[bot]' }, committer: { login: 'taskcell[bot]' } }]]);
      if (p.endsWith('/events')) return JSON.stringify([[{ type: 'PushEvent', actor: { login: 'alice' }, payload: { ref: 'refs/heads/x', head: 'c1', commits: [{ sha: 'c1' }] } }]]);
      if (p.includes('/issues/')) return JSON.stringify([[{ event: 'labeled', actor: bot, label: { name: 'ready for agent' }, created_at: '2026-01-01T00:00:00Z' }]]);
      return JSON.stringify({ data: { repository: { issue: { userContentEdits: { nodes: [{ createdAt: '2026-01-01T12:00:00Z', editor: { login: 'alice' } }] } } } } });
    };
    const r = await interventionReportForPrUrls('o/r', ['https://github.com/o/r/pull/5'], new Set(), gh);
    expect(r.prs[0]).toMatchObject({ pr: 5, humanCommits: 1, issueEdits: 1, total: 2 });
  });
});
