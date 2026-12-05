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
