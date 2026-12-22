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
assert.deepEqual(own.metrics, { assigned: 3, merged: 2, verifiedRate: 0.5, autonomousRate: null, revertRate: 0, reviewRunsPerPr: 1.5 });
assert.equal(buildScorecard({}).metrics.merged, null);
console.log('scorecard ok');
