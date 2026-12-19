/** Human vs autonomous interventions on factory PRs. Pure classification (fixture-tested) plus the `gh` fetch. */
import { defaultGhRunner } from '../tasks/github.js';
import type { GhRunner } from '../tasks/github.js';
import { linkedIssueNumber } from '../runners/linked-issue.js';
import { NEEDS_REVISION_LABEL, REVIEW_TRIGGER_LABEL, sameLabel, DEFAULT_GITHUB_AGENT_LABEL, DEFAULT_GITHUB_SPEC_LABEL } from './labels.js';
import { fetchTimeline, prNumbersForRepo } from './lead-time-github.js';

export interface InterventionEvent {
  event: string;
  created_at?: string;
  actor?: { login: string; type?: string } | null;
  label?: { name: string };
}

/** A PR commit: its sha, who pushed it (push event actor; undefined once the push left the events window) and its GitHub accounts. */
export interface InterventionCommit {
  sha?: string;
  pusherLogin?: string | null;
  authorLogin?: string | null;
  committerLogin?: string | null;
}

export interface InterventionInput {
  commits: readonly InterventionCommit[];
  /** PR timeline: `labeled` events (trigger labels) and the `merged` event. */
  prTimeline: readonly InterventionEvent[];
  /** The linked issue's timeline (empty when the PR links no issue): trigger labels, first one is the assignment. */
  issueTimeline: readonly InterventionEvent[];
  /** Issue body edits (editor login + time). */
  issueEdits: ReadonlyArray<{ login: string | null; at: string }>;
  /** When the factory started work (PR creation): issue edits before this are requirement refinement while queued. */
  startedAt?: string;
}

/** The record kept for one merged PR. */
export interface PrInterventions {
  pr?: number;
  humanCommits: number;
  /** Human-added trigger labels: re-review and revise on the PR, restarts on the issue. */
  labels: number;
  issueEdits: number;
  /** The final merge: governance, never counted in `total`. */
  merge: { by: string | null; byHuman: boolean } | undefined;
  total: number;
}

export interface InterventionReport {
  mergedPrs: number;
  autonomous: number;
  /** Fraction of merged PRs with no intervention other than the final merge. */
  autonomousRate: number;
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
const ISSUE_TRIGGERS = [DEFAULT_GITHUB_AGENT_LABEL, DEFAULT_GITHUB_SPEC_LABEL];

/**
 * Interventions on one merged PR. A commit's actor is who pushed it; only when no push event is known
 * (older than the events window) does it fall back to the commit's committer/author accounts.
 */
export function classifyPr(input: InterventionInput, factoryLogins: ReadonlySet<string> = new Set()): PrInterventions {
  const human = (e: InterventionEvent): boolean => e.actor !== undefined && e.actor !== null && !isFactoryActor(e.actor.login, e.actor.type, factoryLogins);
  const labeled = (events: readonly InterventionEvent[], names: readonly string[]): InterventionEvent[] =>
    events.filter((e) => e.event === 'labeled' && e.label !== undefined && names.some((n) => sameLabel(n, e.label!.name)));
  const humanCommits = input.commits.filter((c) => {
    if (c.pusherLogin !== undefined && c.pusherLogin !== null) return !isFactoryActor(c.pusherLogin, undefined, factoryLogins);
    return ![c.committerLogin, c.authorLogin].some((l) => isFactoryActor(l, undefined, factoryLogins));
  }).length;
  const prLabels = labeled(input.prTimeline, PR_TRIGGERS).filter(human).length;
  // The first trigger label on the issue is the assignment, whoever added it; every later human-added one is a restart.
  const issueLabels = labeled(input.issueTimeline, ISSUE_TRIGGERS).sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''));
  const restarts = issueLabels.slice(1).filter(human).length;
  const startedAt = input.startedAt;
  const issueEdits = input.issueEdits.filter((e) => startedAt !== undefined && e.at > startedAt && e.login !== null && !isFactoryActor(e.login, undefined, factoryLogins)).length;
  const merged = input.prTimeline.find((e) => e.event === 'merged');
  const labels = prLabels + restarts;
  return {
    humanCommits, labels, issueEdits,
    merge: merged === undefined ? undefined : { by: merged.actor?.login ?? null, byHuman: human(merged) },
    total: humanCommits + labels + issueEdits,
  };
}

export function rollupInterventions(prs: readonly PrInterventions[], failed = 0): InterventionReport {
  const n = prs.length;
  const sum = (f: (p: PrInterventions) => number): number => prs.reduce((s, p) => s + f(p), 0);
  const autonomous = prs.filter((p) => p.total === 0).length;
  return {
    mergedPrs: n,
    autonomous,
    autonomousRate: n === 0 ? 0 : autonomous / n,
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
  const pct = `${(r.autonomousRate * 100).toFixed(0)}%`;
  return [
    'INTERVENTIONS (merged factory PRs)',
    `  merged PRs:                  ${r.mergedPrs}${r.failedPrs !== undefined ? ` (${r.failedPrs} failed to fetch)` : ''}`,
    `  autonomous merge rate:       ${pct} (${r.autonomous}/${r.mergedPrs})`,
    `  interventions per merged PR: ${r.interventionsPerMergedPr.toFixed(2)} (${r.humanCommits} human commits, ${r.labels} manual labels, ${r.issueEdits} issue edits)`,
    `  merged by a maintainer:      ${r.mergesByHuman} (governance, not an intervention)`,
    '  Definitions: an intervention is a commit pushed by a human account, a trigger label (re-review, revise, restart) added by a human,',
    '  or an issue body edit by a human after the factory started work. Humans are decided from the push/event actor account (bots and',
    '  factory logins excluded), not the commit author name; a commit with no recorded push falls back to its committer/author account.',
    '  Autonomous merge rate = merged PRs with no intervention / merged PRs. The final merge by a maintainer is governance.',
  ].join('\n');
}

interface GhCommit { sha: string; author?: { login: string } | null; committer?: { login: string } | null }
interface GhPushEvent { type: string; actor?: { login: string }; payload?: { ref?: string; head?: string; commits?: Array<{ sha: string }> } }
const paginate = async <T>(gh: GhRunner, path: string): Promise<T[]> => (JSON.parse(await gh(['api', '--paginate', '--slurp', path])) as T[][]).flat();

/** Fetch the facts for one PR; `undefined` when it is not merged. */
export async function fetchPrInterventions(repoSlug: string, number: number, gh: GhRunner, factoryLogins: ReadonlySet<string>): Promise<PrInterventions | undefined> {
  const view = JSON.parse(await gh(['pr', 'view', String(number), '--repo', repoSlug, '--json', 'mergedAt,createdAt,body,headRefName'])) as { mergedAt?: string | null; createdAt: string; body?: string; headRefName: string };
  if (view.mergedAt === undefined || view.mergedAt === null) return undefined;
  const issue = linkedIssueNumber({ repoSlug, body: view.body ?? '', headRefName: view.headRefName });
  const [commits, events, prTimeline, issueTimeline] = await Promise.all([
    paginate<GhCommit>(gh, `repos/${repoSlug}/pulls/${number}/commits`),
    paginate<GhPushEvent>(gh, `repos/${repoSlug}/events`).catch((): GhPushEvent[] => []),
    fetchTimeline(repoSlug, number, gh),
    issue === undefined ? Promise.resolve([]) : fetchTimeline(repoSlug, issue, gh),
  ]);
  const pushers = new Map<string, string>();
  for (const e of events) {
    if (e.type !== 'PushEvent' || e.actor === undefined || e.payload?.ref !== `refs/heads/${view.headRefName}`) continue;
    for (const sha of [e.payload.head, ...(e.payload.commits ?? []).map((c) => c.sha)]) if (sha !== undefined && !pushers.has(sha)) pushers.set(sha, e.actor.login);
  }
  let issueEdits: InterventionInput['issueEdits'] = [];
  if (issue !== undefined) {
    const [owner = '', name = ''] = repoSlug.split('/');
    const out = JSON.parse(await gh(['api', 'graphql', '-f', `query=query($o:String!,$n:String!,$i:Int!){repository(owner:$o,name:$n){issue(number:$i){userContentEdits(first:100){nodes{createdAt editor{login}}}}}}`, '-F', `o=${owner}`, '-F', `n=${name}`, '-F', `i=${issue}`])) as { data?: { repository?: { issue?: { userContentEdits?: { nodes?: Array<{ createdAt: string; editor?: { login: string } | null }> } } } } };
    issueEdits = (out.data?.repository?.issue?.userContentEdits?.nodes ?? []).map((e) => ({ login: e.editor?.login ?? null, at: e.createdAt }));
  }
  const record = classifyPr({
    commits: commits.map((c) => ({ sha: c.sha, pusherLogin: pushers.get(c.sha) ?? null, authorLogin: c.author?.login ?? null, committerLogin: c.committer?.login ?? null })),
    prTimeline, issueTimeline, issueEdits, startedAt: view.createdAt,
  }, factoryLogins);
  return { pr: number, ...record };
}

const FETCH_CONCURRENCY = 6;

export async function interventionReportForPrUrls(repoSlug: string, prUrls: ReadonlyArray<string>, factoryLogins: ReadonlySet<string> = new Set(), gh: GhRunner = defaultGhRunner): Promise<InterventionReport> {
  const numbers = prNumbersForRepo(prUrls, repoSlug);
  const items: PrInterventions[] = [];
  let failed = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < numbers.length) {
      try {
        const item = await fetchPrInterventions(repoSlug, numbers[next++] as number, gh, factoryLogins);
        if (item !== undefined) items.push(item);
      } catch { failed++; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, numbers.length) }, worker));
  return rollupInterventions(items.sort((a, b) => (a.pr ?? 0) - (b.pr ?? 0)), failed);
}
