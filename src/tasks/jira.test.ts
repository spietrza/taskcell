import { describe, expect, it, vi } from 'vitest';
import { adfToMarkdown, commentJiraIssue, JiraTaskFetcher, transitionJiraIssue, type JiraRequest } from './jira.js';
import { jiraSetupChecks } from './jira-doctor.js';
import { trustedComments } from './comment-trust.js';
import { INJECTED_SECRET_ENV_VARS } from '../core/secret-scan.js';

const site = 'https://acme.atlassian.net';
const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });

describe('adfToMarkdown', () => {
  it('converts headings, marks, lists, code and links', () => {
    const md = adfToMarkdown({
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Goal' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'bold', marks: [{ type: 'strong' }] }, { type: 'text', text: ' ' }, { type: 'text', text: 'site', marks: [{ type: 'link', attrs: { href: 'https://x.y' } }] }] },
        { type: 'bulletList', content: [{ type: 'listItem', content: [p('a')] }, { type: 'listItem', content: [p('b')] }] },
        { type: 'orderedList', content: [{ type: 'listItem', content: [p('one')] }] },
        { type: 'codeBlock', attrs: { language: 'ts' }, content: [{ type: 'text', text: 'x()' }] },
      ],
    });
    expect(md).toBe('## Goal\n\n**bold** [site](https://x.y)\n\n- a\n- b\n\n1. one\n\n```ts\nx()\n```');
  });
  it('handles null and plain strings', () => {
    expect(adfToMarkdown(null)).toBe('');
    expect(adfToMarkdown('plain')).toBe('plain');
  });
});

function fake(routes: Record<string, (body?: unknown) => unknown>): JiraRequest & ReturnType<typeof vi.fn> {
  return vi.fn(async (method: string, path: string, body?: unknown) => {
    const hit = routes[`${method} ${path.split('?')[0]}`];
    if (hit === undefined) throw new Error(`unexpected ${method} ${path}`);
    return hit(body);
  }) as never;
}

describe('JiraTaskFetcher', () => {
  const issue = {
    key: 'ENG-7',
    fields: {
      summary: 'Do it',
      description: { type: 'doc', content: [p('desc')] },
      labels: ['ready for agent'],
      status: { name: 'To Do' },
      reporter: { accountId: 'rep1' },
      subtasks: [{ key: 'ENG-8', fields: { summary: 'child' } }],
      issuelinks: [
        { type: { inward: 'is blocked by' }, inwardIssue: { key: 'ENG-3' } },
        { type: { inward: 'is cloned by' }, inwardIssue: { key: 'ENG-4' } },
        { type: { inward: 'is blocked by' } },
      ],
    },
  };

  it('maps an issue, paginates comments, stamps own comments', async () => {
    const pages = [
      { total: 3, comments: [{ author: { accountId: 'rep1' }, body: { type: 'doc', content: [p('hi')] } }, { author: { accountId: 'bot' }, body: 'x' }] },
      { total: 3, comments: [{ author: { accountId: 'evil' }, body: 'y' }] },
    ];
    const request = fake({
      'GET /rest/api/3/issue/ENG-7': () => issue,
      'GET /rest/api/3/issue/ENG-7/comment': () => pages.shift(),
      'GET /rest/api/3/myself': () => ({ accountId: 'bot' }),
    });
    const task = await new JiraTaskFetcher({ siteUrl: site }, request).fetch('ENG-7');
    expect(task).toMatchObject({
      id: 'ENG-7', title: 'Do it', description: 'desc', state: 'To Do', author: 'rep1', url: `${site}/browse/ENG-7`,
      children: [{ id: 'ENG-8', title: 'child' }],
      dependsOn: [{ repo: 'ENG', number: 3 }],
    });
    expect(task.comments.map((c) => c.author)).toEqual(['rep1', 'bot', 'evil']);
    expect(task.comments[1]?.authorAssociation).toBe('MEMBER');
  });

  it('list paginates with nextPageToken and builds JQL', async () => {
    const bodies: unknown[] = [];
    const request = fake({
      'POST /rest/api/3/search/jql': (b) => {
        bodies.push(b);
        return bodies.length === 1 ? { issues: [issue], nextPageToken: 't2' } : { issues: [{ ...issue, key: 'ENG-9' }] };
      },
    });
    const tasks = await new JiraTaskFetcher({ siteUrl: site }, request, 'ENG').list({ labels: ['ready for agent'], state: 'To Do' });
    expect(tasks.map((t) => t.id)).toEqual(['ENG-7', 'ENG-9']);
    expect((bodies[0] as { jql: string }).jql).toBe('project = "ENG" AND labels = "ready for agent" AND status = "To Do" ORDER BY created ASC');
    expect((bodies[1] as { nextPageToken: string }).nextPageToken).toBe('t2');
  });
});

describe('comment trust', () => {
  const issueOf = (reporter: string): unknown => ({ key: 'ENG-7', fields: { summary: 't', reporter: { accountId: reporter } } });
  const fetchTask = async (feedback?: string[]): Promise<ReturnType<typeof trustedComments>> => {
    const request = fake({
      'GET /rest/api/3/issue/ENG-7': () => issueOf('rep1'),
      'GET /rest/api/3/issue/ENG-7/comment': () => ({
        total: 4,
        comments: [
          { author: { accountId: 'rep1' }, body: 'reporter' },
          { author: { accountId: 'allowed' }, body: 'allowed' },
          { author: { accountId: 'bot' }, body: 'self' },
          { author: { accountId: 'evil' }, body: 'evil' },
        ],
      }),
      'GET /rest/api/3/myself': () => ({ accountId: 'bot' }),
    });
    const task = await new JiraTaskFetcher({ siteUrl: site }, request).fetch('ENG-7');
    return trustedComments(task, feedback !== undefined ? { allowedAuthors: feedback } : {});
  };
  it('ignores outsiders even with no --feedback-authors', async () => {
    expect((await fetchTask()).map((c) => c.body)).toEqual(['reporter', 'self']);
  });
  it('adds --feedback-authors (by account id)', async () => {
    expect((await fetchTask(['allowed'])).map((c) => c.body)).toEqual(['reporter', 'allowed', 'self']);
  });
});

describe('transitions', () => {
  const transitions = { transitions: [{ id: '11', name: 'Start', to: { name: 'In Progress' } }] };
  it('transitions by name or target status', async () => {
    const post = vi.fn();
    const request = fake({ 'GET /rest/api/3/issue/ENG-7/transitions': () => transitions, 'POST /rest/api/3/issue/ENG-7/transitions': post });
    await transitionJiraIssue(request, 'ENG-7', 'in progress');
    expect(post).toHaveBeenCalledWith({ transition: { id: '11' } });
  });
  it('explains a disallowed transition', async () => {
    const request = fake({ 'GET /rest/api/3/issue/ENG-7/transitions': () => transitions });
    await expect(transitionJiraIssue(request, 'ENG-7', 'Done')).rejects.toThrow(/does not allow moving ENG-7 to "Done".*Start → In Progress/);
  });
});

describe('comment and secrets', () => {
  it('posts ADF and knows the token env var', async () => {
    const post = vi.fn();
    await commentJiraIssue(fake({ 'POST /rest/api/3/issue/ENG-7/comment': post }), 'ENG-7', 'link');
    expect(post.mock.calls[0]?.[0]).toMatchObject({ body: { type: 'doc' } });
    expect(INJECTED_SECRET_ENV_VARS).toContain('JIRA_API_TOKEN');
  });
});

describe('jiraSetupChecks', () => {
  const cfg = { siteUrl: site, email: 'a@b.c', apiToken: 't' };
  const workflow = [{ statuses: [{ name: 'Ready' }, { name: 'In Progress' }] }];
  it('passes every check', async () => {
    const request = fake({
      'GET /rest/api/3/myself': () => ({ displayName: 'Bot' }),
      'GET /rest/api/3/project/ENG': () => ({}),
      'GET /rest/api/3/project/ENG/statuses': () => workflow,
      'POST /rest/api/3/search/jql': () => ({ issues: [] }),
    });
    const checks = await jiraSetupChecks(cfg, request, { project: 'ENG', label: 'ready-for-agent', status: 'Ready', transitions: ['In Progress'] });
    expect(checks.map((c) => [c.name, c.ok])).toEqual([
      ['jira site url', true], ['jira credentials', true], ['jira project access', true],
      ['jira trigger status', true], ['jira trigger label', true], ['jira transitions', true],
    ]);
  });
  it('reports failures', async () => {
    expect((await jiraSetupChecks({ ...cfg, siteUrl: 'http://x' }, fake({}))).at(0)?.ok).toBe(false);
    expect((await jiraSetupChecks({ ...cfg, apiToken: '' }, fake({}))).at(-1)?.ok).toBe(false);
    const bad = fake({ 'GET /rest/api/3/myself': () => { throw new Error('HTTP 401'); } });
    expect((await jiraSetupChecks(cfg, bad)).at(-1)).toMatchObject({ name: 'jira credentials', ok: false });
    const noStatus = fake({
      'GET /rest/api/3/myself': () => ({}), 'GET /rest/api/3/project/ENG': () => ({}),
      'GET /rest/api/3/project/ENG/statuses': () => workflow,
    });
    const checks = await jiraSetupChecks(cfg, noStatus, { project: 'ENG', status: 'Nope', transitions: ['Done'] });
    expect(checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(['jira trigger status', 'jira transitions']);
  });
});
