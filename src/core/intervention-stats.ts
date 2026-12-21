/** Human vs autonomous interventions on factory PRs. Pure classification (fixture-tested) plus the `gh` fetch. */
import { defaultGhRunner } from '../tasks/github.js';
import type { GhRunner } from '../tasks/github.js';
import { linkedIssueNumber } from '../runners/linked-issue.js';
import { NEEDS_REVISION_LABEL, REVIEW_TRIGGER_LABEL, sameLabel, DEFAULT_GITHUB_AGENT_LABEL, DEFAULT_GITHUB_SPEC_LABEL } from './labels.js';
import { fetchTimeline, prNumbersForRepo, PR_VIEW_FIELDS } from './lead-time-github.js';

export interface InterventionEvent {
  event: string;
  created_at?: string;
  actor?: { login: string; type?: string } | null;
  label?: { name: string };
}

/** A PR commit: its sha and who pushed it (push event actor; null/undefined when no push is known, e.g. it left the events window). */
export interface InterventionCommit {
  sha?: string;
  pusherLogin?: string | null;
}

export interface InterventionInput {
  commits: readonly InterventionCommit[];
  /** PR timeline: `labeled` events (trigger labels) and the `merged` event (the cutoff for all activity). */
  prTimeline: readonly InterventionEvent[];
  /** The linked issue's timeline (empty when the PR links no issue): trigger labels, first one is the assignment. */
  issueTimeline: readonly InterventionEvent[];
  /** Issue body edits (editor login + time); only those between the assignment and the merge count. */
  issueEdits: ReadonlyArray<{ login: string | null; at: string }>;
  /** The commit history was cut short by an API cap, so an intervention may be missing. */
  truncated?: boolean;
}

/** The record kept for one merged PR. */
export interface PrInterventions {
  pr?: number;
  humanCommits: number;
  /** Commits with no known pusher: neither human nor factory. */
  unknownCommits: number;
  /** Every commit's pusher is known and no history was truncated; only complete records can count as autonomous. */
  complete: boolean;
  /** Human-added trigger labels: re-review and revise on the PR, restarts on the issue. */
  labels: number;
  issueEdits: number;
  /** The final merge: governance, never counted in `total`. */
  merge: { by: string | null; byHuman: boolean } | undefined;
  total: number;
}

export interface InterventionReport {
  mergedPrs: number;
  /** Merged PRs with enough evidence to classify: complete, or with at least one intervention found. */
  classified: number;
  autonomous: number;
  /** Confirmed autonomous merged PRs / all merged PRs: a lower bound while some PRs are unclassified. */
  autonomousRate: number;
  /** Autonomous / classified merged PRs, reported separately. */
  classifiedAutonomousRate: number;
  interventionsPerMergedPr: number;
  humanCommits: number;
  labels: number;
  issueEdits: number;
  mergesByHuman: number;
  /** Per-PR records. */
  prs: PrInterventions[];
  failedPrs?: number;
}

/** A factory actor is a GitHub App/bot account (`login[bot]`, type Bot) or a login the caller names. */
export function isFactoryActor(login: string | null | undefined, type?: string, extra: ReadonlySet<string> = new Set()): boolean {
  if (login === undefined || login === null) return false;
  return type === 'Bot' || login.endsWith('[bot]') || extra.has(login.toLowerCase());
}

const PR_TRIGGERS = [REVIEW_TRIGGER_LABEL, 'ready for vanguard review', NEEDS_REVISION_LABEL];
/** The factory's configured issue trigger labels (`--agent-label` / `--spec-label`, else app.json); each replaces its default. */
export interface IssueTriggerLabels {
  agentLabel?: string;
  specLabel?: string;
}

const DEFAULT_ISSUE_TRIGGERS = [DEFAULT_GITHUB_AGENT_LABEL, DEFAULT_GITHUB_SPEC_LABEL];

/**
 * Interventions on one merged PR, between the issue assignment and the merge. A commit's actor is who pushed it;
 * a commit with no known push is unknown (never assumed factory) and leaves the record incomplete.
 */
export function classifyPr(input: InterventionInput, factoryLogins: ReadonlySet<string> = new Set(), triggerLabels: IssueTriggerLabels = {}): PrInterventions {
  const human = (e: InterventionEvent): boolean => e.actor !== undefined && e.actor !== null && !isFactoryActor(e.actor.login, e.actor.type, factoryLogins);
  const labeled = (events: readonly InterventionEvent[], names: readonly string[]): InterventionEvent[] =>
    events.filter((e) => e.event === 'labeled' && e.label !== undefined && names.some((n) => sameLabel(n, e.label!.name)));
  const merged = input.prTimeline.find((e) => e.event === 'merged');
  const mergedAt = merged?.created_at;
  const beforeMerge = (at: string | undefined): boolean => mergedAt === undefined || at === undefined || at <= mergedAt;
  const pushed = input.commits.filter((c) => c.pusherLogin !== undefined && c.pusherLogin !== null);
  const humanCommits = pushed.filter((c) => !isFactoryActor(c.pusherLogin, undefined, factoryLogins)).length;
  const unknownCommits = input.commits.length - pushed.length;
  const prLabels = labeled(input.prTimeline, PR_TRIGGERS).filter((e) => human(e) && beforeMerge(e.created_at)).length;
  // The first trigger label on the issue is the assignment, whoever added it; every later human-added one before the merge is a restart.
  // The configured labels apply only to an issue their watcher handled: one is on it and no default they replace is (a configured label,
  // e.g. the hub's app.json `label`, need not be the one every watcher triggers on). Otherwise the defaults, as before.
  const configured = [triggerLabels.agentLabel ?? DEFAULT_GITHUB_AGENT_LABEL, triggerLabels.specLabel ?? DEFAULT_GITHUB_SPEC_LABEL];
  const replaced = DEFAULT_ISSUE_TRIGGERS.filter((d) => !configured.some((c) => sameLabel(c, d)));
  // Label events after the merge are ignored: a default label added later must not erase a pre-merge configured-label restart.
  const issueTimeline = input.issueTimeline.filter((e) => beforeMerge(e.created_at));
  const hasConfigured = labeled(issueTimeline, configured).length > 0;
  // Mixed history (a configured label and a default it replaces): the assignment is the first default; restarts are later human-added events of either.
  const mixed = hasConfigured && labeled(issueTimeline, replaced).length > 0;
  const triggers = mixed ? [...configured, ...DEFAULT_ISSUE_TRIGGERS] : hasConfigured ? configured : DEFAULT_ISSUE_TRIGGERS;
  const issueLabels = labeled(issueTimeline, triggers).sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''));
  const assignment = mixed ? issueLabels.findIndex((e) => DEFAULT_ISSUE_TRIGGERS.some((d) => sameLabel(d, e.label!.name))) : 0;
  const restarts = issueLabels.slice(assignment + 1).filter(human).length;
  const assignedAt = issueLabels[assignment]?.created_at;
  const issueEdits = input.issueEdits.filter((e) => assignedAt !== undefined && e.at > assignedAt && beforeMerge(e.at) && e.login !== null && !isFactoryActor(e.login, undefined, factoryLogins)).length;
  const labels = prLabels + restarts;
  return {
    humanCommits, unknownCommits, complete: unknownCommits === 0 && input.truncated !== true, labels, issueEdits,
    merge: merged === undefined ? undefined : { by: merged.actor?.login ?? null, byHuman: human(merged) },
    total: humanCommits + labels + issueEdits,
  };
}

export function rollupInterventions(prs: readonly PrInterventions[], failed = 0): InterventionReport {
  const n = prs.length;
  const sum = (f: (p: PrInterventions) => number): number => prs.reduce((s, p) => s + f(p), 0);
  const autonomous = prs.filter((p) => p.complete && p.total === 0).length;
  const classified = prs.filter((p) => p.complete || p.total > 0).length;
  return {
    mergedPrs: n,
    classified,
    autonomous,
    autonomousRate: n === 0 ? 0 : autonomous / n,
    classifiedAutonomousRate: classified === 0 ? 0 : autonomous / classified,
    interventionsPerMergedPr: n === 0 ? 0 : sum((p) => p.total) / n,
    humanCommits: sum((p) => p.humanCommits),
    labels: sum((p) => p.labels),
    issueEdits: sum((p) => p.issueEdits),
    mergesByHuman: prs.filter((p) => p.merge?.byHuman === true).length,
    prs: [...prs],
    ...(failed > 0 ? { failedPrs: failed } : {}),
  };
}

export function formatInterventions(r: InterventionReport): string {
  const pct = (x: number): string => `${(x * 100).toFixed(0)}%`;
  const unclassified = r.mergedPrs - r.classified;
  return [
    'INTERVENTIONS (merged factory PRs)',
    `  merged PRs:                  ${r.mergedPrs}${r.failedPrs !== undefined ? ` (${r.failedPrs} more with unknown merge status, not counted)` : ''}`,
    `  classified:                  ${r.classified}/${r.mergedPrs} (the rest have commits with no known pusher, a truncated history or failed detail fetches)`,
    `  autonomous merge rate:       ${pct(r.autonomousRate)} (${r.autonomous}/${r.mergedPrs} merged${unclassified > 0 ? `; lower bound, ${unclassified} unclassified` : ''})`,
    `  of classified PRs:           ${pct(r.classifiedAutonomousRate)} (${r.autonomous}/${r.classified})`,
    `  interventions per merged PR: ${r.interventionsPerMergedPr.toFixed(2)} (${r.humanCommits} human commits, ${r.labels} manual labels, ${r.issueEdits} issue edits)`,
    `  merged by a maintainer:      ${r.mergesByHuman} (governance, not an intervention)`,
    '  Definitions: an intervention is a commit pushed by a human account, a trigger label (re-review, revise, restart) added by a human,',
    '  or an issue body edit by a human, between the issue assignment and the merge. Humans are decided from the push/event actor account',
    '  (bots and factory logins excluded), never the commit author; a commit whose push is not in the events feed (30 days/300 events) is',
    '  unknown (as is one a force push may have rewritten) and its PR unclassified unless another intervention is found.',
    '  Autonomous merge rate = merged PRs confirmed to have no intervention / all merged PRs (a lower bound when some are unclassified);',
    '  the classified rate divides by classified PRs only. Interventions per merged PR is a lower bound when some PRs are unclassified.',
    '  The final merge by a maintainer is governance.',
  ].join('\n');
}

interface GhCommit { sha: string; parents?: Array<{ sha: string }> }
/** Documented PushEvent payload: the ref and the range `before`..`head` it moved. */
export interface GhPushEvent { type: string; actor?: { login: string }; payload?: { ref?: string; before?: string; head?: string } }
const paginate = async <T>(gh: GhRunner, path: string): Promise<T[]> => (JSON.parse(await gh(['api', '--paginate', '--slurp', path])) as T[][]).flat();
/** The pull-request commits endpoint returns at most this many commits. */
const PR_COMMITS_CAP = 250;
const EDITS_QUERY = 'query($o:String!,$n:String!,$i:Int!,$after:String){repository(owner:$o,name:$n){issue(number:$i){userContentEdits(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{createdAt editor{login}}}}}}';
interface EditsPage { data?: { repository?: { issue?: { userContentEdits?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: Array<{ createdAt: string; editor?: { login: string } | null }> } } } } }

/** The repository's push events, fetched once per report; `undefined` when the feed cannot be read (every pusher is then unknown). */
export async function fetchPushEvents(repoSlug: string, gh: GhRunner): Promise<GhPushEvent[] | undefined> {
  try { return (await paginate<GhPushEvent>(gh, `repos/${repoSlug}/events`)).filter((e) => e.type === 'PushEvent'); } catch { return undefined; }
}

/** The `before` of a push that created the branch. */
const NULL_SHA = /^0+$/;

/**
 * Pusher per commit sha. `commits` are the PR's commits in branch order; each push (oldest first, the feed is newest first)
 * attributes the commits after `before` up to `head` to its actor, or every commit up to `head` when it created the branch
 * or moved it from `baseSha` (the parent of the PR's first commit: the push brought every commit after it).
 * A push whose `before` (force push) or `head` (later rewritten) is not on the final branch attributes nothing: which
 * surviving commits it brought is ambiguous, so they stay unknown. The first push that brought a commit wins.
 */
export function pushersBySha(commits: readonly string[], events: readonly GhPushEvent[], headRefName: string, baseSha?: string): Map<string, string> {
  const pushers = new Map<string, string>();
  for (const e of [...events].reverse()) {
    if (e.actor === undefined || e.payload?.ref !== `refs/heads/${headRefName}` || e.payload.head === undefined) continue;
    const head = commits.indexOf(e.payload.head);
    if (head === -1) continue;
    const prev = e.payload.before;
    if (prev === undefined) continue;
    const fromBase = NULL_SHA.test(prev) || prev === baseSha;
    const before = fromBase ? -1 : commits.indexOf(prev);
    if (before === -1 && !fromBase) continue;
    for (const sha of commits.slice(before + 1, head + 1)) if (!pushers.has(sha)) pushers.set(sha, e.actor.login);
  }
  return pushers;
}

async function fetchIssueEdits(repoSlug: string, issue: number, gh: GhRunner): Promise<InterventionInput['issueEdits']> {
  const [owner = '', name = ''] = repoSlug.split('/');
  const edits: Array<{ login: string | null; at: string }> = [];
  let after: string | undefined;
  for (;;) {
    const out = JSON.parse(await gh(['api', 'graphql', '-f', `query=${EDITS_QUERY}`, '-F', `o=${owner}`, '-F', `n=${name}`, '-F', `i=${issue}`, ...(after !== undefined ? ['-f', `after=${after}`] : [])])) as EditsPage;
    const page = out.data?.repository?.issue?.userContentEdits;
    edits.push(...(page?.nodes ?? []).map((e) => ({ login: e.editor?.login ?? null, at: e.createdAt })));
    const next = page?.pageInfo;
    if (next?.hasNextPage !== true) return edits;
    if (next.endCursor === undefined || next.endCursor === null || next.endCursor === after) throw new Error(`issue #${issue} edit pagination did not advance`);
    after = next.endCursor;
  }
}

/**
 * Fetch the facts for one PR; `undefined` when it is not merged. `events` is the report's shared push feed.
 * A merged PR whose details fail to fetch is kept as an incomplete record, so it stays in the merged denominators.
 */
export async function fetchPrInterventions(repoSlug: string, number: number, gh: GhRunner, factoryLogins: ReadonlySet<string>, events: readonly GhPushEvent[] | undefined, triggerLabels: IssueTriggerLabels = {}): Promise<PrInterventions | undefined> {
  const view = JSON.parse(await gh(['pr', 'view', String(number), '--repo', repoSlug, '--json', PR_VIEW_FIELDS])) as { mergedAt?: string | null; body?: string; headRefName: string };
  if (view.mergedAt === undefined || view.mergedAt === null) return undefined;
  try {
    return await fetchMergedPrInterventions(repoSlug, number, view, gh, factoryLogins, events, triggerLabels);
  } catch {
    return { pr: number, humanCommits: 0, unknownCommits: 0, complete: false, labels: 0, issueEdits: 0, merge: undefined, total: 0 };
  }
}

async function fetchMergedPrInterventions(repoSlug: string, number: number, view: { body?: string; headRefName: string }, gh: GhRunner, factoryLogins: ReadonlySet<string>, events: readonly GhPushEvent[] | undefined, triggerLabels: IssueTriggerLabels): Promise<PrInterventions> {
  const issue = linkedIssueNumber({ repoSlug, body: view.body ?? '', headRefName: view.headRefName });
  const [commits, prTimeline, issueTimeline, issueEdits] = await Promise.all([
    paginate<GhCommit>(gh, `repos/${repoSlug}/pulls/${number}/commits`),
    fetchTimeline(repoSlug, number, gh),
    issue === undefined ? Promise.resolve([]) : fetchTimeline(repoSlug, issue, gh),
    issue === undefined ? Promise.resolve([]) : fetchIssueEdits(repoSlug, issue, gh),
  ]);
  const shas = commits.map((c) => c.sha);
  const pushers = pushersBySha(shas, events ?? [], view.headRefName, commits[0]?.parents?.[0]?.sha);
  const record = classifyPr({
    commits: shas.map((sha) => ({ sha, pusherLogin: pushers.get(sha) ?? null })),
    prTimeline, issueTimeline, issueEdits, truncated: commits.length >= PR_COMMITS_CAP,
  }, factoryLogins, triggerLabels);
  return { pr: number, ...record };
}

const FETCH_CONCURRENCY = 6;

export async function interventionReportForPrUrls(repoSlug: string, prUrls: ReadonlyArray<string>, factoryLogins: ReadonlySet<string> = new Set(), gh: GhRunner = defaultGhRunner, triggerLabels: IssueTriggerLabels = {}): Promise<InterventionReport> {
  const numbers = prNumbersForRepo(prUrls, repoSlug);
  const items: PrInterventions[] = [];
  const events = numbers.length === 0 ? undefined : await fetchPushEvents(repoSlug, gh);
  let failed = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < numbers.length) {
      try {
        const item = await fetchPrInterventions(repoSlug, numbers[next++] as number, gh, factoryLogins, events, triggerLabels);
        if (item !== undefined) items.push(item);
      } catch { failed++; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, numbers.length) }, worker));
  return rollupInterventions(items.sort((a, b) => (a.pr ?? 0) - (b.pr ?? 0)), failed);
}
