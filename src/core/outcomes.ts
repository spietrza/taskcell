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
}

export interface OutcomeReport {
  /** Human-readable window, e.g. `last 30d` or `all recorded runs`. */
  window: string;
  /** Tasks with at least one run_complete record in the window. */
  tasks: number;
  counts: Record<PrOutcome, number>;
  rows: OutcomeRow[];
}

/** GraphQL `Int` is 32-bit signed: a larger PR number would invalidate the whole batch's query. */
const GRAPHQL_INT_MAX = 2 ** 31 - 1;

/** PRs per GraphQL request: keeps the query small while 500 tasks need ~10 calls. */
export const OUTCOME_BATCH = 50;

const STATES: Record<string, PrOutcome> = { MERGED: 'merged', CLOSED: 'closed', OPEN: 'open' };

interface GraphqlReply { data?: Record<string, { pullRequest?: { state?: string } | null } | null> }

/** PR state per URL, read with one aliased GraphQL query per batch. A PR that can't be read (not GitHub, deleted, query failed) is absent. */
export async function fetchPrOutcomes(prUrls: readonly string[], gh: GhRunner): Promise<Map<string, PrOutcome>> {
  const out = new Map<string, PrOutcome>();
  const refs = [...new Set(prUrls)].flatMap((url) => {
    const ref = parsePrUrl(url);
    return ref === undefined || !/^[\w.-]+\/[\w.-]+$/.test(ref.repoSlug) || !Number.isInteger(ref.number) || ref.number < 1 || ref.number > GRAPHQL_INT_MAX ? [] : [{ url, ...ref }];
  });
  for (let i = 0; i < refs.length; i += OUTCOME_BATCH) {
    const batch = refs.slice(i, i + OUTCOME_BATCH);
    const body = batch.map((r, j) => {
      const [owner = '', name = ''] = r.repoSlug.split('/');
      return `r${j}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${r.number}) { state } }`;
    }).join('\n');
    let reply: GraphqlReply;
    try {
      reply = JSON.parse(await gh(['api', 'graphql', '-f', `query=query {\n${body}\n}`])) as GraphqlReply;
    } catch {
      continue;
    }
    batch.forEach((r, j) => {
      const outcome = STATES[reply.data?.[`r${j}`]?.pullRequest?.state ?? ''];
      if (outcome !== undefined) out.set(r.url, outcome);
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
export async function outcomeReport(records: readonly MetricRecord[], window: string, gh: GhRunner, windowMs?: number, now?: number): Promise<OutcomeReport> {
  const inWindow = new Set(withinWindow(records, windowMs, now).map((r) => r.taskId));
  const last = new Map<string, { ts: string; prUrl?: string }>();
  for (const r of records) {
    if (isSyntheticTask(r) || !inWindow.has(r.taskId)) continue;
    const prev = last.get(r.taskId);
    const ts = r.ts ?? '';
    if (prev === undefined) last.set(r.taskId, { ts, ...(r.prUrl !== undefined ? { prUrl: r.prUrl } : {}) });
    else if (r.prUrl !== undefined && ts >= (prev.prUrl === undefined ? '' : prev.ts)) last.set(r.taskId, { ts, prUrl: r.prUrl });
  }
  const states = await fetchPrOutcomes([...last.values()].flatMap((t) => (t.prUrl !== undefined ? [t.prUrl] : [])), gh);
  const rows: OutcomeRow[] = [...last].map(([taskId, t]) => ({
    taskId,
    ...(t.prUrl !== undefined ? { prUrl: t.prUrl } : {}),
    outcome: t.prUrl === undefined ? 'no-pr' : (states.get(t.prUrl) ?? 'unknown'),
  }));
  const counts: Record<PrOutcome, number> = { merged: 0, closed: 0, open: 0, 'no-pr': 0, unknown: 0 };
  for (const r of rows) counts[r.outcome]++;
  return { window, tasks: rows.length, counts, rows };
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
    line('no PR', counts['no-pr'], 'no run of the task recorded a PR url'),
    line('unknown', counts.unknown, "the last PR's state could not be read (not a GitHub PR, deleted, or the query failed)"),
    ...report.rows.map((r) => `  ${oneLine(r.taskId)}  ${r.outcome}${r.prUrl !== undefined ? `  ${oneLine(r.prUrl)}` : ''}`),
    'A task\'s last PR is the prUrl on its most recent run record that has one.',
  ].join('\n');
}
