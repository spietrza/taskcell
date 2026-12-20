/** `stats --outcomes` factory summary: assigned, merged, verified and autonomous merge rates, cost and review runs per merged PR. */
import type { MetricRecord } from './stats.js';
import type { OutcomeReport } from './outcomes.js';
import type { VerifiedMergeReport } from './verified-merges.js';
import type { InterventionReport } from './intervention-stats.js';
import { parsePrUrl } from './lead-time-github.js';

export interface OutcomeSummary {
  window: string;
  /** `assigned` events in the window. */
  assigned: number;
  /** Distinct merged PRs (last PR of a task with a run in the window). */
  merged: number;
  /** Distinct merged PRs later reverted within the revert window or whose issue was reopened: failed outcomes. */
  failed: number;
  /** Distinct merged PRs whose revert/reopen lookup failed and showed no failure: `failed` is a lower bound when > 0. */
  failedUnchecked: number;
  /** Absent without --github-repo. `of` = merged PRs of that repo the rate is over; `read` = those GitHub returned. */
  verified?: { count: number; of: number; read: number };
  autonomous?: { count: number; of: number; read: number; classified: number };
  /** Reported cost over every recorded run of the merged PRs; `prs` = merged PRs. `apiEquivalentUsd` sums every known API price. */
  cost: { prs: number; actualUsd: number; apiEquivalentUsd: number; apiPricedPrs: number; apiKnown: boolean };
  reviewRuns: { prs: number; runs: number };
}

/** A record's actual and known API-priced cost, as `aggregateMetrics` reads them: per-model shares when folded, else the line itself (an estimate stands in for a missing API price). */
function recordCost(r: MetricRecord): { actual: number; api: number; priced: boolean; known: boolean } {
  const parts = r.modelCosts ?? [{ costUsd: r.costKind === 'subscription' ? 0 : r.costUsd, apiEquivalentUsd: r.apiEquivalentUsd ?? r.estCostUsd }];
  return {
    actual: parts.reduce((s, p) => s + p.costUsd, 0),
    api: parts.reduce((s, p) => s + (p.apiEquivalentUsd ?? 0), 0),
    priced: parts.every((p) => p.apiEquivalentUsd !== undefined),
    known: parts.some((p) => p.apiEquivalentUsd !== undefined),
  };
}

/** One key per PR across URL spellings (repo casing, trailing path): lowercased `owner/repo#n`; the raw URL when not a GitHub PR URL. */
function prKey(url: string): string {
  const ref = parsePrUrl(url);
  return ref === undefined ? url : `${ref.repoSlug.toLowerCase()}#${ref.number}`;
}

/** `repoMerged`: merged PRs (of `merged`) in the --github-repo repository, the denominator of both GitHub rates. */
export function outcomeSummary(
  report: OutcomeReport,
  records: readonly MetricRecord[],
  assigned: number,
  verified?: VerifiedMergeReport,
  interventions?: InterventionReport,
  repoMerged = 0,
): OutcomeSummary {
  const merged = report.rows.filter((r) => r.outcome === 'merged');
  const urls = new Set(merged.flatMap((r) => (r.prUrl !== undefined ? [prKey(r.prUrl)] : [])));
  // A record belongs to a merged PR by its own prUrl; one with no prUrl by its task's merged last PR.
  const taskPr = new Map(merged.flatMap((r) => (r.prUrl !== undefined ? [[r.taskId, r.prUrl] as const] : [])));
  const byPr = new Map<string, MetricRecord[]>();
  for (const r of records) {
    const raw = r.prUrl ?? taskPr.get(r.taskId);
    const url = raw === undefined ? undefined : prKey(raw);
    if (url === undefined || !urls.has(url)) continue;
    const bucket = byPr.get(url);
    if (bucket === undefined) byPr.set(url, [r]);
    else bucket.push(r);
  }
  let actualUsd = 0;
  let apiEquivalentUsd = 0;
  let apiPricedPrs = 0;
  let apiKnown = false;
  let runs = 0;
  for (const rs of byPr.values()) {
    const costs = rs.map(recordCost);
    actualUsd += costs.reduce((s, c) => s + c.actual, 0);
    apiEquivalentUsd += costs.reduce((s, c) => s + c.api, 0);
    if (costs.every((c) => c.priced)) apiPricedPrs++;
    if (costs.some((c) => c.known)) apiKnown = true;
    runs += new Set(rs.filter((r) => r.runKind === 'pr-review').map((r) => `${r.taskId}@${r.ts ?? ''}`)).size;
  }
  return {
    window: report.window,
    assigned,
    merged: urls.size,
    failedUnchecked: new Set(merged.flatMap((r) => (r.failureUnchecked === true && r.prUrl !== undefined ? [prKey(r.prUrl)] : []))).size,
    failed: new Set(merged.flatMap((r) => (r.failure !== undefined && r.prUrl !== undefined ? [prKey(r.prUrl)] : []))).size,
    ...(verified !== undefined ? { verified: { count: verified.verified, of: repoMerged, read: verified.merged } } : {}),
    ...(interventions !== undefined ? { autonomous: { count: interventions.autonomous, of: repoMerged, read: interventions.mergedPrs, classified: interventions.classified } } : {}),
    cost: { prs: urls.size, actualUsd, apiEquivalentUsd, apiPricedPrs, apiKnown },
    reviewRuns: { prs: urls.size, runs },
  };
}

export function formatOutcomeSummary(s: OutcomeSummary): string {
  const pct = (count: number, of: number): string => (of === 0 ? '-' : `${((count / of) * 100).toFixed(1)}%`);
  const per = (total: number, n: number): string => (n === 0 ? '-' : (total / n).toFixed(2));
  const unread = (read: number, of: number): string => (read < of ? `; ${of - read} unread on GitHub, counted as not` : '');
  const needRepo = 'n/a (needs --github-repo <owner/repo>)';
  const v = s.verified;
  const a = s.autonomous;
  const apiLine = !s.cost.apiKnown ? 'n/a' : `$${per(s.cost.apiEquivalentUsd, s.cost.prs)}`;
  return [
    `FACTORY OUTCOME SUMMARY — window: ${s.window}`,
    `  assigned tasks:         ${s.assigned}  (n=${s.assigned}; \`assigned\` events in the window)`,
    `  merged:                 ${s.merged}  (n=${s.merged} distinct PRs; the last PR of each task with a run in the window, merged on GitHub)`,
    `  failed after merge:     ${s.failed}  (n=${s.merged} merged PRs; distinct PRs reverted within the revert window or whose issue was reopened${s.failedUnchecked > 0 ? `; ${s.failedUnchecked} not fully checked (a lookup failed), so a lower bound` : ''})`,
    `  verified merge rate:    ${v === undefined ? needRepo : `${pct(v.count, v.of)} (${v.count}/${v.of}; n=${v.of} merged PRs in the repo${unread(v.read, v.of)}${v.read < v.of ? '; a lower bound' : ''})`}`,
    '    definition: merged PRs whose last published review verdict was clean on the merged head, or on a head that differs only by base-branch merges that resolve without a content merge.',
    `  autonomous merge rate:  ${a === undefined ? needRepo : `${pct(a.count, a.of)} (${a.count}/${a.of}; n=${a.of} merged PRs in the repo, ${a.classified} classified${unread(a.read, a.of)}${a.classified < a.of ? '; a lower bound' : ''})`}`,
    '    definition: merged PRs with complete evidence (every commit pusher known, history not truncated) and no human commit, trigger label or issue edit between assignment and merge.',
    `  cost per merged PR:     $${per(s.cost.actualUsd, s.cost.prs)} actual  (n=${s.cost.prs} merged PRs; reported cost of all recorded runs of those PRs (implement, revise, review), regardless of the window)`,
    `  API equivalent:         ${apiLine}  (n=${s.cost.prs} merged PRs, ${s.cost.apiPricedPrs} fully priced; known prices summed, unpriced runs count 0, so a lower bound when fewer; n/a when no price is known)`,
    `  review runs per PR:     ${per(s.reviewRuns.runs, s.reviewRuns.prs)}  (n=${s.reviewRuns.prs} merged PRs; ${s.reviewRuns.runs} pr-review runs on them, regardless of the window)`,
  ].join('\n');
}
