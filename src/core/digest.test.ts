import { describe, it, expect } from 'vitest';
import { buildDigest, formatDigest, formatAge, type DigestPr } from './digest.js';
import { parseMetrics } from './stats.js';

const NOW = Date.parse('2026-12-17T07:00:00Z');
const H = 3_600_000;
const iso = (hoursAgo: number): string => new Date(NOW - hoursAgo * H).toISOString();
const line = (o: Record<string, unknown>): string => JSON.stringify({ evt: 'run_complete', costKind: 'billed', inputTokens: 1, outputTokens: 1, ...o });

const metrics = parseMetrics([
  line({ taskId: 't1', ts: iso(2), stage: 'implement', costUsd: 1.5, exitReason: 'completed' }),
  line({ taskId: 't1', ts: iso(1), stage: 'review', costUsd: 0.25, exitReason: 'completed' }),
  line({ taskId: 't2', ts: iso(3), stage: 'implement', costUsd: 2, exitReason: 'timeout', prUrl: 'https://github.com/o/r/pull/9' }),
  line({ taskId: 't2', ts: iso(4), stage: 'implement', costUsd: 1, exitReason: 'timeout' }),
  line({ taskId: 'old', ts: iso(30), stage: 'implement', costUsd: 9, exitReason: 'error' }),
].join('\n'));

const pr = (number: number, labels: string[], extra: Partial<DigestPr> = {}): DigestPr => ({ number, title: `pr ${number}`, url: `https://github.com/o/r/pull/${number}`, labels, ...extra });

describe('buildDigest', () => {
  const merged = [pr(1, [], { mergedAt: iso(5) }), pr(2, [], { mergedAt: iso(40) }), pr(3, [], { mergedAt: iso(1) })];
  const open = [
    pr(10, ['taskcell:needs-human-review'], { createdAt: iso(2) }),
    pr(11, ['taskcell:needs-human-review'], { createdAt: iso(1), parkedAt: iso(14) }),
    pr(12, ['taskcell:needs-human-review'], { createdAt: iso(20), parkedAt: iso(13) }),
    pr(13, ['taskcell:revising']),
    pr(14, ['needs revision']),
    pr(15, []),
    // Opened 40h ago, label time unknown: the wait is only an upper bound, so it is not stale and goes after confirmed waits.
    pr(16, ['taskcell:needs-human-review'], { createdAt: iso(40) }),
  ];
  const d = buildDigest(metrics, merged, open, NOW);

  it('keeps only the last 24h of merges, newest first', () => {
    expect(d.merged.map((p) => p.number)).toEqual([3, 1]);
  });

  it('lists confirmed stale PRs first, longest wait first, then unknown label ages after confirmed ones', () => {
    expect(d.parked.map((p) => [p.number, p.stale])).toEqual([[11, true], [12, true], [16, false], [10, false]]);
    expect(d.parked.find((p) => p.number === 16)?.approximate).toBe(true);
    expect(d.parked[0]?.waitingMs).toBe(14 * H);
  });

  it('lists PRs in revise', () => {
    expect(d.revising.map((p) => p.number)).toEqual([13, 14]);
  });

  it('lists failed runs in the window with their reason', () => {
    expect(d.failures.map((f) => [f.taskId, f.reason])).toEqual([['t2', 'timeout'], ['t2', 'timeout']]);
  });

  it('totals cost and splits it per stage, window only', () => {
    expect(d.cost.totalUsd).toBeCloseTo(4.75);
    expect(Object.fromEntries(d.cost.byStage.map((s) => [s.stage, s.usd]))).toEqual({ implement: 4.5, review: 0.25 });
  });

  it('formats markdown with the stale PR flagged', () => {
    const text = formatDigest(d);
    expect(text).toContain('### Merged (2)');
    expect(text).toContain('**STALE** [#11]');
    expect(text.indexOf('#11')).toBeLessThan(text.indexOf('#10'));
    expect(text).toContain('### Cost: $4.75');
  });

  it('formats an empty day', () => {
    expect(formatDigest(buildDigest([], [], [], NOW))).toContain('### Merged (0)\n_none_');
  });

  it('formats ages', () => {
    expect([formatAge(30 * 60_000), formatAge(5 * H), formatAge(50 * H)]).toEqual(['30m', '5h', '2d 2h']);
  });
});
