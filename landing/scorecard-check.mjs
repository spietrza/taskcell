// Checks gen-scorecard.mjs: counts are this repo's only, only repo PR links are kept, unmeasured metrics stay null.
import assert from 'node:assert/strict';
import { buildScorecard } from './gen-scorecard.mjs';

const pr = (n) => `https://github.com/spietrza/taskcell/pull/${n}`;
const mixed = buildScorecard({
  rows: [
    { taskId: 'a', prUrl: pr(5), outcome: 'merged', failure: 'reverted' },
    { taskId: 'b', prUrl: 'https://github.com/secret/private/pull/9', outcome: 'merged' },
    { taskId: 'c', prUrl: pr(7), outcome: 'open' },
  ],
  summary: { assigned: 4, merged: 2, failed: 1, failedUnchecked: 0, verified: { count: 1, of: 1, read: 1 }, autonomous: { count: 1, of: 1, read: 0, classified: 0 }, reviewRuns: { prs: 2, runs: 3 } },
}, new Date('2026-12-01T00:00:00Z'));
// A private repository's run: its merge is not counted, and the unsplit assigned and review-run totals are not published.
assert.deepEqual(mixed.metrics, { assigned: null, merged: 1, verifiedRate: 1, autonomousRate: null, revertRate: 1, reviewRunsPerPr: null });
assert.deepEqual(mixed.pullRequests, [{ number: 5, url: pr(5) }]);

const own = buildScorecard({
  rows: [
    { taskId: 'a', prUrl: pr(5), outcome: 'merged' },
    { taskId: 'b', prUrl: pr(6), outcome: 'merged' },
    { taskId: 'c', outcome: 'no-pr' },
  ],
  summary: { assigned: 3, merged: 2, failed: 0, failedUnchecked: 0, verified: { count: 1, of: 2, read: 2 }, autonomous: { count: 1, of: 2, read: 2, classified: 1 }, reviewRuns: { prs: 2, runs: 3 } },
});
// Every PR read but one unclassified: the autonomous rate is a lower bound, so not published.
assert.deepEqual(own.metrics, { assigned: null, merged: 2, verifiedRate: 0.5, autonomousRate: null, revertRate: 0, reviewRunsPerPr: 1.5 });
assert.equal(buildScorecard({}).metrics.merged, null);

// An assignment with no outcome row (stopped before any run) may be another repository's: assigned is never published.
const ownRows = [{ taskId: 'a', prUrl: pr(5), outcome: 'merged' }];
const ownSummary = { assigned: 5, merged: 1, failed: 0, failedUnchecked: 0, verified: { count: 1, of: 1, read: 1 }, autonomous: { count: 1, of: 1, read: 1, classified: 1 }, reviewRuns: { prs: 1, runs: 1 } };
assert.deepEqual(buildScorecard({ rows: ownRows, summary: ownSummary }).metrics, { assigned: null, merged: 1, verifiedRate: 1, autonomousRate: 1, revertRate: 0, reviewRunsPerPr: 1 });

// A partial lookup failure: one PR unread, so merges, rates and the revert rate are not published, only the confirmed links.
const unreadMetrics = { assigned: null, merged: null, verifiedRate: null, autonomousRate: null, revertRate: null, reviewRunsPerPr: null };
const partial = buildScorecard({ rows: [...ownRows, { taskId: 'b', prUrl: pr(6), outcome: 'unknown' }], summary: ownSummary });
assert.deepEqual(partial.metrics, unreadMetrics);
assert.deepEqual(partial.pullRequests, [{ number: 5, url: pr(5) }]);
// A total lookup failure: no merge is confirmed, and zero merges is not published.
const total = buildScorecard({ rows: [{ taskId: 'a', prUrl: pr(5), outcome: 'unknown' }, { taskId: 'b', prUrl: pr(6), outcome: 'unknown' }], summary: { ...ownSummary, merged: 0, verified: { count: 0, of: 0, read: 0 }, autonomous: { count: 0, of: 0, read: 0, classified: 0 }, reviewRuns: { prs: 0, runs: 0 } } });
assert.deepEqual(total.metrics, unreadMetrics);
assert.deepEqual(total.pullRequests, []);
console.log('scorecard ok');
