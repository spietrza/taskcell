// A project's CI factory runs, read from its metrics branch (`taskcell metrics push`; the data
// `taskcell stats --branch` reads). Cached per repository; never a model call.
import { readBranchMetrics, METRICS_BRANCH_DEFAULT } from '../core/metrics-branch.js';
import { httpsUrl } from '../core/links.js';
import { parseTiming } from '../core/run-trace.js';
import { isReviewStage } from '../core/primary-failure.js';
import { aggregateMetrics, costReported, modelKey, parseJsonlLines, parseMetrics, stageKey, type Bucket, type MetricRecord } from '../core/stats.js';
import type { CostBreakdown, CostPeriod, CostRow, RunSummary } from '../wire.js';

/** A `git fetch` per Home/Runs refresh would be slow: the branch is re-read at most this often. */
const TTL_MS = 60_000;
/** The metrics-branch `git fetch` can hang (a slow or unreachable remote): a board listing waits at most this long for it. */
export const CI_READ_TIMEOUT_MS = 10_000;
/** A metrics read that failed (timed out, fetch error) is kept this long: short, so the next refresh retries soon, but long enough not to queue a fetch per poll. */
const FAILED_TTL_MS = 5_000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const NO_BRANCH_HINT = 'Run `taskcell metrics push` from your CI workflow (it writes the taskcell-metrics branch) and CI runs will show up here.';

interface CiRecord {
  record: MetricRecord;
  /**
   * The line carries a real cost. Taskcell stamps `costUnknown` when the agent reported none (`costUsd`
   * still reads 0) and `costKind` when it did; an older, unstamped line with `costUsd: 0` reads as
   * unknown too, since that writer wrote 0 for "no cost reported".
   */
  costKnown: boolean;
  costKind?: 'estimated' | 'billed';
}

interface CacheEntry {
  at: number;
  read: Promise<CiRecord[] | undefined>;
  failed?: true;
}
const cache = new Map<string, CacheEntry>();

export function clearCiMetricsCache(): void {
  cache.clear();
}

function parseCiRecords(text: string): CiRecord[] {
  return parseJsonlLines(text).flatMap((line) => {
    const [record] = parseMetrics(JSON.stringify(line));
    if (record === undefined) return [];
    return [{
      record,
      costKnown: costReported(line),
      ...(line.costKind === 'billed' || line.costKind === 'estimated' ? { costKind: line.costKind } : {}),
    }];
  });
}

/** The branch's run_complete records; undefined when the repo has no metrics branch (or it holds none). */
export async function readCiRecords(
  repoPath: string,
  now: number = Date.now(),
  readText: (repoPath: string, signal: AbortSignal) => Promise<string> = (path, signal) => readBranchMetrics(path, { signal }),
  timeoutMs: number = CI_READ_TIMEOUT_MS,
): Promise<CiRecord[] | undefined> {
  const hit = cache.get(repoPath);
  if (hit !== undefined && now - hit.at < (hit.failed ? FAILED_TTL_MS : TTL_MS)) return hit.read;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<string>((_, reject) => {
    // Kill the fetch with the wait: a hung child would keep the tip lock and queue (then time out) every later read.
    timer = setTimeout(() => {
      const err = new Error('metrics branch fetch timed out');
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });
  const entry: CacheEntry = { at: now, read: Promise.resolve(undefined) };
  // A failure is cached apart from "no metrics branch" (an empty read), and for less time.
  entry.read = Promise.race([readText(repoPath, controller.signal), timeout]).finally(() => clearTimeout(timer)).then(
    (text) => (text === '' ? undefined : parseCiRecords(text)),
    () => {
      entry.failed = true;
      return undefined;
    },
  );
  cache.set(repoPath, entry);
  return entry.read;
}

const isPrReviewStage = (stage: string | undefined): boolean => stage === 'pr-review' || stage === 'pr-review-retry';

/** One run's identity: task id plus its timestamp, normalised to ISO so a local record and its metrics line match. */
const runKey = (taskId: string, ts: string | undefined): string => {
  const ms = ts === undefined ? NaN : Date.parse(ts);
  return `${taskId}\0${Number.isNaN(ms) ? (ts ?? '') : new Date(ms).toISOString()}`;
};

/**
 * One summary per run on the branch; its cost is unknown when no record of it carries one. A run is a task, except
 * that every `review-pr` of a PR reuses one task id: its records (one run's share a timestamp) split by timestamp too.
 */
export function ciRunSummaries(records: ReadonlyArray<CiRecord>): RunSummary[] {
  const byRun = new Map<string, { taskId: string; rs: CiRecord[] }>();
  for (const r of records) {
    const { taskId, stage, ts } = r.record;
    const key = isPrReviewStage(stage) ? runKey(taskId, ts) : taskId;
    const group = byRun.get(key);
    if (group === undefined) byRun.set(key, { taskId, rs: [r] });
    else group.rs.push(r);
  }
  return [...byRun.values()].map(({ taskId, rs }) => {
    const stamps = rs.flatMap((r) => (r.record.ts !== undefined ? [r.record.ts] : [])).sort();
    // Branch data is never trusted to be a link: only an https URL reaches the UI, as for local records.
    const prUrl = httpsUrl(rs.find((r) => r.record.prUrl !== undefined)?.record.prUrl);
    const known = rs.some((r) => r.costKnown);
    // parseMetrics keeps an estimate only on a line without a reported cost.
    const estCost = rs.reduce((n, r) => n + (r.record.estCostUsd ?? 0), 0);
    // A zero-token line (a provider-limit stop) has nothing to price, so it is not "unpriced".
    const estPartial = (estCost > 0 || known)
      && rs.some((r) => !r.costKnown && r.record.estCostUsd === undefined && r.record.inputTokens + r.record.outputTokens > 0);
    const failed = rs.filter((r) => r.record.exitReason !== undefined && r.record.exitReason !== 'completed');
    const providerLimit = failed.length > 0 && failed.every((r) => r.record.stoppedBy === 'provider-limit');
    const fellBack = rs.find((r) => isReviewStage(r.record.stage) && r.record.primaryFailed !== undefined)?.record;
    // Read from the metric line: the CI run has no local record for the run detail to open.
    const stageTiming = rs.flatMap(({ record: m }) => (m.stage !== undefined && (m.modelMs !== undefined || m.toolMs !== undefined)
      ? [{ stage: m.stage, ...parseTiming(m) }]
      : []));
    return {
      taskId,
      timestamp: stamps[stamps.length - 1] ?? new Date(0).toISOString(),
      stages: [...new Set(rs.flatMap((r) => (r.record.stage !== undefined ? [r.record.stage] : [])))],
      totalCostUsd: rs.reduce((n, r) => n + r.record.costUsd, 0),
      ...(estCost > 0 ? { estCostUsd: estCost } : {}),
      ...(estPartial ? { estPartial: true as const } : {}),
      anyFailed: failed.length > 0,
      ...(providerLimit ? { stoppedBy: 'provider-limit' as const } : {}),
      ...(prUrl !== undefined ? { prUrl } : {}),
      ...(stageTiming.length > 0 ? { stageTiming } : {}),
      ...(fellBack?.primaryFailed !== undefined ? { reviewFallback: { provider: fellBack.primaryAuthRefused ?? fellBack.primaryFailed, auth: fellBack.primaryAuthRefused !== undefined } } : {}),
      source: 'ci' as const,
      ...(known ? {} : { costUnknown: true as const }),
    };
  });
}

/**
 * The repo's local run summaries plus the CI runs only the metrics branch knows. A run present in
 * both is the local record (the same run is never counted twice). A `review-pr` run is matched by
 * task id and timestamp, as every review of a PR reuses one task id; any other run by task id alone.
 */
export async function withCiRuns(repoPath: string, local: RunSummary[]): Promise<RunSummary[]> {
  const records = await readCiRecords(repoPath);
  if (records === undefined) return local;
  const localTasks = new Set(local.map((r) => r.taskId));
  const localRuns = new Set(local.map((r) => runKey(r.taskId, r.timestamp)));
  const ci = ciRunSummaries(records).filter((r) =>
    r.stages.some(isPrReviewStage) ? !localRuns.has(runKey(r.taskId, r.timestamp)) : !localTasks.has(r.taskId));
  return ci.length === 0 ? local : [...local, ...ci].sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
}

const rows = (report: Array<{ key: string } & Bucket>, unknown: Map<string, number>): CostRow[] =>
  report.map((b) => {
    const unknownEntries = unknown.get(b.key) ?? 0;
    return { key: b.key, entries: b.entries, costUsd: b.costUsd, unknownEntries, ...est(b, unknownEntries) };
  });

/** A bucket's estimate for the wire; `estPartial` when some of its entries without a reported cost have no estimate either. */
const est = (b: Bucket, unknownEntries: number): { estCostUsd?: number; estPartial?: true } =>
  b.estCostUsd > 0 ? { estCostUsd: b.estCostUsd, ...(b.estEntries < unknownEntries ? { estPartial: true as const } : {}) } : {};

/** The cost breakdown by model and stage for a period; the rows are `taskcell stats --branch`'s buckets. */
export async function costBreakdown(repoPath: string, period: CostPeriod, now: number = Date.now()): Promise<CostBreakdown> {
  const all = await readCiRecords(repoPath, now);
  const base = { branch: METRICS_BRANCH_DEFAULT, period };
  if (all === undefined) {
    return { ...base, status: 'no-branch', hint: NO_BRANCH_HINT, costKind: 'unknown', runs: 0, totalCostUsd: 0, unknownEntries: 0, byModel: [], byStage: [] };
  }
  const since = period === 'all' ? undefined : now - (period === '7d' ? 7 : 30) * DAY_MS;
  // A record without a timestamp cannot be placed in a window: it counts only under "all".
  const inPeriod = since === undefined ? all : all.filter((r) => r.record.ts !== undefined && Date.parse(r.record.ts) >= since);
  const report = aggregateMetrics(inPeriod.map((r) => r.record));
  const unknownBy = (key: (r: MetricRecord) => string): Map<string, number> => {
    const m = new Map<string, number>();
    for (const r of inPeriod) {
      if (r.costKnown) continue;
      const k = key(r.record);
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  };
  const costed = inPeriod.filter((r) => r.costKnown);
  const kinds = new Set(costed.map((r) => r.costKind ?? 'estimated'));
  const costKind = costed.length === 0 ? 'unknown' : kinds.size > 1 ? 'mixed' : kinds.has('billed') ? 'billed' : 'estimated';
  return {
    ...base,
    status: 'ok',
    costKind,
    runs: report.byTask.length,
    totalCostUsd: report.total.costUsd,
    unknownEntries: inPeriod.length - costed.length,
    ...(report.total.estCostUsd > 0 ? { totalEstCostUsd: report.total.estCostUsd } : {}),
    ...(est(report.total, inPeriod.length - costed.length).estPartial === true ? { estPartial: true as const } : {}),
    byModel: rows(report.byModel, unknownBy(modelKey)),
    byStage: rows(report.byStage, unknownBy(stageKey)),
  };
}
