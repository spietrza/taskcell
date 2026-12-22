// Checks gen-scorecard.mjs: counts come from the outcome summary, only repo PR links are kept, unmeasured metrics stay null.
import assert from 'node:assert/strict';
import { buildScorecard } from './gen-scorecard.mjs';

const r = buildScorecard({
  rows: [
    { taskId: 'a', prUrl: 'https://github.com/spietrza/taskcell/pull/5', outcome: 'merged' },
    { taskId: 'b', prUrl: 'https://github.com/secret/private/pull/9', outcome: 'merged' },
    { taskId: 'c', prUrl: 'https://github.com/spietrza/taskcell/pull/7', outcome: 'open' },
  ],
  summary: { assigned: 4, merged: 2, failed: 1, failedUnchecked: 0, verified: { count: 1, of: 2, read: 2 }, autonomous: { count: 1, of: 2, read: 1, classified: 1 } },
}, new Date('2026-12-01T00:00:00Z'));
assert.deepEqual(r.metrics, { assigned: 4, merged: 2, verifiedRate: 0.5, autonomousRate: null, revertRate: 0.5 });
assert.deepEqual(r.pullRequests, [{ number: 5, url: 'https://github.com/spietrza/taskcell/pull/5' }]);
assert.equal(buildScorecard({}).metrics.merged, null);
console.log('scorecard ok');
