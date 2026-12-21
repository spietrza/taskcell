import { describe, it, expect } from 'vitest';
import { stageMetric, mergeAttempts } from './run-metric.js';
import { parseMetrics, parseProbes, aggregateMetrics, formatStats, modelKey, probeReport } from './stats.js';
import { modelPickReport, formatModelPicks, credentialReport, formatCredentials } from './stats.js';

const line = (o: Record<string, unknown>): string => JSON.stringify({ evt: 'run_complete', ...o });

describe('parseMetrics', () => {
  it('parses run_complete lines and skips blanks/malformed/non-run_complete', () => {
    const text = [
      line({ taskId: 'a', stage: 'implementer', costUsd: 0.1, inputTokens: 10, durationMs: 1000 }),
      '',
      'not json',
      JSON.stringify({ evt: 'something_else', taskId: 'a' }),
      line({ stage: 'x' }), // no taskId → skipped
      line({ taskId: 'b', costUsd: 0.2 }),
    ].join('\n');
    const recs = parseMetrics(text);
    expect(recs).toHaveLength(2);
    expect(recs[0]?.taskId).toBe('a');
    expect(recs[0]?.costUsd).toBe(0.1);
    expect(recs[1]?.taskId).toBe('b');
    expect(recs[1]?.outputTokens).toBe(0); // missing → 0
  });
});

describe('parseMetrics: revise and review lines', () => {
  it('keeps noChanges, verdict and headSha, and drops malformed ones', () => {
    const recs = parseMetrics([
      line({ taskId: 'revise-pr-o-r-7', stage: 'implementer', exitReason: 'completed', turns: 3, noChanges: true }),
      line({ taskId: 'pr-review-o-r-7', stage: 'pr-review', verdict: 'incomplete', headSha: 'abc1234' }),
      line({ taskId: 'pr-review-o-r-8', stage: 'pr-review', verdict: 'clean', headSha: 'not a sha', noChanges: 'yes' }),
    ].join('\n'));
    expect(recs[0]).toMatchObject({ noChanges: true, exitReason: 'completed' });
    expect(recs[1]).toMatchObject({ verdict: 'incomplete', headSha: 'abc1234' });
    expect(recs[2]).not.toHaveProperty('headSha');
    expect(recs[2]).not.toHaveProperty('noChanges');
  });

  it('shows revise and review stages in the per-stage table without changing implement numbers', () => {
    const impl = [line({ taskId: 'T-1', stage: 'implementer', costUsd: 1, durationMs: 1000 })];
    const base = aggregateMetrics(parseMetrics(impl.join('\n')));
    const all = aggregateMetrics(parseMetrics([
      ...impl,
      line({ taskId: 'revise-o-r-7', stage: 'implementer', runKind: 'revise', attempts: 1, costUsd: 2, noChanges: true }),
      line({ taskId: 'revise-pr-o-r-6', stage: 'implementer', costUsd: 4 }),
      line({ taskId: 'pr-review-o-r-7', stage: 'pr-review', runKind: 'pr-review', costUsd: 3, verdict: 'clean', headSha: 'abc1234' }),
    ].join('\n')));
    const stage = (r: typeof all, key: string) => r.byStage.find((s) => s.key === key);
    expect(stage(all, 'implementer')).toEqual(stage(base, 'implementer'));
    expect(stage(all, 'pr-review')?.entries).toBe(1);
    expect(stage(all, 'revise:implementer')).toMatchObject({ entries: 2, costUsd: 6 });
  });
});

describe('aggregateMetrics', () => {
  it('sums per task, per stage, and grand total', () => {
    const recs = parseMetrics(
      [
        line({ taskId: 'a', stage: 'implementer', costUsd: 0.30, inputTokens: 100, cacheReadInputTokens: 900, durationMs: 2000 }),
        line({ taskId: 'a', stage: 'reviewer', costUsd: 0.10, inputTokens: 50, cacheReadInputTokens: 50, durationMs: 1000 }),
        line({ taskId: 'b', stage: 'implementer', costUsd: 0.20, inputTokens: 100, cacheReadInputTokens: 0, durationMs: 500 }),
      ].join('\n'),
    );
    const report = aggregateMetrics(recs);

    const taskA = report.byTask.find((t) => t.key === 'a');
    expect(taskA?.entries).toBe(2);
    expect(taskA?.costUsd).toBeCloseTo(0.40);
    expect(taskA?.durationMs).toBe(3000);

    const impl = report.byStage.find((s) => s.key === 'implementer');
    expect(impl?.entries).toBe(2);
    expect(impl?.costUsd).toBeCloseTo(0.50);

    expect(report.total.entries).toBe(3);
    expect(report.byModel.map((m) => m.key)).toEqual(['(no model recorded)']);
    expect(report.total.costUsd).toBeCloseTo(0.60);
    expect(report.total.cacheReadInputTokens).toBe(950);
  });

  it('buckets by served model so a model swap can be compared', () => {
    const report = aggregateMetrics(
      parseMetrics(
        [
          line({ taskId: 'a', stage: 'implementer', model: 'claude-sonnet-5', costUsd: 0.3 }),
          line({ taskId: 'a', stage: 'reviewer', model: 'claude-fable-5', costUsd: 0.5 }),
          line({ taskId: 'b', stage: 'implementer', model: 'claude-sonnet-5', costUsd: 0.2 }),
        ].join('\n'),
      ),
    );
    const sonnet = report.byModel.find((m) => m.key === 'claude-sonnet-5');
    expect(sonnet?.entries).toBe(2);
    expect(sonnet?.costUsd).toBeCloseTo(0.5);
    expect(report.byModel.find((m) => m.key === 'claude-fable-5')?.costUsd).toBeCloseTo(0.5);
  });

  it('modelKey makes a gateway substitution its own row', () => {
    expect(modelKey({ model: 'claude-fable-5', requestedModel: 'claude-fable-5' })).toBe('claude-fable-5');
    expect(modelKey({ model: 'claude-sonnet-4-6', requestedModel: 'claude-fable-5' })).toBe('claude-sonnet-4-6 (requested claude-fable-5)');
    expect(modelKey({ model: 'claude-opus-4-8' })).toBe('claude-opus-4-8');
    // An alias resolving within its own family is not annotated; a cross-family swap still is.
    expect(modelKey({ model: 'claude-sonnet-5-5', requestedModel: 'sonnet' })).toBe('claude-sonnet-5-5');
    expect(modelKey({ model: 'claude-sonnet-4-6', requestedModel: 'opus' })).toBe('claude-sonnet-4-6 (requested opus)');
    expect(modelKey({ requestedModel: 'opus' })).toBe('opus');
    expect(modelKey({})).toBe('(no model recorded)');
  });

  it('empty input yields a zeroed report', () => {
    const report = aggregateMetrics(parseMetrics(''));
    expect(report.byTask).toEqual([]);
    expect(report.total.entries).toBe(0);
  });
});

describe('estimated cost', () => {
  const records = parseMetrics(
    [
      line({ taskId: 'a', model: 'claude-sonnet-5-5', costUsd: 1 }),
      line({ taskId: 'b', model: 'gpt-5', costUsd: 0, estCostUsd: 0.5 }),
      line({ taskId: 'c', model: 'unpriced', costUsd: 0 }),
    ].join('\n'),
  );
  it('keeps reported and estimated cost apart and marks the estimate', () => {
    const report = aggregateMetrics(records);
    expect(report.total).toMatchObject({ costUsd: 1, estCostUsd: 0.5 });
    expect(report.byModel.find((b) => b.key === 'gpt-5')).toMatchObject({ costUsd: 0, estCostUsd: 0.5 });
    expect(aggregateMetrics(parseMetrics(line({ taskId: 'x', model: 'm', costUsd: 0, estCostUsd: 0.5 }))).costByModel?.[0]?.apiEquivalentUsd).toBe(0.5); // legacy estimate-only line
    const out = formatStats(report);
    expect(out).toContain('$est');
    expect(out).toContain('≈0.5000');
    expect(out).toContain('not billed per token');
  });
  it('drops a negative or non-numeric estimate, and one on a line that carries a reported cost', () => {
    const parsed = parseMetrics(
      [
        line({ taskId: 'neg', costUsd: 0, estCostUsd: -3 }),
        line({ taskId: 'str', costUsd: 0, estCostUsd: '0.5' }),
        line({ taskId: 'reported', costUsd: 1, estCostUsd: 0.5 }),
        line({ taskId: 'stamped', costUsd: 0, costKind: 'estimated', estCostUsd: 0.5 }),
        line({ taskId: 'ok', costUsd: 0, costUnknown: true, estCostUsd: 0.5 }),
      ].join('\n'),
    );
    expect(parsed.filter((r) => r.estCostUsd !== undefined).map((r) => r.taskId)).toEqual(['ok']);
    expect(aggregateMetrics(parsed).total).toMatchObject({ costUsd: 1, estCostUsd: 0.5, estEntries: 1 });
  });
  it('adds no estimate column when none exists', () => {
    expect(formatStats(aggregateMetrics(records.slice(0, 1)))).not.toContain('$est');
  });
});

describe('formatStats', () => {
  it('renders task, stage and total sections with numbers', () => {
    const report = aggregateMetrics(parseMetrics(line({ taskId: 'a', stage: 'implementer', costUsd: 0.25, inputTokens: 100, cacheReadInputTokens: 900, durationMs: 2000 })));
    const out = formatStats(report);
    expect(out).toContain('BY TASK');
    expect(out).toContain('BY STAGE');
    expect(out).toContain('BY MODEL');
    expect(out).toContain('TOTAL');
    expect(out).toContain('0.2500');
    expect(out).toContain('90%'); // 900/(100+900)
  });
});

describe('decision probe join', () => {
  const T = (n: number): string => `2026-10-07T10:${String(n).padStart(2, '0')}:00.000Z`;
  const probe = (taskId: string, difficulty: number, completesFirstTry: number, ts = T(0)): string =>
    JSON.stringify({ evt: 'decision_probe', ts, taskId, completesFirstTry, difficulty, specClear: 0.8 });
  const run = (taskId: string, ts: string, extra: Record<string, unknown> = {}): string =>
    line({ taskId, ts, stage: 'implementer', exitReason: 'completed', ...extra });

  it('buckets probes by predicted level and reports predicted vs observed first-try rate', () => {
    const text = [
      probe('a', 0.9, 0.9), run('a', T(1)),
      probe('b', 1.2, 0.8), run('b', T(1), { attempts: 2, firstExitReason: 'maxTurns' }),
      probe('c', 3.4, 0.2), run('c', T(1), { exitReason: 'incomplete' }),
      probe('d', 2.0, 0.5), // no implementer record → dropped
      run('e', T(1)), // no probe → not in the table
    ].join('\n');
    const report = probeReport(parseMetrics(text), parseProbes(text));
    expect(report).toEqual([
      { level: 'Routine', runs: 2, repaired: 1, predictedFirstTry: 0.85, observedFirstTry: 0.5 },
      { level: 'Hard', runs: 1, repaired: 1, predictedFirstTry: 0.2, observedFirstTry: 0 },
    ]);
    expect(formatStats(aggregateMetrics(parseMetrics(text), parseProbes(text)))).toContain('PROBE: predicted difficulty');
    expect(aggregateMetrics(parseMetrics(text))).not.toHaveProperty('probes');
  });

  it('leaves a provider-limit stop out of the observed first-try rate', () => {
    const text = [
      probe('a', 1.0, 0.9, T(0)), run('a', T(1), { exitReason: 'error', stoppedBy: 'provider-limit' }), // parked by the limit
      probe('a', 1.0, 0.9, T(2)), run('a', T(3)), // the retry, clean
    ].join('\n');
    expect(probeReport(parseMetrics(text), parseProbes(text))).toEqual([
      { level: 'Routine', runs: 1, repaired: 0, predictedFirstTry: 0.9, observedFirstTry: 1 },
    ]);
  });

  it('joins each probe to the run it preceded, so a re-run task yields one pair per run', () => {
    const text = [
      probe('a', 1.0, 0.9, T(0)), run('a', T(1), { attempts: 2 }), // 1st run: repaired
      probe('a', 1.0, 0.9, T(2)), run('a', T(3)), // 2nd run: clean
      probe('a', 1.0, 0.9, T(4)), // 3rd probe: run cancelled before the pipeline → no record → dropped
      run('a', '2026-10-07T09:59:00.000Z'), // an implementer line BEFORE the first probe never matches
    ].join('\n');
    expect(probeReport(parseMetrics(text), parseProbes(text))).toEqual([
      { level: 'Routine', runs: 2, repaired: 1, predictedFirstTry: 0.9, observedFirstTry: 0.5 },
    ]);
  });
});

describe('modelPickReport', () => {
  it('compares models per stage and pick on cost, gate pass, review verdict and revise rounds', () => {
    const lines = [
      { evt: 'run_complete', taskId: 'a', ts: 't1', stage: 'implementer', requestedModel: 'sonnet', provider: 'claude', pick: 'rotation', costUsd: 1 },
      { evt: 'verify', taskId: 'a', ts: 't1', passed: true },
      { evt: 'run_complete', taskId: 'a', ts: 't1', stage: 'reviewer', verdict: 'pass', costUsd: 0.1 },
      { evt: 'run_complete', taskId: 'a', ts: 't2', stage: 'revise', costUsd: 0.2 },
      { evt: 'run_complete', taskId: 'b', ts: 't3', stage: 'implementer', requestedModel: 'qwen', provider: 'openrouter', pick: 'rotation', costUsd: 0.1 },
      { evt: 'verify', taskId: 'b', ts: 't3', passed: false },
      { evt: 'run_complete', taskId: 'c', ts: 't4', stage: 'implementer', model: 'x', costUsd: 1 },
    ];
    const rows = modelPickReport(lines.map((l) => JSON.stringify(l)).join('\n'));
    expect(rows).toEqual([
      { stage: 'implementer', model: 'claude/sonnet', pick: 'rotation', runs: 1, costUsd: 1, gateRuns: 1, gatePassed: 1, reviewed: 1, reviewPassed: 1, reviseRounds: 1 },
      { stage: 'implementer', model: 'openrouter/qwen', pick: 'rotation', runs: 1, costUsd: 0.1, gateRuns: 1, gatePassed: 0, reviewed: 0, reviewPassed: 0, reviseRounds: 0 },
    ]);
    const out = formatModelPicks(rows);
    expect(out).toContain('BY MODEL PER STAGE');
    expect(out).toContain('100% (1/1)');
    expect(formatModelPicks([])).toBe('');
  });
});

describe('credentialReport', () => {
  it('groups by credential name, counts limit stops and skips lines without a credential', () => {
    const lines = [
      { evt: 'run_complete', taskId: 'a', ts: 't1', stage: 'implementer', credential: 'Key B', costUsd: 1, inputTokens: 10, outputTokens: 5 },
      { evt: 'run_complete', taskId: 'a', ts: 't1', stage: 'reviewer', credential: 'Key B', costUsd: 0.5, inputTokens: 1, outputTokens: 2, stoppedBy: 'provider-limit' },
      { evt: 'run_complete', taskId: 'b', ts: 't2', stage: 'implementer', credential: 'Key A', costUsd: 2, inputTokens: 3, outputTokens: 4 },
      { evt: 'run_complete', taskId: 'c', ts: 't3', stage: 'implementer', costUsd: 9 },
    ];
    const rows = credentialReport(lines.map((l) => JSON.stringify(l)).join('\n'));
    expect(rows).toEqual([
      { credential: 'Key A', runs: 1, costUsd: 2, inputTokens: 3, outputTokens: 4, limitStops: 0 },
      { credential: 'Key B', runs: 2, costUsd: 1.5, inputTokens: 11, outputTokens: 7, limitStops: 1 },
    ]);
    expect(formatCredentials(rows)).toContain('BY CREDENTIAL');
    expect(formatCredentials([])).toBe('');
  });
});

describe('review tier rollup', () => {
  it('parses reviewTier and groups cost by tier', () => {
    const line = (taskId: string, reviewTier: string | undefined, costUsd: number): string =>
      JSON.stringify({ evt: 'run_complete', taskId, stage: 'reviewer', costUsd, costKind: 'estimated', ...(reviewTier !== undefined ? { reviewTier } : {}) });
    const report = aggregateMetrics(parseMetrics([line('a', 'cheap', 0.1), line('b', 'cheap', 0.2), line('c', 'strong', 1), line('d', undefined, 5)].join('\n')));
    expect(report.byTier?.map((t) => [t.key, t.entries, Math.round(t.costUsd * 100) / 100])).toEqual([['cheap', 2, 0.3], ['strong', 1, 1]]);
    expect(formatStats(report)).toContain('BY REVIEW TIER');
  });

  it('maps each run (taskId + ts) to its tier, so repeated runs of one task stay apart', () => {
    const line = (ts: string, stage: string, reviewTier: string, costUsd: number): string =>
      JSON.stringify({ evt: 'run_complete', taskId: 'a', ts, stage, costUsd, reviewTier });
    const report = aggregateMetrics(parseMetrics([line('t1', 'implementer', 'cheap', 1), line('t1', 'reviewer', 'cheap', 0.5), line('t2', 'implementer', 'strong', 2)].join('\n')));
    expect(report.byRunTier?.map((r) => [r.key, r.tier, r.entries, r.costUsd])).toEqual([['a @ t1', 'cheap', 2, 1.5], ['a @ t2', 'strong', 1, 2]]);
    expect(formatStats(report)).toMatch(/BY RUN \(REVIEW TIER\)[\s\S]*a @ t1\s+cheap[\s\S]*a @ t2\s+strong/);
  });

  it('has no tier table when no run carries a tier', () => {
    const report = aggregateMetrics(parseMetrics(JSON.stringify({ evt: 'run_complete', taskId: 'a', costUsd: 1 })));
    expect(report.byTier).toBeUndefined();
    expect(report.byRunTier).toBeUndefined();
    expect(formatStats(report)).not.toContain('BY REVIEW TIER');
  });
});

describe('exit reason breakdown', () => {
  it('counts idle stops apart from stage timeouts, per stage', () => {
    const run = (stage: string, exitReason: string): string => line({ taskId: 'a', stage, exitReason, costUsd: 0.1, costKind: 'estimated' });
    const report = aggregateMetrics(parseMetrics([run('implementer', 'idle'), run('implementer', 'idle'), run('implementer', 'timeout'), run('reviewer', 'completed')].join('\n')));
    expect(report.byExitReason).toEqual([
      { stage: 'implementer', exitReason: 'idle', runs: 2 },
      { stage: 'implementer', exitReason: 'timeout', runs: 1 },
      { stage: 'reviewer', exitReason: 'completed', runs: 1 },
    ]);
    const out = formatStats(report);
    expect(out).toContain('BY EXIT REASON');
    expect(out).toMatch(/implementer\s+idle\s+2/);
    expect(out).toMatch(/implementer\s+timeout\s+1/);
  });

  it('counts an idle stop that a resume finished', () => {
    const report = aggregateMetrics(parseMetrics(line({ taskId: 'a', stage: 'implementer', exitReason: 'completed', firstExitReason: 'idle', attempts: 2, costUsd: 0.1, costKind: 'estimated' })));
    expect(report.byExitReason).toEqual([
      { stage: 'implementer', exitReason: 'idle', runs: 1 },
      { stage: 'implementer', exitReason: 'completed', runs: 1 },
    ]);
  });

  it('counts an idle stop in a middle attempt of a stage resumed more than once', () => {
    const report = aggregateMetrics(parseMetrics(line({ taskId: 'a', stage: 'implementer', exitReason: 'completed', firstExitReason: 'maxTurns', exitReasons: ['maxTurns', 'idle', 'completed'], attempts: 3, costUsd: 0.1, costKind: 'estimated' })));
    expect(report.byExitReason?.find((e) => e.exitReason === 'idle')).toEqual({ stage: 'implementer', exitReason: 'idle', runs: 1 });
  });

  it('has no exit-reason table when no record carries one', () => {
    const report = aggregateMetrics(parseMetrics(line({ taskId: 'a', costUsd: 1 })));
    expect(report.byExitReason).toBeUndefined();
    expect(formatStats(report)).not.toContain('BY EXIT REASON');
  });
});

describe('cost by model', () => {
  it('shows actual and API-equivalent side by side; unknown models stay unknown; old lines still parse', () => {
    const text = [
      line({ taskId: 'a', model: 'claude-sonnet-5-5', costUsd: 3, costKind: 'actual', apiEquivalentUsd: 3 }),
      line({ taskId: 'b', model: 'gpt-5.5', costUsd: 0, costKind: 'subscription', costUnknown: true, apiEquivalentUsd: 8 }),
      line({ taskId: 'c', model: 'mystery-1', costUsd: 0, costKind: 'subscription', costUnknown: true }),
      line({ taskId: 'd', model: 'old-model', costUsd: 1 }),
    ].join('\n');
    const report = aggregateMetrics(parseMetrics(text));
    expect(report.costByModel).toEqual([
      { model: 'claude-sonnet-5-5', runs: 1, actualUsd: 3, apiEquivalentUsd: 3, unknownRuns: 0 },
      { model: 'gpt-5.5', runs: 1, actualUsd: 0, apiEquivalentUsd: 8, unknownRuns: 0 },
      { model: 'mystery-1', runs: 1, actualUsd: 0, apiEquivalentUsd: null, unknownRuns: 1 },
      { model: 'old-model', runs: 1, actualUsd: 1, apiEquivalentUsd: null, unknownRuns: 1 },
    ]);
    const out = formatStats(report);
    expect(out).toContain('COST BY MODEL');
    expect(out).toMatch(/mystery-1\s+1\s+0\.0000\s+unknown/);
  });

  it('a same-model api+subscription fold counts only the API spend, in either attempt order', () => {
    const model = 'claude-sonnet-5-5';
    const usage = { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadInputTokens: 0 };
    const base = { taskId: 't', completed: true, exitReason: 'completed' as const, turns: 1, worktreePath: '/tmp/wt', worktreePreserved: false, finalText: '', usage };
    const api = { ...base, costUsd: 1, billing: 'api' as const };
    const sub = { ...base, costUsd: 2.5, billing: 'subscription' as const };
    const namedApi = { ...api, model };
    const namedSub = { ...sub, model };
    const attempts = [mergeAttempts(namedApi, namedSub), mergeAttempts(namedSub, namedApi)];
    const text = attempts.map((r) => line({ ...stageMetric(r) })).join('\n');
    const row = aggregateMetrics(parseMetrics(text)).costByModel?.find((c) => c.model === model);
    expect(row?.actualUsd).toBe(2);

    for (const result of [mergeAttempts(api, sub), mergeAttempts(sub, api)]) {
      const metric = stageMetric(result, 'implementer', { requestedModel: 'sonnet' });
      expect(aggregateMetrics(parseMetrics(line({ ...metric }))).costByModel).toMatchObject([
        { model: 'sonnet', actualUsd: 1 },
      ]);
    }
  });

  it('a Claude subscription line keeps its CLI list price out of actual cost', () => {
    const text = line({ taskId: 'a', model: 'claude-sonnet-5-5', costUsd: 2.5, costKind: 'subscription', apiEquivalentUsd: 3 });
    expect(aggregateMetrics(parseMetrics(text)).costByModel).toEqual([
      { model: 'claude-sonnet-5-5', runs: 1, actualUsd: 0, apiEquivalentUsd: 3, unknownRuns: 0 },
    ]);
  });

  it('splits a stage folded across models by the model that incurred each share', () => {
    const text = line({
      taskId: 'a', model: 'gpt-5.5', costUsd: 2, costKind: 'actual', apiEquivalentUsd: 10,
      modelCosts: [{ model: 'claude-sonnet-5-5', costUsd: 2, apiEquivalentUsd: 2 }, { model: 'gpt-5.5', costUsd: 0, apiEquivalentUsd: 8 }],
    });
    expect(aggregateMetrics(parseMetrics(text)).costByModel).toEqual([
      { model: 'claude-sonnet-5-5', runs: 1, actualUsd: 2, apiEquivalentUsd: 2, unknownRuns: 0 },
      { model: 'gpt-5.5', runs: 1, actualUsd: 0, apiEquivalentUsd: 8, unknownRuns: 0 },
    ]);
  });

  it('keeps an unlabelled share of a fold out of the named retry model row', () => {
    const text = line({
      taskId: 'a', model: 'gpt-5.5', costUsd: 3, costKind: 'actual', apiEquivalentUsd: 4,
      modelCosts: [{ costUsd: 2 }, { model: 'gpt-5.5', costUsd: 1, apiEquivalentUsd: 4 }],
    });
    expect(aggregateMetrics(parseMetrics(text)).costByModel).toEqual([
      { model: '(no model recorded)', runs: 1, actualUsd: 2, apiEquivalentUsd: null, unknownRuns: 1 },
      { model: 'gpt-5.5', runs: 1, actualUsd: 1, apiEquivalentUsd: 4, unknownRuns: 0 },
    ]);
    const lone = line({ taskId: 'a', model: 'gpt-5.5', costUsd: 2, costKind: 'actual', modelCosts: [{ costUsd: 2 }] });
    expect(aggregateMetrics(parseMetrics(lone)).costByModel?.map((c) => c.model)).toEqual(['(no model recorded)']);
  });

  it('groups a substituted run with a direct run on the same served model', () => {
    const text = [
      line({ taskId: 'a', model: 'gpt-5.5', costUsd: 1, costKind: 'actual', apiEquivalentUsd: 2 }),
      line({ taskId: 'b', model: 'gpt-5.5', requestedModel: 'gpt-5', costUsd: 3, costKind: 'actual', apiEquivalentUsd: 4 }),
    ].join('\n');
    expect(aggregateMetrics(parseMetrics(text)).costByModel).toEqual([
      { model: 'gpt-5.5', runs: 2, actualUsd: 4, apiEquivalentUsd: 6, unknownRuns: 0 },
    ]);
  });

  it('falls back to the top-level amounts when the per-model split is empty or malformed', () => {
    const text = [
      line({ taskId: 'a', model: 'gpt-5.5', costUsd: 1, costKind: 'actual', apiEquivalentUsd: 2, modelCosts: [] }),
      line({ taskId: 'b', model: 'gpt-5.5', costUsd: 1, costKind: 'actual', apiEquivalentUsd: 2, modelCosts: ['bad'] }),
      line({ taskId: 'c', model: 'gpt-5.5', costUsd: 1, costKind: 'actual', apiEquivalentUsd: 2, modelCosts: [{}, { model: 'x', costUsd: 1 }] }),
      line({ taskId: 'd', model: 'gpt-5.5', costUsd: 1, costKind: 'actual', apiEquivalentUsd: 2, modelCosts: [{ model: 1, costUsd: 1 }, { model: 'x', costUsd: 1, apiEquivalentUsd: 'a' }] }),
    ].join('\n');
    expect(aggregateMetrics(parseMetrics(text)).costByModel).toEqual([
      { model: 'gpt-5.5', runs: 4, actualUsd: 4, apiEquivalentUsd: 8, unknownRuns: 0 },
    ]);
  });
});
