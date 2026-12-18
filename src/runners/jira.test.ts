import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { jiraTracker, jiraWatchPrimitives, jiraSpecPrimitives } from './jira.js';
import type { JiraRequest } from '../tasks/jira.js';
import type { RunSpecGeneratorDeps } from './spec.js';

const siteUrl = 'https://acme.atlassian.net';
const issue = (key: string, extra: object = {}): unknown => ({ key, fields: { summary: key, labels: ['ready-for-agent'], ...extra } });

interface Call { method: string; path: string; body?: unknown }
function recorder(handlers: Record<string, (body?: unknown) => unknown> = {}): { request: JiraRequest; calls: Call[] } {
  const calls: Call[] = [];
  const request: JiraRequest = async (method, path, body) => {
    calls.push({ method, path, body });
    const h = handlers[`${method} ${path.split('?')[0]}`];
    return h === undefined ? null : h(body);
  };
  return { request, calls };
}
const offered = { transitions: [{ id: '11', name: 'Start', to: { name: 'In Progress' } }, { id: '21', name: 'Review', to: { name: 'In Review' } }] };

describe('jiraTracker', () => {
  it('posts the PR/MR link back on the issue and never exposes the token as a sandbox secret', async () => {
    const { request, calls } = recorder();
    const tracker = jiraTracker({ repoPath: '/r', siteUrl, request });
    await tracker.linkPr('ENG-7', { id: 'ENG-7' } as never, 'https://github.com/o/r/pull/1');
    const post = calls.find((c) => c.path.endsWith('/issue/ENG-7/comment'));
    expect(JSON.stringify(post?.body)).toContain('https://github.com/o/r/pull/1');
    expect(tracker.secrets).toBeUndefined();
  });
});

describe('jiraWatchPrimitives', () => {
  const base = { deps: { repoPath: '/r', siteUrl }, claimedState: 'In Progress', reviewState: 'In Review' } as const;

  it('lists by label, skipping issues with unmet dependencies', async () => {
    const blocked = issue('ENG-2', { issuelinks: [{ type: { inward: 'is blocked by' }, inwardIssue: { key: 'ENG-1' } }] });
    const { request, calls } = recorder({
      'POST /rest/api/3/search/jql': () => ({ issues: [issue('ENG-3'), blocked] }),
      'GET /rest/api/3/issue/ENG-1': () => ({ fields: { status: { statusCategory: { key: 'indeterminate' } } } }),
    });
    const p = jiraWatchPrimitives({ ...base, deps: { ...base.deps, request }, label: 'ready for agent' });
    expect(await p.listReady()).toEqual([{ id: 'ENG-3' }]);
    expect((calls[0]?.body as { jql: string }).jql).toContain('labels = "ready-for-agent"');
  });

  it('claims and reviews through workflow transitions', async () => {
    const { request, calls } = recorder({ 'GET /rest/api/3/issue/ENG-3/transitions': () => offered });
    const p = jiraWatchPrimitives({ ...base, deps: { ...base.deps, request }, label: 'ready for agent' });
    await p.claim('ENG-3');
    await p.review('ENG-3');
    const posted = calls.filter((c) => c.method === 'POST').map((c) => c.body);
    expect(posted).toEqual([{ transition: { id: '11' } }, { transition: { id: '21' } }]);
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ update: { labels: [{ remove: 'ready-for-agent' }] } });
  });

  it('a claim the workflow disallows fails with the offered transitions and keeps the trigger label', async () => {
    const { request, calls } = recorder({ 'GET /rest/api/3/issue/ENG-3/transitions': () => ({ transitions: [offered.transitions[1]] }) });
    const p = jiraWatchPrimitives({ ...base, deps: { ...base.deps, request }, label: 'ready for agent' });
    await expect(p.claim('ENG-3')).rejects.toThrow(/does not allow moving ENG-3 to "In Progress".*In Review/);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('lists by status when no label is configured', async () => {
    const { request, calls } = recorder({ 'POST /rest/api/3/search/jql': () => ({ issues: [] }) });
    await jiraWatchPrimitives({ ...base, deps: { ...base.deps, request }, triggerStatus: 'Ready' }).listReady();
    expect((calls[0]?.body as { jql: string }).jql).toBe('status = "Ready" ORDER BY created ASC');
  });

  it('a status-only watch records the trigger status on the assigned line (direct and triage paths)', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'vg-jira-assign-'));
    try {
      const { request } = recorder({
        'GET /rest/api/3/issue/ENG-3': () => issue('ENG-3', { labels: [] }),
        'GET /rest/api/3/issue/ENG-3/comment': () => ({ comments: [], total: 0 }),
        'GET /rest/api/3/issue/ENG-3/transitions': () => ({ transitions: [{ id: '31', name: 'Ask', to: { name: 'Needs Info' } }] }),
      });
      const deps = { ...base.deps, repoPath: repo, request, flow: 'no-such-flow' };
      await expect(jiraWatchPrimitives({ ...base, deps, triggerStatus: 'Ready' }).runOne('ENG-3')).rejects.toThrow();
      await expect(jiraWatchPrimitives({ ...base, deps, triggerStatus: 'Ready', needsInfoState: 'Needs Info' }).runOne('ENG-3')).resolves.toEqual({ parked: true });
      const lines = (await readFile(join(repo, '.taskcell', 'runs', 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines.filter((l) => l.evt === 'assigned')).toEqual([
        expect.objectContaining({ taskId: 'ENG-3', issue: 'ENG-3', trigger: 'Ready' }),
        expect.objectContaining({ taskId: 'ENG-3', issue: 'ENG-3', trigger: 'Ready' }),
      ]);
      expect(lines.at(-1)).toMatchObject({ evt: 'assignment_stopped', reason: 'triage needs info' });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

describe('jira completion (Done transition)', () => {
  const base = { deps: { repoPath: '/r', siteUrl }, claimedState: 'In Progress', reviewState: 'In Review' } as const;
  const linkBack = (url: string, author = 'bot'): unknown => ({ author: { accountId: author }, body: `Taskcell opened a review for this issue: ${url}` });

  it('moves an In Review issue to Done once its Taskcell-linked PR merged, leaving unmerged and unlinked ones', async () => {
    const comments: Record<string, unknown[]> = {
      'ENG-5': [linkBack('https://github.com/o/r/pull/5')],
      'ENG-6': [linkBack('https://github.com/o/r/pull/6')],
      'ENG-7': [linkBack('https://github.com/o/r/pull/7', 'someone-else')],
    };
    const { request, calls } = recorder({
      'POST /rest/api/3/search/jql': (body) =>
        (body as { jql: string }).jql.includes('status = "In Review"') ? { issues: [issue('ENG-5'), issue('ENG-6'), issue('ENG-7')] } : { issues: [] },
      'GET /rest/api/3/myself': () => ({ accountId: 'bot' }),
      ...Object.fromEntries(Object.keys(comments).flatMap((k) => [
        [`GET /rest/api/3/issue/${k}`, () => issue(k)],
        [`GET /rest/api/3/issue/${k}/comment`, () => ({ comments: comments[k], total: comments[k]?.length })],
        [`GET /rest/api/3/issue/${k}/transitions`, () => ({ transitions: [{ id: '41', name: 'Close', to: { name: 'Done' } }] })],
      ])),
    });
    const reviewMerged = vi.fn(async (url: string) => url.endsWith('/pull/5') || url.endsWith('/pull/7'));
    const p = jiraWatchPrimitives({ ...base, deps: { ...base.deps, request }, label: 'ready for agent', reviewMerged });
    expect(await p.listReady()).toEqual([]);
    const moved = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/transitions')).map((c) => c.path);
    expect(moved).toEqual(['/rest/api/3/issue/ENG-5/transitions']);
    expect(reviewMerged).not.toHaveBeenCalledWith('https://github.com/o/r/pull/7');
  });

  it('reaches merged issues past the first page of In Review results', async () => {
    const stale = Array.from({ length: 50 }, (_, i) => issue(`ENG-${100 + i}`));
    const { request, calls } = recorder({
      'POST /rest/api/3/search/jql': (body) => {
        const b = body as { jql: string; nextPageToken?: string };
        if (!b.jql.includes('status = "In Review"')) return { issues: [] };
        return b.nextPageToken === undefined ? { issues: stale, nextPageToken: 'p2' } : { issues: [issue('ENG-200')] };
      },
      'GET /rest/api/3/myself': () => ({ accountId: 'bot' }),
      ...Object.fromEntries([...stale.map((_, i) => `ENG-${100 + i}`), 'ENG-200'].flatMap((k) => [
        [`GET /rest/api/3/issue/${k}`, () => issue(k)],
        [`GET /rest/api/3/issue/${k}/comment`, () => ({ comments: [linkBack(`https://github.com/o/r/pull/${k.slice(4)}`)], total: 1 })],
        [`GET /rest/api/3/issue/${k}/transitions`, () => ({ transitions: [{ id: '41', name: 'Close', to: { name: 'Done' } }] })],
      ])),
    });
    const p = jiraWatchPrimitives({ ...base, deps: { ...base.deps, request }, label: 'ready for agent', reviewMerged: async (url) => url.endsWith('/pull/200') });
    await p.listReady();
    const moved = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/transitions')).map((c) => c.path);
    expect(moved).toEqual(['/rest/api/3/issue/ENG-200/transitions']);
  });

  it('a failing sweep never breaks the poll', async () => {
    const { request } = recorder({
      'POST /rest/api/3/search/jql': (body) => {
        if ((body as { jql: string }).jql.includes('In Review')) throw new Error('boom');
        return { issues: [issue('ENG-3')] };
      },
    });
    const p = jiraWatchPrimitives({ ...base, deps: { ...base.deps, request }, label: 'ready for agent', reviewMerged: async () => true });
    expect(await p.listReady()).toEqual([{ id: 'ENG-3' }]);
  });
});

describe('jiraSpecPrimitives', () => {
  it('swaps labels and moves vague tickets to needs-info by transition', async () => {
    const { request, calls } = recorder({ 'GET /rest/api/3/issue/ENG-3/transitions': () => ({ transitions: [{ id: '31', name: 'Needs Info' }] }) });
    const p = jiraSpecPrimitives({
      deps: { repoPath: '/r', fetcher: { fetch: vi.fn(), list: vi.fn() } } as unknown as RunSpecGeneratorDeps,
      siteUrl, request, specLabel: 'ready for spec', claimedLabel: 'taskcell-speccing', agentLabel: 'ready for agent', needsInfoState: 'Needs Info',
    });
    await p.claim('ENG-3');
    expect(calls[0]?.body).toEqual({ update: { labels: [{ add: 'taskcell-speccing' }, { remove: 'ready-for-spec' }] } });
  });
});
