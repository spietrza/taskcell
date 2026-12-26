import { execa } from 'execa';
import { TaskcellError } from '../core/errors.js';
import { classifyAuthor } from './comment-trust.js';
import type { Task, TaskComment, TaskFetcher, TaskFilter } from './fetcher.js';
import { resolveAdds, resolveRemovals } from '../core/labels.js';
import { redactForPublish } from '../core/secret-scan.js';

export interface GitHubLabel {
  name: string;
}

export interface GitHubCommentAuthor {
  login: string;
}

export interface GitHubComment {
  author: GitHubCommentAuthor | null; // gh returns null for deleted accounts; justifies optional chaining in toTask()
  body: string;
  createdAt: string;
  /** GitHub CommentAuthorAssociation (e.g. OWNER/MEMBER/COLLABORATOR/CONTRIBUTOR/NONE). */
  authorAssociation?: string;
}

export interface GitHubIssue {
  number: number;
  title: string;
  body: string | null;
  labels: GitHubLabel[];
  comments?: GitHubComment[];
  /** Requested by fetch() (the open-state gate) and by list() only when a limit is set (S9 board). */
  state?: string;
  /** Requested alongside `state` (board call only — see list()). */
  url?: string;
  /** Issue author; added to fetch()'s --json field list (never on list(), which fetches no comments either). */
  author?: GitHubCommentAuthor | null;
}

/**
 * Runs a `gh` subcommand and returns its stdout. Injected so unit tests never call real gh.
 * `env` is merged over the process env for this one call (e.g. a one-off GH_TOKEN override).
 */
export type GhRunner = (args: string[], env?: Record<string, string>, opts?: { cancelSignal?: AbortSignal }) => Promise<string>;

export const defaultGhRunner: GhRunner = async (args, env, opts): Promise<string> =>
  (await execa('gh', args, { ...(env !== undefined ? { env } : {}), ...(opts?.cancelSignal !== undefined ? { cancelSignal: opts.cancelSignal } : {}) })).stdout;

export interface RequiredCheck {
  name: string;
  bucket: string;
  link?: string;
}

/**
 * The required checks of a PR (`gh pr checks --required`). `gh` errors with "no (required) checks
 * reported" when it has nothing to report: that is `[]`. Any other error (auth, network, old gh)
 * is not a verdict on the checks and surfaces as itself.
 */
export async function requiredChecks(repoSlug: string, number: string, gh: GhRunner): Promise<RequiredCheck[]> {
  const out = await gh(['pr', 'checks', number, '--repo', repoSlug, '--required', '--json', 'name,bucket,link']).catch((e: unknown) => {
    if (/no (required )?checks reported/i.test(String(e))) return '[]';
    throw e;
  });
  return JSON.parse(out) as RequiredCheck[];
}

/** Strips an optional `owner/repo#` prefix, returning just the numeric part. */
export function issueNumber(ref: string): string {
  const hash = ref.indexOf('#');
  return hash === -1 ? ref : ref.slice(hash + 1);
}

export function toTask(repo: string, issue: GitHubIssue): Task {
  const comments: TaskComment[] = (issue.comments ?? []).map((comment) => ({
    author: comment.author?.login ?? '',
    body: comment.body ?? '',
    // GitHub models an association on every comment and gh returns it on `issue view --json comments`,
    // so a missing one is mapped to '' and fails closed (see classifyAuthor). Only providers that model
    // none at all (GitLab) keep the absent-means-no-signal path.
    authorAssociation: comment.authorAssociation ?? '',
  }));
  // A future gh that drops the field would turn every non-bot comment untrusted: say it out loud.
  if (comments.length > 0 && (issue.comments ?? []).every((c) => c.authorAssociation === undefined)) {
    console.warn(`taskcell: ${repo}#${issue.number} — gh returned no authorAssociation on any comment; non-bot comments are treated as untrusted`);
  }
  return {
    id: `${repo}#${issue.number}`,
    title: issue.title,
    description: issue.body ?? '',
    labels: issue.labels.map((label) => label.name),
    children: [], // the gh issue mapping does not fetch sub-issues
    comments,
    ref: String(issue.number),
    ...(issue.state !== undefined ? { state: issue.state } : {}),
    ...(issue.url !== undefined ? { url: issue.url } : {}),
    ...(issue.author?.login !== undefined ? { author: issue.author.login } : {}),
  };
}

/** The issue title/body a trust verdict is bound to. */
interface IssueText {
  title: string;
  body: string;
}

/**
 * Whether the author of issue or PR `number` is trusted to start work: OWNER/MEMBER/COLLABORATOR, an
 * allowlisted login (--feedback-authors) or a GitHub App bot. `gh issue/pr --json` exposes no author
 * association, so this reads the REST issue (PRs are issues there). A failed lookup fails closed and
 * carries the reason in `error`, so callers can log it apart from an untrusted author. With `labels`, an
 * untrusted author's issue is still trusted (`vouched`) when a trusted user applied the latest of those
 * labels and the issue text was not edited at or after it (the labeller vouches for the text as of
 * labelling time). `snapshot` binds that verdict to the exact title/body a run read: any difference fails.
 */
export async function isTrustedIssueAuthor(
  repo: string,
  number: number | string,
  allowedAuthors: readonly string[] | undefined,
  gh: GhRunner = defaultGhRunner,
  labels?: readonly string[],
  snapshot?: IssueText,
): Promise<{ trusted: boolean; author: string; association: string; error?: string; vouched?: true; reason?: 'no-trusted-labeller' | 'edited-after-label' }> {
  try {
    const issue = JSON.parse(await gh(['api', `repos/${repo}/issues/${issueNumber(String(number))}`])) as {
      user?: { login?: string } | null;
      author_association?: string;
    };
    const author = issue.user?.login ?? '';
    const association = issue.author_association ?? '';
    const trusted = author !== '' && classifyAuthor(author, association, { allowedAuthors }) !== 'untrusted';
    if (trusted || labels === undefined) return { trusted, author, association };
    const vouch = await labellerVouches(repo, issueNumber(String(number)), labels, allowedAuthors, gh, snapshot);
    return vouch === 'vouched' ? { trusted: true, author, association, vouched: true } : { trusted: false, author, association, reason: vouch };
  } catch (error) {
    return { trusted: false, author: '', association: '', error: error instanceof Error ? error.message : String(error) };
  }
}

interface TimelineEvent {
  event?: string;
  created_at?: string;
  label?: { name?: string };
  actor?: { login?: string; type?: string } | null;
}

async function issueTimeline(repo: string, number: string, gh: GhRunner): Promise<TimelineEvent[]> {
  return (JSON.parse(await gh(['api', `repos/${repo}/issues/${number}/timeline`, '--paginate', '--slurp'])) as unknown[]).flat() as TimelineEvent[];
}

/**
 * The latest event of exactly these labels decides, whoever applied it: a bot re-applying a label
 * (the factory's spec -> agent swap, a failure restore) must not revive an earlier human approval.
 */
function latestLabelling(events: readonly TimelineEvent[], labels: readonly string[]): TimelineEvent | undefined {
  const wanted = new Set(labels.map((l) => l.toLowerCase()));
  return events
    .filter((e) => e.event === 'labeled' && wanted.has((e.label?.name ?? '').toLowerCase()))
    .sort((a, b) => Date.parse(a.created_at ?? '') - Date.parse(b.created_at ?? ''))
    .at(-1);
}

/** A human who is allowlisted or has write access to the repository. */
async function isWriter(repo: string, actor: TimelineEvent['actor'], allowedAuthors: readonly string[] | undefined, gh: GhRunner): Promise<boolean> {
  if (!actor?.login || actor.type !== 'User') return false;
  const login = actor.login;
  if ((allowedAuthors ?? []).some((a) => a.toLowerCase() === login.toLowerCase())) return true;
  const perm = JSON.parse(await gh(['api', `repos/${repo}/collaborators/${login}/permission`])) as { permission?: string };
  return ['admin', 'maintain', 'write'].includes(perm.permission ?? '');
}

/** The `labels` whose latest application on the issue was by an allowlisted user or one with write access. */
export async function labelsAppliedByWriters(
  repo: string,
  number: number | string,
  labels: readonly string[],
  allowedAuthors: readonly string[] | undefined,
  gh: GhRunner = defaultGhRunner,
): Promise<string[]> {
  const events = await issueTimeline(repo, issueNumber(String(number)), gh);
  const trusted = await Promise.all(labels.map((label) => isWriter(repo, latestLabelling(events, [label])?.actor, allowedAuthors, gh)));
  return labels.filter((_, i) => trusted[i]);
}

/**
 * Whether the most recent trigger-label event on an untrusted author's issue was applied by a trusted,
 * human actor (read from the timeline, never from issue text) and the title/body were not edited at or
 * after it. With `snapshot`, the current title/body must equal it too, so the verdict covers that text.
 */
async function labellerVouches(
  repo: string,
  number: string,
  labels: readonly string[],
  allowedAuthors: readonly string[] | undefined,
  gh: GhRunner,
  snapshot?: IssueText,
): Promise<'vouched' | 'no-trusted-labeller' | 'edited-after-label'> {
  const events = await issueTimeline(repo, number, gh);
  const labelled = latestLabelling(events, labels);
  const labelledAt = Date.parse(labelled?.created_at ?? '');
  if (Number.isNaN(labelledAt) || !(await isWriter(repo, labelled?.actor, allowedAuthors, gh))) return 'no-trusted-labeller';
  const [owner, name] = repo.split('/');
  const gql = JSON.parse(
    await gh(['api', 'graphql', '-f', `query=query{repository(owner:"${owner}",name:"${name}"){issue(number:${number}){title body lastEditedAt}}}`]),
  ) as { data?: { repository?: { issue?: { title?: string; body?: string | null; lastEditedAt?: string | null } } } };
  const issue = gql.data?.repository?.issue;
  // A response without the issue (or with an unreadable edit time) is not "never edited": fail closed.
  if (issue == null || (issue.lastEditedAt != null && Number.isNaN(Date.parse(issue.lastEditedAt)))) throw new Error('could not read the issue edit time');
  // The text this verdict covers must be the text the run read; any difference is an edit.
  if (snapshot !== undefined && (issue.title !== snapshot.title || (issue.body ?? '') !== snapshot.body)) return 'edited-after-label';
  // `renamed` covers a title-only edit, which need not move lastEditedAt.
  const editTimes = [issue.lastEditedAt, ...events.filter((e) => e.event === 'edited' || e.event === 'renamed').map((e) => e.created_at)].map((t) => Date.parse(t ?? ''));
  // Timestamps are second-granular: an edit in the label's own second may have followed it, so it counts.
  return editTimes.some((t) => t >= labelledAt) ? 'edited-after-label' : 'vouched';
}

/** Fetches GitHub issues (via the gh CLI) and maps them to Taskcell tasks. */
export class GitHubTaskFetcher implements TaskFetcher {
  constructor(
    private readonly repo: string,
    private readonly gh: GhRunner = defaultGhRunner,
  ) {}

  async fetch(id: string): Promise<Task> {
    const number = issueNumber(id);
    // `state` is requested so callers that fetch an issue by name (watch --issue) can apply the same
    // open-only gate list() gets from `--state open`.
    const out = await this.gh(['issue', 'view', number, '--repo', this.repo, '--json', 'number,title,body,labels,comments,author,state']);
    return toTask(this.repo, JSON.parse(out) as GitHubIssue);
  }

  async list(filter?: TaskFilter): Promise<Task[]> {
    // comments are not fetched on bulk list() (avoids N+1); only fetch() returns them.
    // `state` joins --json ONLY when a limit is set (the board call): keeping the unset-limit argv
    // byte-identical protects watch's fetch shape (S9 — conditional by contract, test-pinned).
    const fields = filter?.limit !== undefined ? 'number,title,body,labels,state,url' : 'number,title,body,labels';
    const args = ['issue', 'list', '--repo', this.repo, '--json', fields, '--state', filter?.state ?? 'open'];
    if (filter?.limit !== undefined) args.push('-L', String(filter.limit));
    if (filter?.labels !== undefined && filter.labels.length > 0) args.push('--label', filter.labels.join(','));
    const out = await this.gh(args);
    return (JSON.parse(out) as GitHubIssue[]).map((issue) => toTask(this.repo, issue));
  }
}

/** Comment a PR link back onto the source GitHub issue (closes the loop). */
export async function commentGithubIssue(
  repo: string,
  issueRef: string,
  body: string,
  gh: GhRunner = defaultGhRunner,
): Promise<void> {
  await gh(['issue', 'comment', issueNumber(issueRef), '--repo', repo, '--body', redactForPublish(body)]);
}

export async function linkPullRequest(
  repo: string,
  issueRef: string,
  prUrl: string,
  gh: GhRunner = defaultGhRunner,
): Promise<void> {
  await commentGithubIssue(repo, issueRef, `Taskcell opened a PR for review: ${prUrl}`, gh);
}

/**
 * Add a label to a PR under the spelling the repo has, surfacing a failed add. For labels that are themselves a
 * review gate (see ReviewHost#addGateConfigLabel): an unflagged PR reaching a human is worse than
 * a failing run. resolveAdds creates a `taskcell:` label the repo lacks in both spellings (tolerantly; a label
 * with no legacy twin is not created); `gh pr edit --add-label` must succeed.
 */
export async function addPrGateLabel(repoPath: string, prUrl: string, label: string): Promise<void> {
  const gh = async (args: string[]): Promise<string> => (await execa('gh', args, { cwd: repoPath })).stdout;
  // A repo that has only the legacy spelling gets that one, not a second label beside it (`--repo` takes the repo URL).
  const [name = label] = await resolveAdds([label], prUrl.replace(/\/pull\/\d+.*$/, ''), gh, [label]);
  await gh(['pr', 'edit', prUrl, '--add-label', name]);
}

/**
 * Best-effort: add a label to a PR (used to flag failed proofs for triage).
 * The same two steps as addPrGateLabel, with the add swallowed too — labeling a draft PR must never
 * block the run.
 */
export async function addPrFailureLabel(repoPath: string, prUrl: string, label: string): Promise<void> {
  await addPrGateLabel(repoPath, prUrl, label).catch(() => undefined);
}

/** The label names currently on a GitHub issue. */
async function issueLabelNames(repo: string, issueRef: string, gh: GhRunner): Promise<string[]> {
  const view = JSON.parse(await gh(['issue', 'view', issueNumber(issueRef), '--repo', repo, '--json', 'labels'])) as { labels?: GitHubLabel[] };
  return (view.labels ?? []).map((l) => l.name);
}

/**
 * Add/remove labels on a GitHub issue (used to claim/advance it in the watch loop). `ensure` names the added
 * labels to force-create when the repo's labels cannot be listed (see resolveAdds).
 */
export async function editGithubLabels(
  repo: string,
  issueRef: string,
  labels: { add?: string[]; remove?: string[]; ensure?: string[] },
  gh: GhRunner = defaultGhRunner,
  log: (line: string) => void = console.log,
): Promise<void> {
  const args = ['issue', 'edit', issueNumber(issueRef), '--repo', repo];
  for (const label of await resolveAdds(labels.add ?? [], repo, gh, labels.ensure)) args.push('--add-label', label);
  const remove = await resolveRemovals(labels.remove ?? [], () => issueLabelNames(repo, issueRef, gh), (label) => log(`taskcell: ${repo}#${issueNumber(issueRef)}: not removing ${label} -> the issue's labels do not show it`));
  for (const label of remove) args.push('--remove-label', label);
  // Nothing left to change (the issue lacks every label to remove): `gh issue edit` without a field flag fails.
  if (args.length > 5) await gh(args);
}

/** The default branch is the only branch whose instruction files a review trusts. */
export async function githubDefaultBranch(repoSlug: string, gh: GhRunner = defaultGhRunner): Promise<string> {
  let data: { defaultBranchRef?: { name?: unknown } | null } | null;
  try {
    data = JSON.parse(await gh(['repo', 'view', repoSlug, '--json', 'defaultBranchRef'])) as typeof data;
  } catch (cause) {
    throw new TaskcellError('Cannot establish the repository default branch', { cause });
  }
  const name = data?.defaultBranchRef?.name;
  if (typeof name !== 'string' || name.trim() === '') throw new TaskcellError('Cannot establish the repository default branch');
  return name;
}
