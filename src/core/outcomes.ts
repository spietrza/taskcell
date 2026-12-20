/** `stats --outcomes`: join each task in a window with its last PR and what became of it on GitHub. */
import type { GhRunner } from '../tasks/github.js';
import { parsePrUrl } from './lead-time-github.js';
import { withinWindow } from './skill-stats.js';
import { oneLine } from './skills.js';
import type { MetricRecord } from './stats.js';

export type PrOutcome = 'merged' | 'closed' | 'open' | 'no-pr' | 'unknown';

export interface OutcomeRow {
  taskId: string;
  prUrl?: string;
  outcome: PrOutcome;
  /** A merged PR that later failed: a revert PR referenced it, or an issue it closed was reopened, within the revert window. */
  failure?: 'reverted' | 'reopened';
}

export interface OutcomeReport {
  /** Human-readable window, e.g. `last 30d` or `all recorded runs`. */
  window: string;
  /** Tasks with at least one run_complete record in the window. */
  tasks: number;
  counts: Record<PrOutcome, number>;
  /** Merged PRs counted as failed outcomes (reverted within `revertWindowDays`, or an issue it closed reopened). */
  failed: number;
  /** Days after the merge in which a revert or reopen counts. */
  revertWindowDays: number;
  rows: OutcomeRow[];
}

/** GraphQL `Int` is 32-bit signed: a larger PR number would invalidate the whole batch's query. */
const GRAPHQL_INT_MAX = 2 ** 31 - 1;

/** PRs per GraphQL request: keeps the query small while 500 tasks need ~10 calls. */
export const OUTCOME_BATCH = 50;

/** Default days after the merge in which a revert (PR or commit) marks the PR failed; a reopened issue counts at any time. */
export const DEFAULT_REVERT_WINDOW_DAYS = 14;

const STATES: Record<string, PrOutcome> = { MERGED: 'merged', CLOSED: 'closed', OPEN: 'open' };

interface PrNode {
  state?: string;
  mergedAt?: string | null;
  mergeCommit?: { oid?: string } | null;
  timelineItems?: { nodes?: ({ source?: { title?: string; headRefName?: string; state?: string; mergedAt?: string | null } | null } | null)[] };
  closingIssuesReferences?: { nodes?: ({ timelineItems?: { nodes?: ({ createdAt?: string } | null)[] } } | null)[] };
}
interface GraphqlReply { data?: Record<string, { pullRequest?: PrNode | null; defaultBranchRef?: { target?: { history?: { nodes?: ({ message?: string } | null)[] } } | null } | null } | null> }

export interface PrState { outcome: PrOutcome; failure?: 'reverted' | 'reopened' }

/**
 * Whether a merged PR failed: a revert PR that itself merged within `windowMs` of this merge references it, or a
 * linked issue was reopened after the merge (any time: the window bounds reverts only).
 */
function mergedFailure(pr: PrNode, windowMs: number): 'reverted' | 'reopened' | undefined {
  const merged = Date.parse(pr.mergedAt ?? '');
  if (Number.isNaN(merged)) return undefined;
  const reverted = (pr.timelineItems?.nodes ?? []).some((n) => {
    const src = n?.source;
    if (src == null || src.state !== 'MERGED' || !(/^revert\b/i.test(src.title ?? '') || /^revert[-/]/i.test(src.headRefName ?? ''))) return false;
    const t = Date.parse(src.mergedAt ?? '');
    return t >= merged && t <= merged + windowMs;
  });
  if (reverted) return 'reverted';
  const reopened = (pr.closingIssuesReferences?.nodes ?? []).some((i) => (i?.timelineItems?.nodes ?? []).some((e) => Date.parse(e?.createdAt ?? '') >= merged));
  return reopened ? 'reopened' : undefined;
}

/** A default-branch commit message that reverts this PR: git's "This reverts commit <sha>" line, or a "Revert ..." subject naming the PR (squash merges). */
function revertsPr(message: string, number: number, oid?: string): boolean {
  return (oid !== undefined && message.includes(`This reverts commit ${oid}`)) || (/^revert\b/i.test(message) && new RegExp(`#${number}\\b`).test(message.split('\n')[0] ?? ''));
}

const ownerName = (slug: string): string => {
  const [owner = '', name = ''] = slug.split('/');
  return `repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)})`;
};

async function query(body: string, gh: GhRunner): Promise<GraphqlReply | undefined> {
  try {
    return JSON.parse(await gh(['api', 'graphql', '-f', `query=query {\n${body}\n}`])) as GraphqlReply;
  } catch {
    return undefined;
  }
}

/** PR state per URL, read with one aliased GraphQL query per batch. A PR that can't be read (not GitHub, deleted, query failed) is absent. */
export async function fetchPrOutcomes(prUrls: readonly string[], gh: GhRunner, revertWindowDays = DEFAULT_REVERT_WINDOW_DAYS): Promise<Map<string, PrState>> {
  const out = new Map<string, PrState>();
  const windowMs = revertWindowDays * 86_400_000;
  const refs = [...new Set(prUrls)].flatMap((url) => {
    const ref = parsePrUrl(url);
    return ref === undefined || !/^[\w.-]+\/[\w.-]+$/.test(ref.repoSlug) || !Number.isInteger(ref.number) || ref.number < 1 || ref.number > GRAPHQL_INT_MAX ? [] : [{ url, ...ref }];
  });
  for (let i = 0; i < refs.length; i += OUTCOME_BATCH) {
    const batch = refs.slice(i, i + OUTCOME_BATCH);
    const reply = await query(batch.map((r, j) => `r${j}: ${ownerName(r.repoSlug)} { pullRequest(number: ${r.number}) { state mergedAt mergeCommit { oid } timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: 50) { nodes { ... on CrossReferencedEvent { source { ... on PullRequest { title headRefName state mergedAt } } } } } closingIssuesReferences(first: 10) { nodes { timelineItems(itemTypes: [REOPENED_EVENT], last: 10) { nodes { ... on ReopenedEvent { createdAt } } } } } } }`).join('\n'), gh);
    if (reply === undefined) continue;
    // Merged PRs with no revert PR or reopen yet: look for a revert commit on the default branch inside the window.
    const unchecked: { r: (typeof batch)[number]; pr: PrNode }[] = [];
    batch.forEach((r, j) => {
      const pr = reply.data?.[`r${j}`]?.pullRequest;
      const outcome = STATES[pr?.state ?? ''];
      if (pr == null || outcome === undefined) return;
      const failure = outcome === 'merged' ? mergedFailure(pr, windowMs) : undefined;
      out.set(r.url, { outcome, ...(failure !== undefined ? { failure } : {}) });
      if (outcome === 'merged' && failure === undefined && !Number.isNaN(Date.parse(pr.mergedAt ?? ''))) unchecked.push({ r, pr });
    });
    if (unchecked.length === 0) continue;
    const commits = await query(unchecked.map(({ r, pr }, j) => {
      const since = new Date(Date.parse(pr.mergedAt ?? '')).toISOString();
      const until = new Date(Date.parse(pr.mergedAt ?? '') + windowMs).toISOString();
      return `c${j}: ${ownerName(r.repoSlug)} { defaultBranchRef { target { ... on Commit { history(first: 100, since: ${JSON.stringify(since)}, until: ${JSON.stringify(until)}) { nodes { message } } } } } }`;
    }).join('\n'), gh);
    unchecked.forEach(({ r, pr }, j) => {
      const nodes = commits?.data?.[`c${j}`]?.defaultBranchRef?.target?.history?.nodes ?? [];
      if (nodes.some((n) => revertsPr(n?.message ?? '', r.number, pr.mergeCommit?.oid))) out.set(r.url, { outcome: 'merged', failure: 'reverted' });
    });
  }
  return out;
}

/** review-pr and revise rounds write their own records (`pr-review-…`, `revise-…`) for a PR a task already delivered; they are not tasks. */
function isSyntheticTask(r: MetricRecord): boolean {
  return r.runKind !== undefined || /^(pr-review|revise)-/.test(r.taskId);
}

/**
 * Select the tasks with a run in the window (`windowMs` back from now; all when undefined), take each one's
 * latest PR url from its full history — a PR delivered before the cutoff still counts — and look its state up.
 */
export async function outcomeReport(records: readonly MetricRecord[], window: string, gh: GhRunner, windowMs?: number, now?: number, revertWindowDays = DEFAULT_REVERT_WINDOW_DAYS): Promise<OutcomeReport> {
  const inWindow = new Set(withinWindow(records, windowMs, now).map((r) => r.taskId));
  const last = new Map<string, { ts: string; prUrl?: string }>();
  for (const r of records) {
    if (isSyntheticTask(r) || !inWindow.has(r.taskId)) continue;
    const prev = last.get(r.taskId);
    const ts = r.ts ?? '';
    if (prev === undefined) last.set(r.taskId, { ts, ...(r.prUrl !== undefined ? { prUrl: r.prUrl } : {}) });
    else if (r.prUrl !== undefined && ts >= (prev.prUrl === undefined ? '' : prev.ts)) last.set(r.taskId, { ts, prUrl: r.prUrl });
  }
  const states = await fetchPrOutcomes([...last.values()].flatMap((t) => (t.prUrl !== undefined ? [t.prUrl] : [])), gh, revertWindowDays);
  const rows: OutcomeRow[] = [...last].map(([taskId, t]) => {
    const state = t.prUrl === undefined ? undefined : states.get(t.prUrl);
    return {
      taskId,
      ...(t.prUrl !== undefined ? { prUrl: t.prUrl } : {}),
      outcome: t.prUrl === undefined ? 'no-pr' : (state?.outcome ?? 'unknown'),
      ...(state?.failure !== undefined ? { failure: state.failure } : {}),
    };
  });
  const counts: Record<PrOutcome, number> = { merged: 0, closed: 0, open: 0, 'no-pr': 0, unknown: 0 };
  for (const r of rows) counts[r.outcome]++;
  return { window, tasks: rows.length, counts, failed: rows.filter((r) => r.failure !== undefined).length, revertWindowDays, rows };
}

export function formatOutcomes(report: OutcomeReport): string {
  const { counts, tasks } = report;
  const pct = (n: number): string => (tasks === 0 ? '-' : `${((n / tasks) * 100).toFixed(1)}%`);
  const line = (label: string, n: number, def: string): string => `  ${label.padEnd(16)}${String(n).padStart(5)}  ${pct(n).padStart(6)}  ${def}`;
  return [
    `PR outcomes — window: ${report.window}; denominator: ${tasks} task(s) with a run in the window`,
    line('merged', counts.merged, "the task's last PR was merged"),
    line('closed unmerged', counts.closed, "the task's last PR was closed without merging"),
    line('open', counts.open, "the task's last PR is still open"),
    line('failed', report.failed, `merged, then reverted within ${report.revertWindowDays}d or its issue reopened (tasks; also counted in merged)`),
    line('no PR', counts['no-pr'], 'no run of the task recorded a PR url'),
    line('unknown', counts.unknown, "the last PR's state could not be read (not a GitHub PR, deleted, or the query failed)"),
    ...report.rows.map((r) => `  ${oneLine(r.taskId)}  ${r.outcome}${r.failure !== undefined ? ` (${r.failure})` : ''}${r.prUrl !== undefined ? `  ${oneLine(r.prUrl)}` : ''}`),
    'A task\'s last PR is the prUrl on its most recent run record that has one.',
  ].join('\n');
}
