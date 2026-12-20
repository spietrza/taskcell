import { describe, it, expect } from 'vitest';
import { outcomeSummary, formatOutcomeSummary } from './outcome-summary.js';
import type { OutcomeReport } from './outcomes.js';
import type { MetricRecord } from './stats.js';
import type { InterventionReport } from './intervention-stats.js';

const pr = (n: number): string => `https://github.com/o/r/pull/${n}`;
const report: OutcomeReport = {
  window: 'all recorded runs', tasks: 2,
  counts: { merged: 1, closed: 1, open: 0, 'no-pr': 0, unknown: 0 },
  failed: 0,
  revertWindowDays: 14,
  rows: [{ taskId: 'a', prUrl: pr(1), outcome: 'merged' }, { taskId: 'b', prUrl: pr(2), outcome: 'closed' }],
};
const rec = (o: Partial<MetricRecord>): MetricRecord => ({ costUsd: 0, ...o }) as MetricRecord;

describe('outcomeSummary', () => {
  it('sums cost and counts review runs over merged PRs only', () => {
    const s = outcomeSummary(report, [
      rec({ taskId: 'a', prUrl: pr(1), costUsd: 2, apiEquivalentUsd: 5 }),
      rec({ taskId: 'pr-review-o-r-1', runKind: 'pr-review', ts: 't1', prUrl: pr(1), costUsd: 1 }),
      rec({ taskId: 'b', prUrl: pr(2), costUsd: 100 }),
    ], 4, { merged: 1, verified: 1, rows: [] }, undefined, 1);
    expect(s.cost).toEqual({ prs: 1, actualUsd: 3, apiEquivalentUsd: 5, apiPricedPrs: 0, apiKnown: true });
    expect(s.reviewRuns).toEqual({ prs: 1, runs: 1 });
    expect(s.verified).toEqual({ count: 1, of: 1, read: 1 });
    const text = formatOutcomeSummary(s);
    expect(text).toContain('assigned tasks:         4');
    expect(text).toContain('100.0% (1/1; n=1 merged PRs in the repo)');
    expect(text).toContain('n/a (needs --github-repo <owner/repo>)');
    expect(text).toContain('$3.00 actual');
    expect(text).toContain('API equivalent:         $5.00');
  });

  it('prints a known zero API price as a lower bound, n/a only when no price is known', () => {
    const zero = outcomeSummary(report, [
      rec({ taskId: 'a', prUrl: pr(1), apiEquivalentUsd: 0 }),
      rec({ taskId: 'a', prUrl: pr(1), costUsd: 1 }),
    ], 0);
    expect(zero.cost).toMatchObject({ apiEquivalentUsd: 0, apiPricedPrs: 0, apiKnown: true });
    expect(formatOutcomeSummary(zero)).toContain('API equivalent:         $0.00');
    const none = outcomeSummary(report, [rec({ taskId: 'a', prUrl: pr(1), costUsd: 1 })], 0);
    expect(formatOutcomeSummary(none)).toContain('API equivalent:         n/a');
  });

  it('counts URL spellings of one PR once and keeps records under any spelling', () => {
    const alias: OutcomeReport = { ...report, rows: [
      { taskId: 'a', prUrl: pr(1), outcome: 'merged' },
      { taskId: 'c', prUrl: 'https://github.com/O/R/pull/1', outcome: 'merged' },
    ] };
    const s = outcomeSummary(alias, [
      rec({ taskId: 'a', costUsd: 2 }),
      rec({ taskId: 'c', prUrl: 'https://github.com/O/r/pull/1/files', costUsd: 4 }),
      rec({ taskId: 'pr-review-o-r-1', runKind: 'pr-review', ts: 't1', prUrl: 'https://github.com/o/R/pull/1' }),
    ], 0);
    expect(s.merged).toBe(1);
    expect(s.cost).toMatchObject({ prs: 1, actualUsd: 6 });
    expect(s.reviewRuns).toEqual({ prs: 1, runs: 1 });
    const text = formatOutcomeSummary(s);
    expect(text).toContain('$6.00 actual');
    expect(text).toContain('review runs per PR:     1.00');
  });
});

describe('outcomeSummary GitHub rates', () => {
  it('keeps confirmed merges GitHub could not read in the denominator', () => {
    const interventions = { mergedPrs: 1, classified: 1, autonomous: 1 } as InterventionReport;
    const s = outcomeSummary(report, [], 0, { merged: 1, verified: 1, rows: [] }, interventions, 2);
    const text = formatOutcomeSummary(s);
    expect(text).toContain('50.0% (1/2; n=2 merged PRs in the repo; 1 unread on GitHub, counted as not; a lower bound)');
    expect(text).toContain('50.0% (1/2; n=2 merged PRs in the repo, 1 classified; 1 unread on GitHub, counted as not; a lower bound)');
  });
});

describe('outcomeSummary failed', () => {
  it('counts distinct failed PRs, not task rows', () => {
    const r: OutcomeReport = { ...report, failed: 2, rows: [{ taskId: 'a', prUrl: pr(1), outcome: 'merged', failure: 'reverted' }, { taskId: 'b', prUrl: pr(1), outcome: 'merged', failure: 'reverted' }] };
    const s = outcomeSummary(r, [], 0);
    expect(s.merged).toBe(1);
    expect(s.failed).toBe(1);
  });

  it('flags merged PRs whose failure lookup failed as a lower bound', () => {
    const s = outcomeSummary({ ...report, rows: [{ taskId: 'a', prUrl: pr(1), outcome: 'merged', failureUnchecked: true }] }, [], 0);
    expect(s.failedUnchecked).toBe(1);
    expect(formatOutcomeSummary(s)).toContain('1 not fully checked (a lookup failed), so a lower bound');
  });
});
