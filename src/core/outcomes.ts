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
  /** Merged with no failure found, but a revert or reopen lookup failed: it may have failed undetected. */
  failureUnchecked?: true;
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

interface Conn<T> { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: (T | null)[] }
interface CrossRef { source?: { title?: string; body?: string; headRefName?: string; state?: string; mergedAt?: string | null; repository?: { nameWithOwner?: string } | null } | null }
interface ClosingIssue { timelineItems?: { nodes?: ({ createdAt?: string } | null)[] } }
interface PrNode {
  state?: string;
  mergedAt?: string | null;
  mergeCommit?: { oid?: string } | null;
  timelineItems?: Conn<CrossRef>;
  closingIssuesReferences?: Conn<ClosingIssue>;
}
type History = Conn<{ message?: string }>;
interface GraphqlReply { data?: Record<string, { pullRequest?: PrNode | null; defaultBranchRef?: { target?: { history?: History } | null } | null } | null> }

export interface PrState {
  outcome: PrOutcome;
  failure?: 'reverted' | 'reopened';
  /** Merged, no failure found, but a revert/reopen lookup failed: the PR may have failed undetected. */
  failureUnchecked?: true;
}

type PrRef = { url: string; repoSlug: string; number: number };

const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';
const CROSS_REFS = `${PAGE_INFO} nodes { ... on CrossReferencedEvent { source { ... on PullRequest { title body headRefName state mergedAt repository { nameWithOwner } } } } }`;
// The last reopen is the latest: if any reopen follows the merge, it does.
const ISSUES = `${PAGE_INFO} nodes { timelineItems(itemTypes: [REOPENED_EVENT], last: 1) { nodes { ... on ReopenedEvent { createdAt } } } }`;
const after = (cursor?: string): string => (cursor === undefined ? '' : `, after: ${JSON.stringify(cursor)}`);

/** Whether some node of a paged connection matches, reading further pages until a match or the end: undefined when a page could not be read. */
async function anyNode<T>(first: Conn<T> | undefined, match: (n: T) => boolean, next: (cursor: string) => Promise<Conn<T> | undefined>): Promise<boolean | undefined> {
  for (let page = first; ; ) {
    if (page === undefined) return undefined;
    if ((page.nodes ?? []).some((n) => n != null && match(n))) return true;
    const cursor = page.pageInfo?.endCursor;
    if (page.pageInfo?.hasNextPage !== true || cursor == null) return false;
    page = await next(cursor);
  }
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A reference to PR `number` of `slug` in `text`: `owner/repo#N`, or a bare `#N` only when `local` (the text lives in that repo). */
const prRef = (slug: string, number: number, local: boolean): string => `(?:${escapeRe(slug)}${local ? ')?' : ')'}#${number}\\b`;

/** An explicit revert target declared on its own body line: GitHub's "Reverts owner/repo#N", or "Revert(s) #N"; prose mentioning a revert is not one. */
const bodyTarget = (ref: string): RegExp => new RegExp(`^\\s*reverts?:?\\s+${ref}\\s*\\.?\\s*$`, 'im');
const BODY_TARGET = bodyTarget('(?:[\\w.-]+/[\\w.-]+)?#\\d+\\b');

/** A `Revert "…"` title or subject whose quoted original ends in `(ref)` (its squash-merge suffix), optionally followed by the revert's own `(#N)`. */
const revertedSubject = (ref: string): RegExp => new RegExp(`^revert\\s+".*\\(${ref}\\)"(?:\\s+\\(#\\d+\\))?\\s*$`, 'i');

/**
 * A merged PR whose own content targets this PR. Explicit targets take precedence, in order: the merge commit's revert line,
 * GitHub's "Reverts owner/repo#N" body, the `revert-N-…` branch; only without any of them does a `Revert "… (#N)"` title decide.
 */
function revertPrTargets(src: NonNullable<CrossRef['source']>, r: PrRef, oid?: string): boolean {
  const local = (src.repository?.nameWithOwner ?? '').toLowerCase() === r.repoSlug.toLowerCase();
  const ref = prRef(r.repoSlug, r.number, local);
  const body = src.body ?? '';
  if (oid !== undefined && body.includes(`This reverts commit ${oid}`)) return true;
  if (BODY_TARGET.test(body)) return bodyTarget(ref).test(body);
  const branch = /^revert-(\d+)-/.exec(src.headRefName ?? '');
  if (branch !== null) return local && Number(branch[1]) === r.number;
  return revertedSubject(ref).test(src.title ?? '');
}

/**
 * A default-branch commit message that reverts this PR: git's "This reverts commit <sha>" line decides when present;
 * only without it does a `Revert "… (#N)"` subject naming it as the reverted PR count (squash merges).
 */
function revertsPr(message: string, r: PrRef, oid?: string): boolean {
  const line = /This reverts commit ([0-9a-f]+)/i.exec(message);
  if (line !== null) return oid !== undefined && line[1]?.toLowerCase() === oid.toLowerCase();
  const subject = message.split('\n')[0] ?? '';
  return revertedSubject(prRef(r.repoSlug, r.number, true)).test(subject);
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

/** A later page of one of a PR's connections; undefined when the read failed. */
async function prPage(r: PrRef, field: string, gh: GhRunner): Promise<PrNode | undefined> {
  const reply = await query(`p: ${ownerName(r.repoSlug)} { pullRequest(number: ${r.number}) { ${field} } }`, gh);
  return reply?.data?.p?.pullRequest ?? undefined;
}

/**
 * Whether a merged PR failed: a merged PR within `windowMs` of this merge reverts it, or a linked issue was reopened
 * after the merge (any time: the window bounds reverts only). false: none found; undefined: none found but a page could not be read.
 */
async function mergedFailure(pr: PrNode, r: PrRef, windowMs: number, gh: GhRunner): Promise<'reverted' | 'reopened' | false | undefined> {
  const merged = Date.parse(pr.mergedAt ?? '');
  const oid = pr.mergeCommit?.oid;
  const reverted = await anyNode(pr.timelineItems ?? {}, (n) => {
    const src = n.source;
    if (src == null || src.state !== 'MERGED') return false;
    const t = Date.parse(src.mergedAt ?? '');
    return t >= merged && t <= merged + windowMs && revertPrTargets(src, r, oid);
  }, async (c) => (await prPage(r, `timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], first: 100${after(c)}) { ${CROSS_REFS} }`, gh))?.timelineItems);
  if (reverted === true) return 'reverted';
  const reopened = await anyNode(pr.closingIssuesReferences ?? {}, (i) => (i.timelineItems?.nodes ?? []).some((e) => Date.parse(e?.createdAt ?? '') >= merged),
    async (c) => (await prPage(r, `closingIssuesReferences(first: 50${after(c)}) { ${ISSUES} }`, gh))?.closingIssuesReferences);
  if (reopened === true) return 'reopened';
  return reverted === undefined || reopened === undefined ? undefined : false;
}

const historyField = (pr: PrNode, windowMs: number, cursor?: string): string => {
  const since = new Date(Date.parse(pr.mergedAt ?? '')).toISOString();
  const until = new Date(Date.parse(pr.mergedAt ?? '') + windowMs).toISOString();
  return `defaultBranchRef { target { ... on Commit { history(first: 100, since: ${JSON.stringify(since)}, until: ${JSON.stringify(until)}${after(cursor)}) { ${PAGE_INFO} nodes { message } } } } }`;
};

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
    const reply = await query(batch.map((r, j) => `r${j}: ${ownerName(r.repoSlug)} { pullRequest(number: ${r.number}) { state mergedAt mergeCommit { oid } timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], first: 100) { ${CROSS_REFS} } closingIssuesReferences(first: 10) { ${ISSUES} } } }`).join('\n'), gh);
    if (reply === undefined) continue;
    // Merged PRs with no revert PR or reopen yet: look for a revert commit on the default branch inside the window.
    const unchecked: { r: (typeof batch)[number]; pr: PrNode; readFailed: boolean }[] = [];
    for (const [j, r] of batch.entries()) {
      const pr = reply.data?.[`r${j}`]?.pullRequest;
      const outcome = STATES[pr?.state ?? ''];
      if (pr == null || outcome === undefined) continue;
      out.set(r.url, { outcome });
      if (outcome !== 'merged' || Number.isNaN(Date.parse(pr.mergedAt ?? ''))) continue;
      const failure = await mergedFailure(pr, r, windowMs, gh);
      if (failure === 'reverted' || failure === 'reopened') out.set(r.url, { outcome, failure });
      else unchecked.push({ r, pr, readFailed: failure === undefined });
    }
    if (unchecked.length === 0) continue;
    const commits = await query(unchecked.map(({ r, pr }, j) => `c${j}: ${ownerName(r.repoSlug)} { ${historyField(pr, windowMs)} }`).join('\n'), gh);
    for (const [j, { r, pr, readFailed }] of unchecked.entries()) {
      const first = commits === undefined ? undefined : (commits.data?.[`c${j}`]?.defaultBranchRef?.target?.history ?? undefined);
      const reverted = await anyNode(first, (n) => revertsPr(n.message ?? '', r, pr.mergeCommit?.oid), async (c) => {
        const page = await query(`p: ${ownerName(r.repoSlug)} { ${historyField(pr, windowMs, c)} }`, gh);
        return page === undefined ? undefined : (page.data?.p?.defaultBranchRef?.target?.history ?? undefined);
      });
      if (reverted === true) out.set(r.url, { outcome: 'merged', failure: 'reverted' });
      else if (reverted === undefined || readFailed) out.set(r.url, { outcome: 'merged', failureUnchecked: true });
    }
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
      ...(state?.failureUnchecked === true ? { failureUnchecked: true as const } : {}),
    };
  });
  const counts: Record<PrOutcome, number> = { merged: 0, closed: 0, open: 0, 'no-pr': 0, unknown: 0 };
  for (const r of rows) counts[r.outcome]++;
  return { window, tasks: rows.length, counts, failed: rows.filter((r) => r.failure !== undefined).length, revertWindowDays, rows };
}

export function formatOutcomes(report: OutcomeReport): string {
  const { counts, tasks } = report;
  const unchecked = report.rows.filter((r) => r.failureUnchecked === true).length;
  const pct = (n: number): string => (tasks === 0 ? '-' : `${((n / tasks) * 100).toFixed(1)}%`);
  const line = (label: string, n: number, def: string): string => `  ${label.padEnd(16)}${String(n).padStart(5)}  ${pct(n).padStart(6)}  ${def}`;
  return [
    `PR outcomes — window: ${report.window}; denominator: ${tasks} task(s) with a run in the window`,
    line('merged', counts.merged, "the task's last PR was merged"),
    line('closed unmerged', counts.closed, "the task's last PR was closed without merging"),
    line('open', counts.open, "the task's last PR is still open"),
    line('failed', report.failed, `merged, then reverted within ${report.revertWindowDays}d or its issue reopened (tasks; also counted in merged)${unchecked > 0 ? `; ${unchecked} merged PR(s) not fully checked (a lookup failed), so a lower bound` : ''}`),
    line('no PR', counts['no-pr'], 'no run of the task recorded a PR url'),
    line('unknown', counts.unknown, "the last PR's state could not be read (not a GitHub PR, deleted, or the query failed)"),
    ...report.rows.map((r) => `  ${oneLine(r.taskId)}  ${r.outcome}${r.failure !== undefined ? ` (${r.failure})` : r.failureUnchecked === true ? ' (failure unchecked)' : ''}${r.prUrl !== undefined ? `  ${oneLine(r.prUrl)}` : ''}`),
    'A task\'s last PR is the prUrl on its most recent run record that has one.',
  ].join('\n');
}
