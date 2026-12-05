import { TaskcellError } from '../core/errors.js';
import { redactForPublish } from '../core/secret-scan.js';
import type { Task, TaskComment, TaskFetcher, TaskFilter, TaskRef } from './fetcher.js';

/** Jira Cloud connection (REST API v3, basic auth with email + API token). The token stays on the host. */
export interface JiraConfig {
  /** `https://acme.atlassian.net` */
  siteUrl: string;
  email: string;
  apiToken: string;
}

/** Injected so unit tests never hit a real site. Resolves the parsed JSON body (null for 204). */
export type JiraRequest = (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) => Promise<unknown>;

/** Reads JIRA_SITE_URL / JIRA_EMAIL / JIRA_API_TOKEN; names the missing variable. */
export function jiraConfigFromEnv(env: NodeJS.ProcessEnv = process.env): JiraConfig {
  const get = (name: string): string => {
    const value = (env[name] ?? '').trim();
    if (value === '') throw new TaskcellError(`${name} is not set; Jira needs JIRA_SITE_URL, JIRA_EMAIL and JIRA_API_TOKEN`);
    return value;
  };
  return { siteUrl: get('JIRA_SITE_URL').replace(/\/+$/, ''), email: get('JIRA_EMAIL'), apiToken: get('JIRA_API_TOKEN') };
}

/** The optional JIRA_PROJECT scope, trimmed; undefined when unset or blank. */
export function jiraProjectFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const project = (env['JIRA_PROJECT'] ?? '').trim();
  return project !== '' ? project : undefined;
}

export function defaultJiraRequest(config: JiraConfig): JiraRequest {
  const auth = `Basic ${Buffer.from(`${config.email}:${config.apiToken}`).toString('base64')}`;
  return async (method, path, body) => {
    const res = await fetch(`${config.siteUrl}${path}`, {
      method,
      headers: { Authorization: auth, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new TaskcellError(`Jira ${method} ${path} failed: HTTP ${res.status}`);
    const text = await res.text();
    return text === '' ? null : (JSON.parse(text) as unknown);
  };
}

// ---- ADF → Markdown ------------------------------------------------------

export interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
  content?: AdfNode[];
}

function applyMarks(text: string, marks: AdfNode['marks'] = []): string {
  return marks.reduce((out, mark) => {
    switch (mark.type) {
      case 'strong': return `**${out}**`;
      case 'em': return `*${out}*`;
      case 'code': return `\`${out}\``;
      case 'strike': return `~~${out}~~`;
      case 'link': return `[${out}](${String(mark.attrs?.['href'] ?? '')})`;
      default: return out;
    }
  }, text);
}

function inline(nodes: AdfNode[] = []): string {
  return nodes
    .map((n) => {
      if (n.type === 'text') return applyMarks(n.text ?? '', n.marks);
      if (n.type === 'hardBreak') return '\n';
      if (n.type === 'mention') return String(n.attrs?.['text'] ?? '@user');
      if (n.type === 'emoji') return String(n.attrs?.['text'] ?? n.attrs?.['shortName'] ?? '');
      if (n.type === 'inlineCard') return String(n.attrs?.['url'] ?? '');
      return inline(n.content);
    })
    .join('');
}

function block(node: AdfNode, indent = ''): string {
  const kids = node.content ?? [];
  switch (node.type) {
    case 'paragraph': return inline(kids);
    case 'heading': return `${'#'.repeat(Number(node.attrs?.['level'] ?? 1))} ${inline(kids)}`;
    case 'codeBlock': return `\`\`\`${String(node.attrs?.['language'] ?? '')}\n${inline(kids)}\n\`\`\``;
    case 'blockquote': return kids.map((k) => block(k)).join('\n\n').split('\n').map((l) => `> ${l}`).join('\n');
    case 'rule': return '---';
    case 'bulletList':
    case 'orderedList':
      return kids
        .map((item, i) => {
          const marker = node.type === 'bulletList' ? '-' : `${i + 1}.`;
          const [first = '', ...rest] = (item.content ?? []).map((k) => block(k, `${indent}  `));
          return `${indent}${marker} ${first}${rest.map((r) => `\n${r}`).join('')}`;
        })
        .join('\n');
    case 'table':
      return kids
        .map((row, i) => {
          const cells = (row.content ?? []).map((c) => (c.content ?? []).map((k) => block(k)).join(' ').replaceAll('\n', ' '));
          const line = `| ${cells.join(' | ')} |`;
          return i === 0 ? `${line}\n|${cells.map(() => ' --- |').join('')}` : line;
        })
        .join('\n');
    default: return kids.length > 0 ? kids.map((k) => block(k, indent)).join('\n\n') : inline([node]);
  }
}

/** Atlassian Document Format → Markdown. A plain string (v2-shaped) and null pass through. */
export function adfToMarkdown(adf: unknown): string {
  if (adf === null || adf === undefined) return '';
  if (typeof adf === 'string') return adf;
  return (adf as AdfNode).content?.map((n) => block(n)).join('\n\n').trim() ?? '';
}

/** Markdown/plain text → a minimal ADF doc: one paragraph per blank-line-separated chunk. */
export function textToAdf(text: string): AdfNode {
  return {
    type: 'doc',
    attrs: { version: 1 },
    content: text.split(/\n{2,}/).map((chunk) => ({ type: 'paragraph', content: [{ type: 'text', text: chunk }] })),
  };
}

// ---- Fetcher -------------------------------------------------------------

interface JiraUser { accountId?: string; displayName?: string }
interface JiraIssue {
  key: string;
  fields: {
    summary?: string;
    description?: unknown;
    labels?: string[];
    status?: { name?: string };
    reporter?: JiraUser | null;
    subtasks?: Array<{ key: string; fields?: { summary?: string } }>;
    issuelinks?: Array<{ type?: { inward?: string }; inwardIssue?: { key: string } }>;
  };
}
interface JiraCommentRaw { author?: JiraUser; body?: unknown }

const FIELDS = 'summary,description,labels,status,reporter,subtasks,issuelinks';
const PAGE = 100;

/** `PROJ-12` → `{repo:'PROJ', number:12}`; null for anything else. */
function keyToRef(key: string): TaskRef | null {
  const m = /^(.+)-(\d+)$/.exec(key);
  return m === null ? null : { repo: m[1] as string, number: Number(m[2]) };
}

/** Quote a JQL string literal. */
const jqlString = (s: string): string => `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

export function toJiraTask(site: string, issue: JiraIssue, comments: TaskComment[] = []): Task {
  const f = issue.fields;
  const dependsOn = (f.issuelinks ?? [])
    .filter((l) => l.type?.inward?.toLowerCase() === 'is blocked by' && l.inwardIssue !== undefined)
    .flatMap((l) => keyToRef(l.inwardIssue?.key ?? '') ?? []);
  const reporter = f.reporter?.accountId;
  return {
    id: issue.key,
    title: f.summary ?? '',
    description: adfToMarkdown(f.description),
    labels: f.labels ?? [],
    children: (f.subtasks ?? []).map((s) => ({ id: s.key, title: s.fields?.summary ?? '' })),
    comments,
    ref: issue.key,
    ...(f.status?.name !== undefined ? { state: f.status.name } : {}),
    url: `${site}/browse/${issue.key}`,
    ...(reporter !== undefined ? { author: reporter } : {}),
    ...(dependsOn.length > 0 ? { dependsOn } : {}),
  };
}

/**
 * Fetches Jira Cloud issues. Comment authors are account ids; they count as instructions only from
 * --feedback-authors and the reporter, always (not only once an allowlist exists). Comments by the
 * token's own account (Taskcell's) are stamped MEMBER so they stay trusted under an allowlist.
 */
export class JiraTaskFetcher implements TaskFetcher {
  private selfId?: Promise<string | undefined>;

  constructor(
    private readonly config: Pick<JiraConfig, 'siteUrl'>,
    private readonly request: JiraRequest,
    private readonly project?: string,
  ) {}

  private self(): Promise<string | undefined> {
    this.selfId ??= this.request('GET', '/rest/api/3/myself').then(
      (me) => (me as JiraUser).accountId,
      () => undefined,
    );
    return this.selfId;
  }

  async fetch(id: string): Promise<Task> {
    const key = encodeURIComponent(id);
    const issue = (await this.request('GET', `/rest/api/3/issue/${key}?fields=${FIELDS}`)) as JiraIssue;
    const raw: JiraCommentRaw[] = [];
    for (let startAt = 0; ; ) {
      const page = (await this.request('GET', `/rest/api/3/issue/${key}/comment?startAt=${startAt}&maxResults=${PAGE}&orderBy=created`)) as {
        comments?: JiraCommentRaw[];
        total?: number;
      };
      const got = page.comments ?? [];
      raw.push(...got);
      startAt += got.length;
      if (got.length === 0 || startAt >= (page.total ?? 0)) break;
    }
    const self = raw.length > 0 ? await this.self() : undefined;
    const comments: TaskComment[] = raw.map((c) => {
      const author = c.author?.accountId ?? 'unknown';
      // Jira models no association. A supplied '' fails closed (see classifyAuthor), so an outsider is
      // ignored even with no --feedback-authors; the reporter, the allowlist and Taskcell's own account
      // (MEMBER) are trusted through the other rules.
      return { author, body: adfToMarkdown(c.body), authorAssociation: self !== undefined && author === self ? 'MEMBER' : '' };
    });
    return toJiraTask(this.config.siteUrl, issue, comments);
  }

  /** Labels are ANDed; `state` is a status name (default: not Done). Comments are not fetched on list. */
  async list(filter?: TaskFilter): Promise<Task[]> {
    const clauses = [
      ...(this.project !== undefined ? [`project = ${jqlString(this.project)}`] : []),
      ...(filter?.labels ?? []).map((l) => `labels = ${jqlString(l)}`),
      filter?.state === undefined ? 'statusCategory != Done' : `status = ${jqlString(filter.state)}`,
    ];
    const jql = `${clauses.join(' AND ')} ORDER BY created ASC`;
    const out: Task[] = [];
    let token: string | undefined;
    do {
      const max = Math.min(PAGE, (filter?.limit ?? Infinity) - out.length);
      const page = (await this.request('POST', '/rest/api/3/search/jql', {
        jql,
        fields: FIELDS.split(','),
        maxResults: max,
        ...(token !== undefined ? { nextPageToken: token } : {}),
      })) as { issues?: JiraIssue[]; nextPageToken?: string };
      out.push(...(page.issues ?? []).map((i) => toJiraTask(this.config.siteUrl, i)));
      token = page.nextPageToken;
    } while (token !== undefined && out.length < (filter?.limit ?? Infinity));
    return out;
  }
}

// ---- Writes --------------------------------------------------------------

interface JiraTransition { id: string; name: string; to?: { name?: string } }

export async function jiraTransitions(request: JiraRequest, key: string): Promise<JiraTransition[]> {
  const out = (await request('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`)) as { transitions?: JiraTransition[] };
  return out.transitions ?? [];
}

/**
 * Move an issue via its workflow, matching a transition by its name or its target status name
 * (case-insensitive). Throws a clear error naming the allowed transitions when the workflow has none.
 */
export async function transitionJiraIssue(request: JiraRequest, key: string, target: string): Promise<void> {
  const want = target.trim().toLowerCase();
  const available = await jiraTransitions(request, key);
  const hit = available.find((t) => t.name.toLowerCase() === want || t.to?.name?.toLowerCase() === want);
  if (hit === undefined) {
    const names = available.map((t) => (t.to?.name !== undefined ? `${t.name} → ${t.to.name}` : t.name));
    throw new TaskcellError(
      `Jira does not allow moving ${key} to "${target}" from its current status; the project's workflow offers: ${names.join(', ') || 'no transitions'}`,
    );
  }
  await request('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: hit.id } });
}

/** Add/remove labels on an issue (the trigger-label claim/advance in the watch loop). */
export async function editJiraLabels(request: JiraRequest, key: string, labels: { add?: string[]; remove?: string[] }): Promise<void> {
  const update = [...(labels.add ?? []).map((add) => ({ add })), ...(labels.remove ?? []).map((remove) => ({ remove }))];
  if (update.length === 0) return;
  await request('PUT', `/rest/api/3/issue/${encodeURIComponent(key)}`, { update: { labels: update } });
}

/** Post a comment (secret-redacted) on an issue. */
export async function commentJiraIssue(request: JiraRequest, key: string, body: string): Promise<void> {
  await request('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: textToAdf(redactForPublish(body)) });
}

const REVIEW_LINK_PREFIX = 'Taskcell opened a review for this issue: ';

/** Comment the PR/MR link back onto the source Jira issue (closes the loop). */
export async function linkJiraReview(request: JiraRequest, key: string, reviewUrl: string): Promise<void> {
  await commentJiraIssue(request, key, `${REVIEW_LINK_PREFIX}${reviewUrl}`);
}

/** The PR/MR URLs named by Taskcell's own link-back comments (MEMBER, see JiraTaskFetcher) on `task`. */
export function jiraReviewUrls(task: Task): string[] {
  return task.comments
    .filter((c) => c.authorAssociation === 'MEMBER' && c.body.startsWith(REVIEW_LINK_PREFIX))
    .map((c) => c.body.slice(REVIEW_LINK_PREFIX.length).trim().split(/\s/)[0] ?? '')
    .filter((url) => url.startsWith('https://'));
}

/** Jira labels cannot contain spaces: `ready for agent` is stored as `ready-for-agent`. */
export const jiraLabel = (label: string): string => label.trim().replace(/\s+/g, '-');

/** Keys of the issues `task` is blocked by that are not in a Done status category. A key that cannot be read counts as unmet. */
export async function unmetJiraDependencies(request: JiraRequest, task: Task): Promise<string[]> {
  const unmet: string[] = [];
  for (const ref of task.dependsOn ?? []) {
    const key = `${ref.repo}-${ref.number}`;
    try {
      const issue = (await request('GET', `/rest/api/3/issue/${encodeURIComponent(key)}?fields=status`)) as { fields?: { status?: { statusCategory?: { key?: string } } } };
      if (issue.fields?.status?.statusCategory?.key !== 'done') unmet.push(key);
    } catch {
      unmet.push(key);
    }
  }
  return unmet;
}
