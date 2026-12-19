/** `stats --outcomes` factory summary: assigned, merged, verified and autonomous merge rates, cost and review runs per merged PR. */
import type { MetricRecord } from './stats.js';
import type { OutcomeReport } from './outcomes.js';
import type { VerifiedMergeReport } from './verified-merges.js';
import type { InterventionReport } from './intervention-stats.js';

export interface OutcomeSummary {
  window: string;
  /** `assigned` events in the window. */
  assigned: number;
  /** Distinct merged PRs (last PR of a task with a run in the window). */
  merged: number;
  /** Absent without --github-repo. `of` = merged PRs the rate is over. */
  verified?: { count: number; of: number };
  autonomous?: { count: number; of: number; classified: number };
  /** Reported cost over every recorded run of the merged PRs; `prs` = merged PRs. */
  cost: { prs: number; actualUsd: number; apiEquivalentUsd: number; apiPricedPrs: number };
  reviewRuns: { prs: number; runs: number };
}

/** A record's actual and API-priced cost, as `aggregateMetrics` reads them: per-model shares when folded, else the line itself (an estimate stands in for a missing API price). */
function recordCost(r: MetricRecord): { actual: number; api: number | undefined } {
  const parts = r.modelCosts ?? [{ costUsd: r.costKind === 'subscription' ? 0 : r.costUsd, apiEquivalentUsd: r.apiEquivalentUsd ?? r.estCostUsd }];
  return {
    actual: parts.reduce((s, p) => s + p.costUsd, 0),
    api: parts.some((p) => p.apiEquivalentUsd === undefined) ? undefined : parts.reduce((s, p) => s + (p.apiEquivalentUsd ?? 0), 0),
  };
}

export function outcomeSummary(
  report: OutcomeReport,
  records: readonly MetricRecord[],
  assigned: number,
  verified?: VerifiedMergeReport,
  interventions?: InterventionReport,
): OutcomeSummary {
  const merged = report.rows.filter((r) => r.outcome === 'merged');
  const urls = new Set(merged.flatMap((r) => (r.prUrl !== undefined ? [r.prUrl] : [])));
  // A record belongs to a merged PR by its own prUrl; one with no prUrl by its task's merged last PR.
  const taskPr = new Map(merged.flatMap((r) => (r.prUrl !== undefined ? [[r.taskId, r.prUrl] as const] : [])));
  const byPr = new Map<string, MetricRecord[]>();
  for (const r of records) {
    const url = r.prUrl ?? taskPr.get(r.taskId);
    if (url === undefined || !urls.has(url)) continue;
    byPr.set(url, [...(byPr.get(url) ?? []), r]);
  }
  let actualUsd = 0;
  let apiEquivalentUsd = 0;
  let apiPricedPrs = 0;
  let runs = 0;
  for (const rs of byPr.values()) {
    const costs = rs.map(recordCost);
    actualUsd += costs.reduce((s, c) => s + c.actual, 0);
    apiEquivalentUsd += costs.reduce((s, c) => s + (c.api ?? 0), 0);
    if (costs.length > 0 && costs.every((c) => c.api !== undefined)) apiPricedPrs++;
    runs += new Set(rs.filter((r) => r.runKind === 'pr-review').map((r) => `${r.taskId}@${r.ts ?? ''}`)).size;
  }
  return {
    window: report.window,
    assigned,
    merged: urls.size,
    ...(verified !== undefined ? { verified: { count: verified.verified, of: verified.merged } } : {}),
    ...(interventions !== undefined ? { autonomous: { count: interventions.autonomous, of: interventions.mergedPrs, classified: interventions.classified } } : {}),
    cost: { prs: urls.size, actualUsd, apiEquivalentUsd, apiPricedPrs },
    reviewRuns: { prs: urls.size, runs },
  };
}

export function formatOutcomeSummary(s: OutcomeSummary): string {
  const pct = (count: number, of: number): string => (of === 0 ? '-' : `${((count / of) * 100).toFixed(1)}%`);
  const per = (total: number, n: number): string => (n === 0 ? '-' : (total / n).toFixed(2));
  const needRepo = 'n/a (needs --github-repo <owner/repo>)';
  const v = s.verified;
  const a = s.autonomous;
  const apiLine = s.cost.apiPricedPrs === 0 ? 'n/a' : `$${per(s.cost.apiEquivalentUsd, s.cost.prs)}`;
  return [
    `FACTORY OUTCOME SUMMARY — window: ${s.window}`,
    `  assigned tasks:         ${s.assigned}  (n=${s.assigned}; \`assigned\` events in the window)`,
    `  merged:                 ${s.merged}  (n=${s.merged} distinct PRs; the last PR of each task with a run in the window, merged on GitHub)`,
    `  verified merge rate:    ${v === undefined ? needRepo : `${pct(v.count, v.of)} (${v.count}/${v.of}; n=${v.of} merged PRs)`}`,
    '    definition: merged PRs whose last published review verdict was clean on the merged head, or on a head that differs only by base-branch merges that resolve without a content merge.',
    `  autonomous merge rate:  ${a === undefined ? needRepo : `${pct(a.count, a.of)} (${a.count}/${a.of}; n=${a.of} merged PRs, ${a.classified} classified${a.classified < a.of ? '; a lower bound' : ''})`}`,
    '    definition: merged PRs with complete evidence (every commit pusher known, history not truncated) and no human commit, trigger label or issue edit between assignment and merge.',
    `  cost per merged PR:     $${per(s.cost.actualUsd, s.cost.prs)} actual  (n=${s.cost.prs} merged PRs; reported cost of all recorded runs of those PRs (implement, revise, review), regardless of the window)`,
    `  API equivalent:         ${apiLine}  (n=${s.cost.prs} merged PRs, ${s.cost.apiPricedPrs} fully priced; unpriced runs count 0, so a lower bound when fewer; n/a when none)`,
    `  review runs per PR:     ${per(s.reviewRuns.runs, s.reviewRuns.prs)}  (n=${s.reviewRuns.prs} merged PRs; ${s.reviewRuns.runs} pr-review runs on them, regardless of the window)`,
  ].join('\n');
}
