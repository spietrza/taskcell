import { describe, it, expect } from 'vitest';
import { outcomeReport, formatOutcomes, OUTCOME_BATCH } from './outcomes.js';
import type { MetricRecord } from './stats.js';
import type { GhRunner } from '../tasks/github.js';

const pr = (n: number): string => `https://github.com/o/r/pull/${n}`;
const rec = (taskId: string, ts: string, prUrl?: string): MetricRecord => ({ taskId, ts, ...(prUrl !== undefined ? { prUrl } : {}) }) as MetricRecord;

/** Fake GitHub: answers each aliased GraphQL query from a PR-number -> state table. */
function fakeGh(states: Record<number, string>, calls: string[][] = []): GhRunner {
  return async (args) => {
    calls.push(args);
    const query = args[3] ?? '';
    const data: Record<string, unknown> = {};
    for (const m of query.matchAll(/(r\d+): repository\([^)]*\) \{ pullRequest\(number: (\d+)\)/g)) {
      const state = states[Number(m[2])];
      data[m[1] as string] = { pullRequest: state === undefined ? null : { state } };
    }
    return JSON.stringify({ data });
  };
}

describe('outcomeReport', () => {
  it('uses each task\'s last PR and counts merged, closed, open, no PR and unknown', async () => {
    const records = [
      rec('a', '2026-01-02T00:00:00Z', pr(2)),
      rec('a', '2026-01-01T00:00:00Z', pr(1)),
      { ...rec('revise-o-r-2', '2026-01-03T00:00:00Z', pr(2)), runKind: 'revise' as const },
      rec('pr-review-o-r-3', '2026-01-03T00:00:00Z', pr(3)),
      rec('b', '2026-01-01T00:00:00Z', pr(3)),
      rec('c', '2026-01-01T00:00:00Z', pr(4)),
      rec('d', '2026-01-01T00:00:00Z'),
      rec('e', '2026-01-01T00:00:00Z', pr(99)),
    ];
    const r = await outcomeReport(records, 'all recorded runs', fakeGh({ 1: 'CLOSED', 2: 'MERGED', 3: 'CLOSED', 4: 'OPEN' }));
    expect(r.tasks).toBe(5);
    expect(r.counts).toEqual({ merged: 1, closed: 1, open: 1, 'no-pr': 1, unknown: 1 });
    expect(r.rows.find((x) => x.taskId === 'a')).toEqual({ taskId: 'a', prUrl: pr(2), outcome: 'merged' });
    const text = formatOutcomes(r);
    expect(text).toContain('window: all recorded runs');
    expect(text).toContain('denominator: 5');
    for (const row of r.rows) expect(text).toContain(row.taskId);
  });

  it('reads 500 tasks in batches, not one call per PR', async () => {
    const records = Array.from({ length: 500 }, (_, i) => rec(`t${i}`, '2026-01-01T00:00:00Z', pr(i + 1)));
    const calls: string[][] = [];
    const states = Object.fromEntries(records.map((_, i) => [i + 1, 'MERGED']));
    const r = await outcomeReport(records, 'w', fakeGh(states, calls));
    expect(r.counts.merged).toBe(500);
    expect(OUTCOME_BATCH).toBe(50);
    expect(calls).toHaveLength(10);
  });

  it('marks a batch unknown when the query fails', async () => {
    const r = await outcomeReport([rec('a', '2026-01-01T00:00:00Z', pr(1))], 'w', async () => { throw new Error('boom'); });
    expect(r.counts.unknown).toBe(1);
  });
});
