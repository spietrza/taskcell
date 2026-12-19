import { describe, it, expect } from 'vitest';
import { outcomeSummary, formatOutcomeSummary } from './outcome-summary.js';
import type { OutcomeReport } from './outcomes.js';
import type { MetricRecord } from './stats.js';

const pr = (n: number): string => `https://github.com/o/r/pull/${n}`;
const report: OutcomeReport = {
  window: 'all recorded runs', tasks: 2,
  counts: { merged: 1, closed: 1, open: 0, 'no-pr': 0, unknown: 0 },
  rows: [{ taskId: 'a', prUrl: pr(1), outcome: 'merged' }, { taskId: 'b', prUrl: pr(2), outcome: 'closed' }],
};
const rec = (o: Partial<MetricRecord>): MetricRecord => ({ costUsd: 0, ...o }) as MetricRecord;

describe('outcomeSummary', () => {
  it('sums cost and counts review runs over merged PRs only', () => {
    const s = outcomeSummary(report, [
      rec({ taskId: 'a', prUrl: pr(1), costUsd: 2, apiEquivalentUsd: 5 }),
      rec({ taskId: 'pr-review-o-r-1', runKind: 'pr-review', ts: 't1', prUrl: pr(1), costUsd: 1 }),
      rec({ taskId: 'b', prUrl: pr(2), costUsd: 100 }),
    ], 4, { merged: 1, verified: 1, rows: [] });
    expect(s.cost).toEqual({ prs: 1, actualUsd: 3, apiEquivalentUsd: 5, apiPricedPrs: 0 });
    expect(s.reviewRuns).toEqual({ prs: 1, runs: 1 });
    expect(s.verified).toEqual({ count: 1, of: 1 });
    const text = formatOutcomeSummary(s);
    expect(text).toContain('assigned tasks:         4');
    expect(text).toContain('100.0% (1/1; n=1 merged PRs)');
    expect(text).toContain('n/a (needs --github-repo <owner/repo>)');
    expect(text).toContain('$3.00 actual');
  });
});
