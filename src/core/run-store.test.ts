import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, readdir, access, writeFile, mkdir, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execa } from 'execa';
import { VERDICT_STAGES, beginRun, diffPaths, listRuns, readRun, runsRoot, setRunTrigger, persistBaseMerge, persistDecisionProbe, persistRunRecord, persistStageOutcomes, replaceRunSummary } from './run-store.js';
import { STAGE } from '../pipeline/pipeline.js';
import { aggregateMetrics, parseMetrics } from './stats.js';
import { mergeAttempts } from './run-metric.js';
import { buildTrace } from './run-trace.js';
import { renderStepSummary } from './step-summary.js';
import type { RunResult } from './types.js';

const TS = '2026-06-06T10:00:00.000Z';
const PREFIX = '2026-06-06T10-00-00-000Z';

/**
 * Run `fn` against a throwaway git repo standing in for a run's worktree. It has one commit so
 * `git bundle create ... HEAD` succeeds; `{ commit: false }` leaves it without a HEAD to bundle.
 */
async function withWorktree(fn: (wt: string) => Promise<void>, opts: { commit?: boolean } = {}): Promise<void> {
  const wt = await mkdtemp(join(tmpdir(), 'vg-wt-'));
  try {
    await execa('git', ['init', '-b', 'main'], { cwd: wt });
    if (opts.commit !== false) {
      await execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'init'], { cwd: wt });
    }
    await fn(wt);
  } finally {
    await rm(wt, { recursive: true, force: true });
  }
}

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'vg-runstore-'));
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

const result: RunResult = {
  taskId: 'TES-1',
  completed: true,
  exitReason: 'completed',
  turns: 3,
  worktreePath: '/wt',
  worktreePreserved: false,
  diff: 'HUGE DIFF '.repeat(1000),
  finalText: 'done',
  usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 80 },
  costUsd: 0.05,
  cacheEfficiency: 0.8,
  model: 'actual-model',
};

const verResult = { command: 'pnpm test', exitCode: 0, passed: true, sha256: 'deadbeef'.repeat(8), outputTail: 'all good' };
const vpResult = {
  command: 'pnpm visual-proof',
  exitCode: 0,
  passed: true,
  sha256: 'cafebabe'.repeat(8),
  outputTail: 'screenshots captured',
  artifacts: [
    { path: '/workspace/.vanguard/visual-proof/home.png', sha256: 'aa'.repeat(32), bytes: 1024 },
    { path: '/workspace/.vanguard/visual-proof/about.png', sha256: 'bb'.repeat(32), bytes: 2048 },
  ],
};

/** Every file a run left in a task dir (records, payloads, proofs), sorted. */
async function recordFiles(taskId: string): Promise<string[]> {
  return (await readdir(join(runsRoot(repo), taskId))).sort();
}

describe('beginRun — model pick', () => {
  it('writes the stage model pick to the record and the metric line, and stats reads it back', async () => {
    await beginRun(repo, 'TES-PK', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-PK' }, model: 'sonnet' }], {
      modelPicks: { implementer: { provider: 'claude', model: 'sonnet', pick: 'rotation' } },
    });
    const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-PK', `${PREFIX}-implementer.json`), 'utf8'));
    expect(record.modelPick).toEqual({ provider: 'claude', model: 'sonnet', pick: 'rotation' });
    const text = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
    expect(JSON.parse(text.trim().split('\n').pop() ?? '')).toMatchObject({ provider: 'claude', pick: 'rotation' });
    expect(parseMetrics(text).at(-1)).toMatchObject({ provider: 'claude', pick: 'rotation' });
  });

  it('a run without picks (older or plain run) records neither field', async () => {
    await beginRun(repo, 'TES-NP', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-NP' } }]);
    const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-NP', `${PREFIX}-implementer.json`), 'utf8'));
    expect(record.modelPick).toBeUndefined();
    const text = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
    const metric = parseMetrics(text).at(-1);
    expect(metric?.pick).toBeUndefined();
    expect(metric?.provider).toBeUndefined();
  });
});

describe('beginRun — primary auth refused', () => {
  it('writes primaryAuthRefused to the stage record of a stage whose fallback ran it, and only there', async () => {
    await beginRun(repo, 'TES-AR', TS).writeStages([
      { name: 'implementer', result: { ...result, taskId: 'TES-AR' } },
      { name: 'reviewer', result: { ...result, taskId: 'TES-AR' }, primaryAuthRefused: 'claude' },
    ]);
    const read = async (stage: string): Promise<{ primaryAuthRefused?: string }> =>
      JSON.parse(await readFile(join(runsRoot(repo), 'TES-AR', `${PREFIX}-${stage}.json`), 'utf8'));
    expect((await read('reviewer')).primaryAuthRefused).toBe('claude');
    expect((await read('implementer')).primaryAuthRefused).toBeUndefined();
  });
});

describe('beginRun — estimate', () => {
  const codex: RunResult = { ...result, taskId: 'TES-E', model: 'gpt-5', cachedInInput: true, usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadInputTokens: 0 } };
  delete (codex as { costUsd?: number }).costUsd;

  it('stores estCostUsd on the run record and metric line, never in costUsd', async () => {
    await beginRun(repo, 'TES-E', TS).writeStages([{ name: 'implementer', result: codex }]);
    const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-E', `${PREFIX}-implementer.json`), 'utf8'));
    expect(record.estCostUsd).toBe(1.25);
    expect(record.costUsd).toBeUndefined();
    const metric = JSON.parse((await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').pop() ?? '');
    expect(metric).toMatchObject({ estCostUsd: 1.25, costUsd: 0, costUnknown: true });
  });

  it('summarises a local run with the estimate and no reported cost as costUnknown', async () => {
    await beginRun(repo, 'TES-E', TS).writeStages([{ name: 'implementer', result: codex }]);
    const [summary] = await listRuns(runsRoot(repo));
    expect(summary).toMatchObject({ totalCostUsd: 0, estCostUsd: 1.25, costUnknown: true });
  });

  it('summarises a local run on an unpriced model as unknown, not $0.00', async () => {
    await beginRun(repo, 'TES-U', TS).writeStages([{ name: 'implementer', result: { ...codex, taskId: 'TES-U', model: 'mystery' } }]);
    const [summary] = await listRuns(runsRoot(repo));
    expect(summary).toMatchObject({ totalCostUsd: 0, costUnknown: true });
    expect(summary?.estCostUsd).toBeUndefined();
  });

  it('a run with reported and estimated stages carries both, and says when a stage has neither', async () => {
    await beginRun(repo, 'TES-M', TS).writeStages([
      { name: 'implementer', result: { ...result, taskId: 'TES-M' } },
      { name: 'reviewer', result: { ...codex, taskId: 'TES-M' } },
    ]);
    const [mixed] = await listRuns(runsRoot(repo));
    expect(mixed).toMatchObject({ totalCostUsd: result.costUsd, estCostUsd: 1.25 });
    expect(mixed?.costUnknown).toBeUndefined();
    expect(mixed?.estPartial).toBeUndefined();
    await beginRun(repo, 'TES-P', TS).writeStages([
      { name: 'a', result: { ...codex, taskId: 'TES-P' } },
      { name: 'b', result: { ...codex, taskId: 'TES-P', model: 'mystery' } },
    ]);
    const partial = (await listRuns(runsRoot(repo))).find((r) => r.taskId === 'TES-P');
    expect(partial).toMatchObject({ estCostUsd: 1.25, costUnknown: true, estPartial: true });
  });

  it('marks a reported-cost stage next to an unpriced stage as partial', async () => {
    await beginRun(repo, 'TES-Q', TS).writeStages([
      { name: 'a', result: { ...result, taskId: 'TES-Q' } },
      { name: 'b', result: { ...codex, taskId: 'TES-Q', model: 'mystery' } },
    ]);
    const run = (await listRuns(runsRoot(repo))).find((r) => r.taskId === 'TES-Q');
    expect(run).toMatchObject({ estPartial: true });
    expect(run?.costUnknown).toBeUndefined();
  });

  it('ignores an estimate in a record that is negative, not a number, or next to a reported cost', async () => {
    await beginRun(repo, 'TES-E', TS).writeStages([{ name: 'a', result: codex }, { name: 'b', result: codex }, { name: 'c', result: codex }]);
    const edit = async (stage: string, patch: Record<string, unknown>): Promise<void> => {
      const path = join(runsRoot(repo), 'TES-E', `${PREFIX}-${stage}.json`);
      await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), ...patch }));
    };
    await edit('a', { estCostUsd: -5 });
    await edit('b', { estCostUsd: '7' });
    await edit('c', { estCostUsd: 9, costUsd: 0.5 });
    const [summary] = await listRuns(runsRoot(repo));
    expect(summary?.totalCostUsd).toBe(0.5);
    expect(summary?.estCostUsd).toBeUndefined();
  });

  it('writes no estimate for a reported cost or an unpriced model', async () => {
    await beginRun(repo, 'TES-R', TS).writeStages([{ name: 'a', result }, { name: 'b', result: { ...codex, model: 'mystery' } }]);
    for (const stage of ['a', 'b']) {
      const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-R', `${PREFIX}-${stage}.json`), 'utf8'));
      expect(record.estCostUsd).toBeUndefined();
    }
  });
});

describe('beginRun — writing', () => {
  it('skips the bundle with withoutBundle, in a repo that could be bundled', async () => {
    await withWorktree(async (wt) => {
      await beginRun(repo, 'TES-B', TS).writeStages([{ name: 'run', result: { ...result, taskId: 'TES-B', worktreePath: wt } }]);
      await beginRun(repo, 'TES-NB', TS).writeStages([{ name: 'run', result: { ...result, taskId: 'TES-NB', worktreePath: wt } }], { withoutBundle: true });
      expect(await recordFiles('TES-B')).toContain(`${PREFIX}-run.bundle`);
      expect((await recordFiles('TES-NB')).filter((f) => f.endsWith('.bundle'))).toEqual([]);
    });
  });

  it('writes trace.json beside the transcript, masked, and the timing aggregate on record and metric line', async () => {
    const secret = 'acme-opaque-key-5532719';
    vi.stubEnv('ACME_KEY', secret);
    try {
      const label = `curl -u ${secret} host`;
      const timing = { modelMs: 10, toolMs: 20, toolCalls: 1, toolErrors: 0, slowest: [{ tool: 'Bash', label, ms: 20 }] };
      const trace = { events: [{ kind: 'tool' as const, at: 0, ms: 20, tool: 'Bash', label }], totalMs: 30, truncated: false };
      await beginRun(repo, 'TES-TR', TS, { secretEnvVars: ['ACME_KEY'] }).writeStages([{ name: 'implementer', result: { ...result, ...timing, trace } }]);
      const dir = join(runsRoot(repo), 'TES-TR');
      const traceText = await readFile(join(dir, `${PREFIX}-implementer.trace.json`), 'utf8');
      expect(traceText).not.toContain(secret);
      expect(JSON.parse(traceText).events).toHaveLength(1);
      const record = JSON.parse(await readFile(join(dir, `${PREFIX}-implementer.json`), 'utf8'));
      expect(record).not.toHaveProperty('trace');
      expect(record).toMatchObject({ modelMs: 10, toolMs: 20, toolCalls: 1 });
      const metrics = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
      expect(metrics).not.toContain(secret);
      expect(metrics).toContain('"toolMs":20');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('records the injected lesson ids on the stage record', async () => {
    await beginRun(repo, 'TES-L', TS).writeStages([{ name: 'implementer', result }], { lessonIds: ['abc123def456'] });
    const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-L', `${PREFIX}-implementer.json`), 'utf8'));
    expect(record.lessonIds).toEqual(['abc123def456']);
  });

  it('writes noChanges, the PR-review verdict and the reviewed head on the metric line', async () => {
    const metricOf = async (): Promise<Record<string, unknown>> => JSON.parse((await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').at(-1) as string);
    await beginRun(repo, 'revise-pr-o-r-7', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'revise-pr-o-r-7' } }], { noChanges: true });
    expect(await metricOf()).toMatchObject({ taskId: 'revise-pr-o-r-7', stage: 'implementer', noChanges: true });
    await beginRun(repo, 'pr-review-o-r-7', TS).writeStages([{ name: 'pr-review', result: { ...result, taskId: 'pr-review-o-r-7' } }], { reviewVerdict: 'blocking', headSha: 'abc1234def' });
    expect(await metricOf()).toMatchObject({ taskId: 'pr-review-o-r-7', stage: 'pr-review', verdict: 'blocking', headSha: 'abc1234def' });
    await beginRun(repo, 'TES-NC', TS).writeStages([{ name: 'implementer', result }]);
    expect(await metricOf()).not.toHaveProperty('noChanges');
  });

  it('a revise line carries runKind, attempts 1 and the requested model when none was reported', async () => {
    const metricOf = async (): Promise<Record<string, unknown>> => JSON.parse((await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').at(-1) as string);
    const { model: _m, ...unreported } = result;
    await beginRun(repo, 'revise-o-r-7', TS).writeStages([{ name: 'implementer', model: 'sonnet', result: { ...unreported, taskId: 'revise-o-r-7' } }], { runKind: 'revise' });
    expect(await metricOf()).toMatchObject({ runKind: 'revise', attempts: 1, model: 'sonnet', requestedModel: 'sonnet' });
    const api: RunResult = { ...unreported, taskId: 'revise-o-r-9', costUsd: 1, billing: 'api' };
    const sub: RunResult = { ...api, costUsd: 2.5, billing: 'subscription' };
    for (const folded of [mergeAttempts(api, sub), mergeAttempts(sub, api)]) {
      await beginRun(repo, 'revise-o-r-9', TS).writeStages([{ name: 'implementer', model: 'sonnet', result: folded }], { runKind: 'revise' });
      const stored = await metricOf();
      expect(stored).toMatchObject({ model: 'sonnet', modelCosts: [{ model: 'sonnet', costUsd: 1 }] });
      expect(aggregateMetrics(parseMetrics(JSON.stringify(stored))).costByModel).toMatchObject([{ model: 'sonnet', actualUsd: 1 }]);
    }
  });

  it('oneMetricLine folds a retried review into one line and keeps a record per pass', async () => {
    const lines = async (): Promise<Record<string, unknown>[]> => (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const before = (await lines().catch(() => [])).length;
    const pass = { ...result, taskId: 'pr-review-o-r-8', costUsd: 1, usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0 } };
    await beginRun(repo, 'pr-review-o-r-8', TS).writeStages([{ name: 'pr-review', result: pass }, { name: 'pr-review-retry', result: pass }], { reviewVerdict: 'clean', headSha: 'abc1234', runKind: 'pr-review', oneMetricLine: true });
    const added = (await lines()).slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ taskId: 'pr-review-o-r-8', stage: 'pr-review', verdict: 'clean', headSha: 'abc1234', attempts: 2, costUsd: 2, inputTokens: 20 });
    const files = await readdir(join(runsRoot(repo), 'pr-review-o-r-8'));
    expect(files.filter((f) => f.endsWith('.json'))).toHaveLength(2);
  });

  it('writes skillsUsed and the review verdict on the metric line', async () => {
    const metricOf = async (): Promise<Record<string, unknown>> => JSON.parse((await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').at(-1) as string);
    const transcript = JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'tool_use', name: 'Skill', input: { skill: 'simplify' } },
      { type: 'tool_use', name: 'Skill', input: { skill: 'not-in-registry' } },
    ] } });
    await beginRun(repo, 'TES-S1', TS).writeStages(
      [{ name: 'reviewer', result: { ...result, transcript, finalText: 'No blocking issues.\n' } }],
      { skillIds: ['simplify'] },
    );
    expect(await metricOf()).toMatchObject({ skillsUsed: ['simplify'], verdict: 'pass' });
    // A repaired stage: the earlier attempts' skills ride on the merged result; the run's skills record is the registry.
    await beginRun(repo, 'TES-S3', TS).writeStages(
      [{ name: 'implementer', result: { ...result, transcript, skillsUsed: ['earlier', 'gone'] } }],
      { skills: { named: ['earlier'], available: ['simplify'] } },
    );
    expect((await metricOf()).skillsUsed).toEqual(['earlier', 'simplify']);
    await beginRun(repo, 'TES-S2', TS).writeStages([{ name: 'implementer', result: { ...result, transcript: 'unknown format' } }]);
    const plain = await metricOf();
    expect(plain).not.toHaveProperty('skillsUsed');
    expect(plain).not.toHaveProperty('verdict');
  });

  it('readRun joins each stage its skillsUsed from the metric line; a stage whose line lacks it stays without', async () => {
    const transcript = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'simplify' } }] } });
    await beginRun(repo, 'TES-U1', TS).writeStages(
      [
        { name: 'implementer', result: { ...result, taskId: 'TES-U1', transcript } },
        { name: 'reviewer', result: { ...result, taskId: 'TES-U1', transcript: 'no skills here' } },
      ],
      { skillIds: ['simplify'] },
    );
    await beginRun(repo, 'TES-U2', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-U2', transcript } }]);
    const root = runsRoot(repo);
    expect((await readRun(root, 'TES-U1', TS)).stages.map((s) => [s.record.stage, s.record.skillsUsed])).toEqual([['implementer', ['simplify']], ['reviewer', []]]);
    expect((await readRun(root, 'TES-U2', TS)).stages[0]!.record).not.toHaveProperty('skillsUsed');
    // A run written after the index was built is seen: the grown file rebuilds it.
    await beginRun(repo, 'TES-U3', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-U3', transcript } }], { skillIds: ['simplify'] });
    expect((await readRun(root, 'TES-U3', TS)).stages[0]!.record.skillsUsed).toEqual(['simplify']);
  });

  it('readRun names the CI config paths of a stage diff with workflowPaths(), renames included', async () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts', '+x',
      'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml', '-y',
      'diff --git a/ci/build.yml b/.gitlab/ci/build.yml', 'rename to .gitlab/ci/build.yml',
    ].join('\n');
    await beginRun(repo, 'TES-C1', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-C1', diff } }]);
    await beginRun(repo, 'TES-C2', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-C2', diff: 'diff --git a/src/a.ts b/src/a.ts\n+x\n' } }]);
    const root = runsRoot(repo);
    expect((await readRun(root, 'TES-C1', TS)).stages[0]!.ciConfigPaths).toEqual(['.github/workflows/ci.yml', '.gitlab/ci/build.yml']);
    expect((await readRun(root, 'TES-C2', TS)).stages[0]!.ciConfigPaths).toEqual([]);
  });

  it('diffPaths reads paths with spaces and quoted paths from the file headers, never from hunk lines', () => {
    const diff = [
      'diff --git a/.github/workflows/my ci.yml b/.github/workflows/my ci.yml', '--- a/.github/workflows/my ci.yml\t', '+++ b/.github/workflows/my ci.yml\t', '@@ -1 +1 @@', '--- a/not/a/path.yml', '+x',
      'diff --git "a/.github/workflows/caf\\303\\251.yml" "b/.github/workflows/caf\\303\\251.yml"', 'new file mode 100644', '--- /dev/null', '+++ "b/.github/workflows/caf\\303\\251.yml"',
      'diff --git a/old name.yml b/.gitlab/ci/new name.yml', 'rename from old name.yml', 'rename to .gitlab/ci/new name.yml',
    ].join('\n');
    expect(diffPaths(diff)).toEqual(['.github/workflows/my ci.yml', '.github/workflows/café.yml', 'old name.yml', '.gitlab/ci/new name.yml']);
  });

  it('writes lessonsLoaded and lessonIds on the metric line, 0 when none, and nothing when the caller passes no lessons', async () => {
    const metricOf = async (): Promise<Record<string, unknown>> => JSON.parse((await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').at(-1) as string);
    await beginRun(repo, 'TES-M1', TS).writeStages([{ name: 'implementer', result }], { lessonIds: ['a1', 'b2'] });
    expect(await metricOf()).toMatchObject({ lessonsLoaded: 2, lessonIds: ['a1', 'b2'] });
    await beginRun(repo, 'TES-M2', TS).writeStages([{ name: 'implementer', result }], { lessonIds: [] });
    const none = await metricOf();
    expect(none.lessonsLoaded).toBe(0);
    expect(none).not.toHaveProperty('lessonIds');
    await beginRun(repo, 'TES-M3', TS).writeStages([{ name: 'implementer', result }]);
    expect(await metricOf()).not.toHaveProperty('lessonsLoaded');
  });

  it('records the target branch on every stage record', async () => {
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result }], { baseBranch: 'dev' });
    const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.json`), 'utf8'));
    expect(record.baseBranch).toBe('dev');
  });

  it('records credentialSource on the stage record when given, and omits it otherwise', async () => {
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result }], { credentialSource: 'user' });
    const file = join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.json`);
    expect(JSON.parse(await readFile(file, 'utf8')).credentialSource).toBe('user');
    await beginRun(repo, 'TES-2', TS).writeStages([{ name: 'implementer', result }]);
    const other = JSON.parse(await readFile(join(runsRoot(repo), 'TES-2', `${PREFIX}-implementer.json`), 'utf8'));
    expect('credentialSource' in other).toBe(false);
  });

  it('records paidFallback on the stage record and the run summary, and omits it otherwise', async () => {
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result }], { paidFallback: 'Key B' });
    expect((await listRuns(runsRoot(repo)))[0]!.paidFallback).toBe('Key B');
    await beginRun(repo, 'TES-2', TS).writeStages([{ name: 'implementer', result }]);
    const other = JSON.parse(await readFile(join(runsRoot(repo), 'TES-2', `${PREFIX}-implementer.json`), 'utf8'));
    expect('paidFallback' in other).toBe(false);
  });

  it('records credentialName on the stage record and as `credential` on the metric line', async () => {
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result }], { credentialSource: 'instance', credentialName: 'Team key 2' });
    const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.json`), 'utf8'));
    expect(record.credentialName).toBe('Team key 2');
    const metrics = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(metrics.find((m) => m.evt === 'run_complete')?.credential).toBe('Team key 2');
    await beginRun(repo, 'TES-2', TS).writeStages([{ name: 'implementer', result }]);
    const other = JSON.parse(await readFile(join(runsRoot(repo), 'TES-2', `${PREFIX}-implementer.json`), 'utf8'));
    expect('credentialName' in other).toBe(false);
  });

  it('masks a registered secret value inside credentialName in the record and the metric line', async () => {
    const { registerInjectedSecretValue, forgetInjectedSecretValue } = await import('./secret-scan.js');
    const secret = 'sk-ant-api03-LEAKYNAME1234567890';
    registerInjectedSecretValue(secret);
    try {
      await beginRun(repo, 'TES-3', TS).writeStages([{ name: 'implementer', result }], { credentialName: `key ${secret}` });
    } finally {
      forgetInjectedSecretValue(secret);
    }
    const record = await readFile(join(runsRoot(repo), 'TES-3', `${PREFIX}-implementer.json`), 'utf8');
    const metrics = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
    expect(record).not.toContain(secret);
    expect(metrics).not.toContain(secret);
    expect(JSON.parse(record).credentialName).toContain('[REDACTED');
  });

  it('stamps startedBy on every stage record and the run summary when given', async () => {
    await beginRun(repo, 'TES-1', TS, { startedBy: 'alice' }).writeStages([{ name: 'implementer', result }]);
    const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.json`), 'utf8'));
    expect(record.startedBy).toBe('alice');
    expect((await listRuns(runsRoot(repo)))[0]?.startedBy).toBe('alice');
  });

  it('stamps the watch trigger on records written after setRunTrigger, and only then', async () => {
    await beginRun(repo, 'TES-2', TS).writeStages([{ name: 'implementer', result }]);
    setRunTrigger('watch');
    try {
      await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result }]);
    } finally {
      setRunTrigger(undefined);
    }
    const runs = await listRuns(runsRoot(repo));
    expect(runs.find((r) => r.taskId === 'TES-1')?.trigger).toBe('watch');
    expect(runs.find((r) => r.taskId === 'TES-2')?.trigger).toBeUndefined();
    // The metric line carries the stamp too (the metrics branch is how another machine's worker is seen).
    const lines = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.trigger)).toEqual([undefined, 'watch']);
  });

  it('writes a per-stage JSON (without the diff) and appends a metric line', async () => {
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result }], { prUrl: 'https://pr/1' });
    const file = join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.json`);

    const record = JSON.parse(await readFile(file, 'utf8'));
    expect(record.taskId).toBe('TES-1');
    expect(record.stage).toBe('implementer');
    expect(record.costUsd).toBe(0.05);
    expect(record.model).toBe('actual-model');
    expect(record.prUrl).toBe('https://pr/1');
    expect(record.diff).toBeUndefined(); // diff excluded from JSON

    const diffFile = await readFile(file.replace(/\.json$/, '.diff'), 'utf8');
    expect(diffFile).toBe(result.diff);

    const metrics = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
    const line = JSON.parse(metrics.trim());
    expect(line).toMatchObject({
      evt: 'run_complete',
      taskId: 'TES-1',
      exitReason: 'completed',
      costUsd: 0.05,
      inputTokens: 100,
      model: 'actual-model',
      prUrl: 'https://pr/1',
      costKind: 'actual',
    });
    expect(line.costUnknown).toBeUndefined();
  });

  it('persists costKind and apiEquivalentUsd for a priced Codex subscription run', async () => {
    const { costUsd: _omit, ...unpriced } = result;
    const codex = { ...unpriced, model: 'gpt-5.5', cachedInInput: true as const, billing: 'subscription' as const, usage: { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadInputTokens: 0 } };
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result: codex }]);
    const line = JSON.parse((await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim());
    expect(line).toMatchObject({ costKind: 'subscription', apiEquivalentUsd: 8, model: 'gpt-5.5' });
  });

  it('marks a stage whose agent reported no cost as costUnknown on the metric line (not a $0 cost)', async () => {
    const { costUsd: _omit, ...unpriced } = result;
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result: unpriced }]);
    const line = JSON.parse((await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim());
    expect(line).toMatchObject({ costUsd: 0, costUnknown: true });
    expect(line.costKind).toBe('api-estimate');
  });

  it('writes a sibling transcript.log and keeps the transcript out of the JSON', async () => {
    await beginRun(repo, 'TES-1', TS).writeStages([
      { name: 'implementer', result: { ...result, transcript: '{"type":"result"}\n' } },
    ]);
    const file = join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.json`);
    const record = JSON.parse(await readFile(file, 'utf8'));
    expect(record.transcript).toBeUndefined();
    const log = await readFile(file.replace(/\.json$/, '.transcript.log'), 'utf8');
    expect(log).toBe('{"type":"result"}\n');
  });

  it('masks credential material in transcript.log before it reaches disk', async () => {
    const token = `ghp_${'A'.repeat(36)}`;
    await beginRun(repo, 'TES-1', TS).writeStages([
      {
        name: 'implementer',
        result: { ...result, transcript: `env: GH_TOKEN=${token}\nAuthorization: Bearer abc.def.ghi\n` },
      },
    ]);
    const log = await readFile(join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.transcript.log`), 'utf8');
    expect(log).not.toContain(token);
    expect(log).toContain('[REDACTED-GH]');
    expect(log).toContain('Bearer [REDACTED]');
  });

  describe('injected credentials the patterns cannot recognize', () => {
    // Opaque like a Codex refresh_token: no SECRET_PATTERNS entry matches it on its own.
    const refresh = 'rt_DUMMY8kQ2wZx7Pm4Nv1Lc9Hb3Jt6Ry0Ed5Sa';
    const custom = 'acme-opaque-key-5532719';
    const authJson = JSON.stringify({ tokens: { refresh_token: refresh } });
    // The shapes a tool result takes in a stream-json / codex --json transcript: JSON-escaped and bare.
    const transcript = [
      JSON.stringify({ type: 'tool_result', content: JSON.stringify({ tokens: { refresh_token: refresh } }, null, 2) }),
      JSON.stringify({ type: 'command_execution', command: 'jq -r .tokens.refresh_token', aggregated_output: `${refresh}\n` }),
      JSON.stringify({ type: 'command_execution', command: 'env', aggregated_output: `ACME_KEY=${custom}\n` }),
    ].join('\n');

    beforeEach(() => {
      vi.stubEnv('CODEX_AUTH_JSON', authJson);
      vi.stubEnv('ACME_KEY', custom);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('never survives in transcript.log, finalText, proof.json or visual-proof.json', async () => {
      const writer = beginRun(repo, 'TES-1', TS, { secretEnvVars: ['ACME_KEY'] });
      await writer.writeStages([
        { name: 'reviewer', result: { ...result, diff: '', finalText: `Done. refresh=${refresh} key ${custom}`, transcript } },
      ]);
      await writer.writeProof({ ...verResult, outputTail: `refresh: ${refresh}` });
      await writer.writeVisualProof({ ...vpResult, outputTail: `refresh: ${refresh}` });
      const taskDir = join(runsRoot(repo), 'TES-1');
      for (const name of await recordFiles('TES-1')) {
        const text = await readFile(join(taskDir, name), 'utf8');
        expect(text, name).not.toContain(refresh);
        expect(text, name).not.toContain(custom);
      }
      const log = await readFile(join(taskDir, `${PREFIX}-reviewer.transcript.log`), 'utf8');
      expect(log).toContain('[REDACTED-INJECTED]');
      // The rest of the transcript is kept: only the credential is cut out.
      expect(log).toContain('jq -r .tokens.refresh_token');
    });

    it('masks a failed visual proof too, re-hashing the did-not-run tail so the proof stays verifiable', async () => {
      const writer = beginRun(repo, 'TES-1', TS);
      const tail = `visual proof execution failed: ${refresh}`;
      const file = await writer.writeVisualProof({ ...vpResult, exitCode: -1, passed: false, outputTail: tail, artifacts: [] });
      const stored = JSON.parse(await readFile(file, 'utf8'));
      expect(stored.outputTail).toBe('visual proof execution failed: [REDACTED-INJECTED]');
      expect(stored.sha256).toBe(createHash('sha256').update(stored.outputTail).digest('hex'));
      const metric = JSON.parse((await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim());
      expect(metric.sha256).toBe(stored.sha256);

      const ranFile = await writer.writeVisualProof({ ...vpResult, exitCode: 1, passed: false, outputTail: tail });
      const ran = JSON.parse(await readFile(ranFile, 'utf8'));
      expect(ran.outputTail).not.toContain(refresh);
      expect(ran.sha256).toBe(vpResult.sha256); // over the full output, not the tail: unchanged
    });

    it('withholds a stage diff that carries an injected value no pattern recognizes', () =>
      withWorktree(async (wt) => {
        const diff = `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+const k = '${refresh}';\n`;
        await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result: { ...result, worktreePath: wt, diff } }]);
        const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.json`), 'utf8'));
        expect(record.diffOmitted).toBe('secret-scan');
        expect(await recordFiles('TES-1')).toEqual([`${PREFIX}-implementer.json`]);
      }));

    it('a custom keyEnv is only known when the run names it (control)', async () => {
      await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'reviewer', result: { ...result, diff: '', finalText: `key ${custom}` } }]);
      const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-1', `${PREFIX}-reviewer.json`), 'utf8'));
      expect(record.finalText).toBe(`key ${custom}`);
    });
  });

  it('masks finalText in run.json; the .diff stays byte-faithful (the publish gate owns diff secrets)', async () => {
    const token = `glpat-${'B'.repeat(24)}`;
    // Ordinary code that redactTokens would mangle (`password: process.env…` → `[REDACTED]`) but the gate passes.
    const diff = `+  password: process.env.DB_PASSWORD,\n+  const pushToken = opts.pushToken.value;\n`;
    await beginRun(repo, 'TES-1', TS).writeStages([
      { name: 'implementer', result: { ...result, finalText: `Added the deploy key ${token} to config`, diff } },
    ]);
    const file = join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.json`);
    const record = JSON.parse(await readFile(file, 'utf8'));
    expect(record.finalText).not.toContain(token);
    expect(record.finalText).toContain('[REDACTED-GL]');
    expect(await readFile(file.replace(/\.json$/, '.diff'), 'utf8')).toBe(diff);
  });

  it('a stage diff the publish gate would block is withheld and marked, even without omitDiff', () =>
    withWorktree(async (wt) => {
      const token = `ghp_${'D'.repeat(36)}`;
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      await beginRun(repo, 'TES-1', TS).writeStages([
        {
          name: 'implementer',
          result: {
            ...result,
            worktreePath: wt,
            transcript: '{"type":"result"}\n',
            diff: `--- a/src/config.ts\n+++ b/src/config.ts\n+const token = '${token}';\n`,
          },
        },
      ]);
      consoleError.mockRestore();
      const file = join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.json`);
      const record = JSON.parse(await readFile(file, 'utf8'));
      expect(record.diffOmitted).toBe('secret-scan');
      expect(record.finalText).toBe('[withheld: secret-scan]');
      await expect(access(file.replace(/\.json$/, '.diff'))).rejects.toThrow();
      await expect(access(file.replace(/\.json$/, '.bundle'))).rejects.toThrow();
      await expect(access(file.replace(/\.json$/, '.transcript.log'))).rejects.toThrow();
    }),
  );

  it('omitDiff writes the JSON but no .diff, no .bundle and no transcript for any stage (secret-blocked runs)', () =>
    withWorktree(async (wt) => {
      const staged = { ...result, worktreePath: wt, transcript: '{"type":"result"}\n' };
      await beginRun(repo, 'TES-1', TS).writeStages(
        [{ name: 'implementer', result: staged }, { name: 'reviewer', result: staged }],
        { omitDiff: true },
      );
      const files = await recordFiles('TES-1');
      expect(files.filter((f) => f.endsWith('.json'))).toHaveLength(2);
      expect(files.some((f) => f.endsWith('.diff') || f.endsWith('.bundle') || f.endsWith('.transcript.log'))).toBe(false);
      const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.json`), 'utf8'));
      expect(record.diffOmitted).toBe('secret-blocked');
      expect(record.finalText).toBe('[withheld: secret-blocked]');
      const metrics = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(metrics.every((metric) => !Object.hasOwn(metric, 'skillsUsed'))).toBe(true);
    }),
  );

  it.each([
    ['a basic-auth password', 'curl -u service:Ab7xQ9mT4qF2 https://api.example.test/', 'Ab7xQ9mT4qF2'],
    ['a URL password longer than the mask scan', `curl https://user:Zq9${'kQ'.repeat(2100)}@host/x`, 'Zq9'],
  ])('publishes only the command name for a Bash call with %s, nowhere the password', async (_what, command, password) => {
    const line = (o: unknown): string => JSON.stringify(o);
    const traced = buildTrace([
      { ts: 10, line: line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command } }] } }) },
      { ts: 20, line: line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a' }] } }) },
    ], 0)!;
    expect(traced.timing.slowest).toEqual([{ tool: 'Bash', label: 'curl', ms: 10 }]);
    const staged = { ...result, ...traced.timing, trace: traced.trace };
    await beginRun(repo, 'TES-LONG', TS).writeStages([{ name: 'implementer', result: staged }]);
    const dir = join(runsRoot(repo), 'TES-LONG');
    const published = [
      await readFile(join(dir, `${PREFIX}-implementer.trace.json`), 'utf8'),
      await readFile(join(dir, `${PREFIX}-implementer.json`), 'utf8'),
      await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8'),
      renderStepSummary({ taskId: 't', flow: 'f', provider: 'p', outcomes: [{ name: 'implementer', result: staged }], exit: 'completed' }),
    ];
    for (const text of published) {
      expect(text).not.toContain(password);
      expect(text).not.toContain('service:');
      expect(text).toContain('curl');
    }
  });

  it('omitDiff keeps only the numeric timing on the record and metric line (no tool names or labels)', async () => {
    const timing = { modelMs: 10, toolMs: 20, toolCalls: 1, toolErrors: 0, slowest: [{ tool: 'Bash', label: 'echo plain-s3cr3t', ms: 20 }] };
    await beginRun(repo, 'TES-TB', TS).writeStages([{ name: 'implementer', result: { ...result, ...timing } }], { omitDiff: true });
    const recordText = await readFile(join(runsRoot(repo), 'TES-TB', `${PREFIX}-implementer.json`), 'utf8');
    const metrics = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
    for (const text of [recordText, metrics]) {
      expect(text).not.toContain('plain-s3cr3t');
      expect(text).not.toContain('Bash');
    }
    expect(JSON.parse(recordText)).toMatchObject({ modelMs: 10, toolMs: 20, toolCalls: 1, toolErrors: 0, slowest: [{ tool: '', label: '', ms: 20 }] });
    expect(metrics).toContain('"slowest":[{"tool":"","label":"","ms":20}]');
  });

  it("omitDiff 'not-scanned' withholds the same payloads but does not claim a secret block", () =>
    withWorktree(async (wt) => {
      await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result: { ...result, worktreePath: wt } }], { omitDiff: 'not-scanned' });
      const files = await recordFiles('TES-1');
      expect(files.some((f) => f.endsWith('.diff') || f.endsWith('.bundle'))).toBe(false);
      const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.json`), 'utf8'));
      expect(record.diffOmitted).toBe('not-scanned');
      expect(record.finalText).toBe('[withheld: not-scanned]');
    }),
  );

  it('writes a git bundle when worktreePath has a commit', () =>
    withWorktree(async (wt) => {
      await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result: { ...result, worktreePath: wt } }]);
      await expect(access(join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.bundle`))).resolves.toBeUndefined();
    }),
  );

  it('does not write a bundle and does not throw when worktreePath has no commits', () =>
    withWorktree(async (wt) => {
      await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result: { ...result, worktreePath: wt } }]);
      await expect(access(join(runsRoot(repo), 'TES-1', `${PREFIX}-implementer.bundle`))).rejects.toThrow();
    }, { commit: false }),
  );

  it('writeProof masks credential material in outputTail and firstErrorLines', async () => {
    const token = `ghp_${'C'.repeat(36)}`;
    const file = await beginRun(repo, 'TES-1', TS).writeProof({
      command: 'pnpm test',
      exitCode: 1,
      passed: false,
      sha256: 'abc',
      outputTail: `Error: bad token ${token}`,
      firstErrorLines: `FAILED auth.test.ts — bad token ${token}`,
    });
    const proof = JSON.parse(await readFile(file, 'utf8'));
    expect(proof.outputTail).not.toContain(token);
    expect(proof.outputTail).toContain('[REDACTED-GH]');
    expect(proof.firstErrorLines).not.toContain(token);
    expect(proof.firstErrorLines).toContain('[REDACTED-GH]');
  });

  it('writeProof with baseRed records a base_red metric, not a verify one', async () => {
    await beginRun(repo, 'TES-1', TS).writeProof({ ...verResult, passed: false, exitCode: 1 }, { baseRed: true });
    const metrics = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
    expect(JSON.parse(metrics.trim())).toMatchObject({ evt: 'base_red', taskId: 'TES-1', passed: false });
  });

  it('writeProof writes proof.json and metric line', async () => {
    const file = await beginRun(repo, 'TES-1', TS).writeProof(verResult);
    expect(file).toBe(join(runsRoot(repo), 'TES-1', `${PREFIX}.proof.json`));

    const proof = JSON.parse(await readFile(file, 'utf8'));
    expect(proof.command).toBe('pnpm test');
    expect(proof.passed).toBe(true);
    expect(proof.sha256).toBe(verResult.sha256);

    const metrics = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
    expect(JSON.parse(metrics.trim())).toMatchObject({
      evt: 'verify',
      ts: TS,
      taskId: 'TES-1',
      passed: true,
      exitCode: 0,
      sha256: verResult.sha256,
    });
  });

  it('writeVisualProof writes visual-proof.json with artifacts and a metric line', async () => {
    const file = await beginRun(repo, 'TES-1', TS).writeVisualProof(vpResult);
    expect(file).toBe(join(runsRoot(repo), 'TES-1', `${PREFIX}.visual-proof.json`));

    const proof = JSON.parse(await readFile(file, 'utf8'));
    expect(proof.command).toBe('pnpm visual-proof');
    expect(proof.passed).toBe(true);
    expect(proof.sha256).toBe(vpResult.sha256);
    expect(proof.artifacts).toHaveLength(2);
    expect(proof.artifacts[0]).toEqual(vpResult.artifacts[0]);
    expect(proof.artifacts[1]).toEqual(vpResult.artifacts[1]);

    const metrics = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
    expect(JSON.parse(metrics.trim())).toMatchObject({
      evt: 'visual_proof',
      ts: TS,
      taskId: 'TES-1',
      passed: true,
      exitCode: 0,
      sha256: vpResult.sha256,
      artifacts: 2,
    });
  });

  it('writeVisualProof records an artifacts count of 0 when there are no artifacts', async () => {
    await beginRun(repo, 'TES-2', TS).writeVisualProof({
      command: 'pnpm visual-proof',
      exitCode: 1,
      passed: false,
      sha256: 'deadbeef'.repeat(8),
      outputTail: 'no screenshots',
      artifacts: [],
    });
    const metrics = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
    expect(JSON.parse(metrics.trim())).toMatchObject({ evt: 'visual_proof', taskId: 'TES-2', passed: false, exitCode: 1, artifacts: 0 });
  });

  it('labels every stage in the filename and appends one metric line per record', async () => {
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result }]);
    await beginRun(repo, 'TES-1', '2026-06-06T10:01:00.000Z').writeStages([{ name: 'reviewer', result }]);
    expect(await recordFiles('TES-1')).toEqual(
      expect.arrayContaining([`${PREFIX}-implementer.json`, '2026-06-06T10-01-00-000Z-reviewer.json']),
    );

    const metrics = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n');
    expect(metrics).toHaveLength(2);
    expect(JSON.parse(metrics[0]!).stage).toBe('implementer');
    expect(JSON.parse(metrics[1]!).stage).toBe('reviewer');
  });

  it('persistDecisionProbe appends one decision_probe line', async () => {
    await persistDecisionProbe(repo, 'task-1', { model: 'clef-flash', completesFirstTry: 0.7, difficulty: 1.5, difficultyConfidence: 0.6, specClear: 0.9, latencyMs: 120 }, { timestamp: TS });
    const metrics = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n');
    expect(JSON.parse(metrics.at(-1)!)).toMatchObject({ evt: 'decision_probe', ts: TS, taskId: 'task-1', model: 'clef-flash', completesFirstTry: 0.7, difficulty: 1.5, difficultyConfidence: 0.6, specClear: 0.9, latencyMs: 120 });
  });

  it('persistBaseMerge appends one base_merge line', async () => {
    await persistBaseMerge(repo, { repo: 'o/r', pr: 7, base: 'main', outcome: 'conflicted', conflictedFiles: ['a.ts'], resolvedBy: 'agent', round: 'merge-only' }, { timestamp: TS });
    const metrics = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n');
    expect(JSON.parse(metrics.at(-1)!)).toMatchObject({ evt: 'base_merge', ts: TS, repo: 'o/r', pr: 7, base: 'main', outcome: 'conflicted', conflictedFiles: ['a.ts'], resolvedBy: 'agent', round: 'merge-only' });
  });

  it('writeStages records the configured model next to the served one', async () => {
    await beginRun(repo, 'TES-1', TS).writeStages([
      { name: 'implementer', result: { ...result, model: 'claude-sonnet-4-6' }, model: 'claude-fable-5' },
      { name: 'reviewer', result },
    ]);
    const metrics = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n');
    expect(JSON.parse(metrics[0]!)).toMatchObject({ model: 'claude-sonnet-4-6', requestedModel: 'claude-fable-5' });
    expect(JSON.parse(metrics[1]!)).not.toHaveProperty('requestedModel');

    // On the record too, so the run's own file names the routed model (the hub reads these, not metrics.jsonl).
    const taskDir = join(runsRoot(repo), 'TES-1');
    expect(JSON.parse(await readFile(join(taskDir, `${PREFIX}-implementer.json`), 'utf8'))).toMatchObject({
      model: 'claude-sonnet-4-6',
      requestedModel: 'claude-fable-5',
    });
    expect(JSON.parse(await readFile(join(taskDir, `${PREFIX}-reviewer.json`), 'utf8'))).not.toHaveProperty('requestedModel');
  });

  it('one writer gives the stage records, proof.json and visual-proof.json one shared prefix', async () => {
    const writer = beginRun(repo, 'TES-1', TS);
    const proofFile = await writer.writeProof(verResult);
    const visualProofFile = await writer.writeVisualProof(vpResult);
    await writer.writeStages([{ name: 'implementer', result }, { name: 'reviewer', result }]);

    const taskDir = join(runsRoot(repo), 'TES-1');
    expect(proofFile).toBe(join(taskDir, `${PREFIX}.proof.json`));
    expect(visualProofFile).toBe(join(taskDir, `${PREFIX}.visual-proof.json`));
    expect((await recordFiles('TES-1')).filter((n) => n.endsWith('.json'))).toEqual(
      expect.arrayContaining([`${PREFIX}.proof.json`, `${PREFIX}.visual-proof.json`, `${PREFIX}-implementer.json`, `${PREFIX}-reviewer.json`]),
    );
  });

  it('writeStages mirrors the run as one OTLP trace when an exporter is configured', async () => {
    vi.stubEnv('TASKCELL_OTLP_ENDPOINT', 'https://lf.example/api/public/otel');
    vi.stubEnv('LANGFUSE_PUBLIC_KEY', 'pk');
    vi.stubEnv('LANGFUSE_SECRET_KEY', 'sk');
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result }, { name: 'reviewer', result }], { prUrl: 'https://pr/1', flow: 'default', provider: 'claude' });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://lf.example/api/public/otel/v1/traces');
    const spans = (JSON.parse(init.body as string) as { resourceSpans: { scopeSpans: { spans: { name: string }[] }[] }[] }).resourceSpans[0]!.scopeSpans[0]!.spans;
    expect(spans.map((s) => s.name)).toEqual(['TES-1', 'implementer', 'reviewer']);
    // The metric lines on disk are untouched by the mirror.
    const metrics = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n');
    expect(metrics).toHaveLength(2);
  });

  // The deprecated src/index.ts exports, kept for one release: they must land the same bytes in the
  // same place as the writer they forward to, or an external caller's history splits in two formats.
  it('persistStageOutcomes/persistRunRecord still write what the writer writes', async () => {
    await persistStageOutcomes(repo, [{ name: 'implementer', result }, { name: 'reviewer', result }], { timestamp: TS });
    await persistRunRecord(repo, result, { timestamp: TS, label: 'simplifier', requestedModel: 'claude-fable-5' });
    expect((await recordFiles('TES-1')).filter((n) => n.endsWith('.json'))).toEqual([
      `${PREFIX}-implementer.json`,
      `${PREFIX}-reviewer.json`,
      `${PREFIX}-simplifier.json`,
    ]);
    const metrics = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n');
    expect(metrics.map((l) => JSON.parse(l).stage)).toEqual(['implementer', 'reviewer', 'simplifier']);
    expect(JSON.parse(metrics[2]!)).toMatchObject({ requestedModel: 'claude-fable-5' });
  });
});

// The writer and the readers are one module precisely so this round trip holds: what beginRun puts on
// disk is what listRuns/readRun report, with no second implementation of the naming in between.
describe('beginRun → listRuns/readRun round trip', () => {
  it('reports the run once, with its stages, payloads and both proofs', async () => {
    const writer = beginRun(repo, 'TES-1', TS);
    await writer.writeStages(
      [
        { name: 'implementer', result: { ...result, transcript: 'implementer log\n' } },
        { name: 'reviewer', result: { ...result, transcript: 'reviewer log\n' } },
      ],
      { prUrl: 'https://pr/1' },
    );
    await writer.writeProof(verResult);
    await writer.writeVisualProof(vpResult);

    const root = runsRoot(repo);
    const summaries = await listRuns(root);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      taskId: 'TES-1',
      timestamp: TS,
      stages: ['implementer', 'reviewer'],
      anyFailed: false,
      prUrl: 'https://pr/1',
    });
    expect(summaries[0]!.totalCostUsd).toBeCloseTo(0.1);

    const detail = await readRun(root, 'TES-1', TS);
    expect(detail.stages.map((s) => s.record.stage)).toEqual(['implementer', 'reviewer']);
    for (const stage of detail.stages) {
      expect(stage.diff).toBe(result.diff);
      expect(stage.transcript).toBe(`${stage.record.stage} log\n`);
    }
    expect(detail.proof?.sha256).toBe(verResult.sha256);
    expect(detail.visualProof?.artifacts).toHaveLength(2);
  });

  it('labels a run that ended on a provider limit, not a plain failure', async () => {
    const limited = { ...result, taskId: 'TES-2', completed: false, exitReason: 'incomplete' as const, finalText: 'Review unavailable', stoppedBy: 'provider-limit' as const };
    await beginRun(repo, 'TES-2', TS).writeStages([{ name: 'implementer', result: limited }], {});
    await beginRun(repo, 'TES-3', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-3', completed: false, exitReason: 'incomplete' as const, finalText: 'tests failed' } }], {});
    const byId = new Map((await listRuns(runsRoot(repo))).map((r) => [r.taskId, r]));
    expect(byId.get('TES-2')).toMatchObject({ anyFailed: true, stoppedBy: 'provider-limit' });
    expect(byId.get('TES-3')!.stoppedBy).toBeUndefined();
  });

  it('sums the extra attempts of its stages; a run whose stages ran once has none', async () => {
    await beginRun(repo, 'TES-R', TS).writeStages([
      { name: 'implementer', result: { ...result, taskId: 'TES-R', attempts: 3 } },
      { name: 'reviewer', result: { ...result, taskId: 'TES-R', attempts: 2 } },
    ]);
    await beginRun(repo, 'TES-ONCE', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-ONCE' } }]);
    const byId = new Map((await listRuns(runsRoot(repo))).map((r) => [r.taskId, r]));
    expect(byId.get('TES-R')?.extraAttempts).toBe(3);
    expect(byId.get('TES-ONCE')).not.toHaveProperty('extraAttempts');
  });

  it('summarises an agent that stopped to ask: the failed stage and its last reply; a red proof marks verify failed', async () => {
    const asking = { ...result, taskId: 'TES-ASK', completed: false, exitReason: 'incomplete' as const, finalText: 'To finish, I still need: which config file?' };
    const run = beginRun(repo, 'TES-ASK', TS);
    await run.writeProof({ ...verResult, passed: false, exitCode: 1 });
    await run.writeStages([{ name: 'implementer', result: asking }], {});
    await beginRun(repo, 'TES-OK', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-OK' } }], {});
    const byId = new Map((await listRuns(runsRoot(repo))).map((r) => [r.taskId, r]));
    expect(byId.get('TES-ASK')).toMatchObject({ anyFailed: true, failedStage: 'implementer', verifyFailed: true, asked: 'To finish, I still need: which config file?' });
    expect(byId.get('TES-OK')).not.toHaveProperty('asked');
    expect(byId.get('TES-OK')).not.toHaveProperty('failedStage');
    expect(byId.get('TES-OK')).not.toHaveProperty('verifyFailed');
  });

  it('a run that finished but delivered nothing waits on a person: its implementer reply is what it asked', async () => {
    const said = { ...result, taskId: 'TES-NONE', finalText: 'I have not changed anything. To do this I need the database host.' };
    await beginRun(repo, 'TES-NONE', TS).writeStages([{ name: 'implementer', result: said }], { noChanges: true });
    const run = (await listRuns(runsRoot(repo))).find((r) => r.taskId === 'TES-NONE');
    expect(run?.asked).toBe('I have not changed anything. To do this I need the database host.');
  });

  it('keeps a run failed when one failed stage is genuine and another stopped on a provider limit', async () => {
    const failed = { ...result, taskId: 'TES-MIXED', completed: false, exitReason: 'error' as const, finalText: 'tests failed' };
    const limited = { ...failed, finalText: 'provider stopped', stoppedBy: 'provider-limit' as const };
    await beginRun(repo, 'TES-MIXED', TS).writeStages([
      { name: 'implementer', result: failed },
      { name: 'reviewer', result: limited },
    ]);
    expect((await listRuns(runsRoot(repo))).find((run) => run.taskId === 'TES-MIXED')).toMatchObject({ anyFailed: true });
    expect((await listRuns(runsRoot(repo))).find((run) => run.taskId === 'TES-MIXED')?.stoppedBy).toBeUndefined();
  });

  it('agent prose quoting a limit stays a plain failure: only the recorded flag counts', async () => {
    const prose = [
      'added handling for `rate_limit_error` and a test for HTTP 429; still to do: the retry banner',
      "You've hit your session limit · resets 9pm (UTC)",
      'usage limit reached',
    ];
    for (const [i, finalText] of prose.entries()) {
      const taskId = `TES-P${i}`;
      await beginRun(repo, taskId, TS).writeStages([{ name: 'implementer', result: { ...result, taskId, completed: false, exitReason: 'incomplete' as const, finalText } }], {});
    }
    const summaries = (await listRuns(runsRoot(repo))).filter((r) => r.taskId.startsWith('TES-P'));
    expect(summaries).toHaveLength(prose.length);
    for (const s of summaries) {
      expect(s.anyFailed).toBe(true);
      expect(s.stoppedBy).toBeUndefined();
    }
  });

  it('readRun still finds a proof file stamped earlier than the stage records (pre-shared-timestamp runs)', async () => {
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result }]);
    // 90s before the stage records — inside the 10-minute fallback window, as a run persisted before
    // one timestamp was shared across the proof writers and the stage writer leaves on disk.
    const proofFile = await beginRun(repo, 'TES-1', '2026-06-06T09:58:30.000Z').writeProof(verResult);
    expect(proofFile).toBe(join(runsRoot(repo), 'TES-1', '2026-06-06T09-58-30-000Z.proof.json'));

    const detail = await readRun(runsRoot(repo), 'TES-1', TS);
    expect(detail.proof?.sha256).toBe(verResult.sha256);
  });

  it('listRuns re-parses after a new record: the fingerprint cache does not pin a stale list', async () => {
    const root = runsRoot(repo);
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result }]);
    expect(await listRuns(root)).toHaveLength(1);
    // Cached: the same tree yields the very same array instance.
    expect(await listRuns(root)).toBe(await listRuns(root));

    await beginRun(repo, 'TES-1', '2026-06-06T11:00:00.000Z').writeStages([{ name: 'implementer', result }]);
    const after = await listRuns(root);
    expect(after.map((s) => s.timestamp)).toEqual(['2026-06-06T11:00:00.000Z', TS]);
  });

  it('readRun rejects a task id that escapes the runs root', async () => {
    await expect(readRun(runsRoot(repo), '../../etc', TS)).rejects.toThrow('invalid task id');
  });

  it('listRuns skips a record file that is not parseable JSON', async () => {
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'implementer', result }]);
    await writeFile(join(runsRoot(repo), 'TES-1', `${PREFIX}-truncated.json`), '{"taskId":');
    const summaries = await listRuns(runsRoot(repo));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.stages).toEqual(['implementer']);
  });
});

describe('committed symlinks under .vanguard', () => {
  const proof = verResult;
  let outside: string;
  beforeEach(async () => {
    outside = await mkdtemp(join(tmpdir(), 'vg-runstore-outside-'));
  });
  afterEach(async () => {
    await rm(outside, { recursive: true, force: true });
  });

  it('refuses to write records through a symlinked .taskcell/runs and leaves the target untouched', async () => {
    await mkdir(join(repo, '.taskcell'));
    await symlink(outside, runsRoot(repo));
    await expect(beginRun(repo, 'gh-o-r-1', TS).writeProof(proof)).rejects.toThrow(/symlink/);
    await expect(beginRun(repo, 'gh-o-r-1', TS).writeStages([{ name: 'implementer', result }])).rejects.toThrow(/symlink/);
    expect(await readdir(outside)).toEqual([]);
  });

  it('refuses to append through a symlinked metrics.jsonl', async () => {
    const victim = join(outside, 'victim.rc');
    await writeFile(victim, 'export X=1\n');
    await mkdir(runsRoot(repo), { recursive: true });
    await symlink(victim, join(repo, '.taskcell', 'runs', 'metrics.jsonl'));
    await expect(beginRun(repo, 'gh-o-r-2', TS).writeProof(proof)).rejects.toThrow(/symlink/);
    expect(await readFile(victim, 'utf8')).toBe('export X=1\n');
  });

  it('still writes on a real .taskcell/runs', async () => {
    const file = await beginRun(repo, 'gh-o-r-3', TS).writeProof(proof);
    expect(file.startsWith(join(repo, '.taskcell', 'runs', 'gh-o-r-3'))).toBe(true);
  });
});

describe('persisted review verdict (T5–T9)', () => {
  const finding = { severity: 'high', kind: 'security', title: 'credential', evidence: 'unsafe' };
  const text = '<findings>' + JSON.stringify({ findings: [finding] }) + '</findings>';
  it('persists and round-trips reviewer findings, leaving other/legacy stages unchanged', async () => {
    await beginRun(repo, 'TES-1', TS).writeStages([
      { name: 'reviewer', result: { ...result, finalText: text } },
      { name: 'implementer', result },
      { name: 'conformance', result: { ...result, finalText: text } },
    ]);
    const detail = await readRun(runsRoot(repo), 'TES-1', TS);
    expect(detail.stages.find((s) => s.record.stage === 'reviewer')?.record).toMatchObject({ verdict: 'changes', findings: [finding] });
    expect(detail.stages.find((s) => s.record.stage === 'conformance')?.record.verdict).toBe('changes');
    const legacy = detail.stages.find((s) => s.record.stage === 'implementer')!.record;
    expect(legacy).not.toHaveProperty('verdict');
    expect(legacy).not.toHaveProperty('findings');
  });
  it('withholds findings with the diff but retains the verdict', async () => {
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'reviewer', result: { ...result, finalText: text } }], { omitDiff: true });
    const record = (await readRun(runsRoot(repo), 'TES-1', TS)).stages[0]!.record;
    expect(record.verdict).toBe('changes');
    expect(record).not.toHaveProperty('findings');
    expect(record.finalText).toBe('[withheld: secret-blocked]');
  });
  it('redacts finding title/evidence after deriving the raw verdict', async () => {
    vi.stubEnv('ACME_KEY', 'critical-secret-credential-value');
    try {
      const finalText = '<findings>' + JSON.stringify({ findings: [{ severity: 'high', kind: 'security', title: 'critical-secret-credential-value', evidence: 'critical-secret-credential-value' }] }) + '</findings>';
      await beginRun(repo, 'TES-1', TS, { secretEnvVars: ['ACME_KEY'] }).writeStages([{ name: 'reviewer', result: { ...result, finalText } }]);
      const record = (await readRun(runsRoot(repo), 'TES-1', TS)).stages[0]!.record;
      expect(record.findings?.[0]?.title).not.toContain('critical-secret-credential-value');
      expect(record.findings?.[0]?.evidence).not.toContain('critical-secret-credential-value');
      expect(record.verdict).toBe('changes');
      // Prose fallback: the only severity keyword is inside the credential. Deriving from
      // redacted text would incorrectly pass, even though the incomplete raw reply blocks.
      await beginRun(repo, 'TES-1', TS, { secretEnvVars: ['ACME_KEY'] }).writeStages([
        { name: 'reviewer', result: { ...result, completed: false, finalText: 'critical-secret-credential-value' } },
      ]);
      const rawVerdict = (await readRun(runsRoot(repo), 'TES-1', TS)).stages[0]!.record;
      expect(rawVerdict.finalText).not.toContain('critical');
      expect(rawVerdict.verdict).toBe('changes');
    } finally { vi.unstubAllEnvs(); }
  });
  it('pins verdict stage names and omits empty findings', async () => {
    expect(VERDICT_STAGES).toEqual(new Set([STAGE.REVIEWER, STAGE.CONFORMANCE]));
    await beginRun(repo, 'TES-1', TS).writeStages([{ name: 'reviewer', result }]);
    const record = (await readRun(runsRoot(repo), 'TES-1', TS)).stages[0]!.record;
    expect(record.verdict).toBe('incomplete');
    expect(record).not.toHaveProperty('findings');
  });
});

describe('listRuns — ranOn (fallback chain)', () => {
  it('names the entry an implementer moved to and the entries it passed over; a plain pick has no ranOn', async () => {
    await beginRun(repo, 'TES-FB', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-FB' }, model: 'm1' }], {
      modelPicks: { implementer: { provider: 'cursor', model: 'm1', pick: 'skip-limit', skipped: [{ entry: 'claude/', until: '2026-06-06T11:00:00.000Z' }, { entry: 'codex/' }] } },
    });
    await beginRun(repo, 'TES-PL', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-PL' } }], {
      modelPicks: { implementer: { provider: 'claude', pick: 'config' } },
    });
    const byId = new Map((await listRuns(runsRoot(repo))).map((r) => [r.taskId, r]));
    expect(byId.get('TES-FB')?.ranOn).toEqual({ entry: 'cursor/m1', pick: 'skip-limit', skipped: ['claude/ until 2026-06-06T11:00:00.000Z', 'codex/'] });
    expect(byId.get('TES-PL')).not.toHaveProperty('ranOn');
  });
});

describe('beginRun — proxy credential', () => {
  it('records the credential index and switch note, and omits them when absent', async () => {
    await beginRun(repo, 'TES-LC', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-LC' } }], {
      llmCredential: { index: 2, of: 3, note: '1 of 3 hit a plan limit; continuing on credential 2' },
    });
    const record = JSON.parse(await readFile(join(runsRoot(repo), 'TES-LC', `${PREFIX}-implementer.json`), 'utf8'));
    expect(record.llmCredential).toEqual({ index: 2, of: 3, note: '1 of 3 hit a plan limit; continuing on credential 2' });
    await beginRun(repo, 'TES-LN', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'TES-LN' } }]);
    const plain = JSON.parse(await readFile(join(runsRoot(repo), 'TES-LN', `${PREFIX}-implementer.json`), 'utf8'));
    expect(plain.llmCredential).toBeUndefined();
  });
});

describe('run summary', () => {
  const PR = 'https://github.com/o/r/pull/9';
  it('is recorded on the run detail and replaced by a revision round', async () => {
    await beginRun(repo, 'gh-9', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'gh-9' } }], { prUrl: PR, summary: '- first' });
    expect((await readRun(runsRoot(repo), 'gh-9', TS)).summary).toBe('- first');
    await replaceRunSummary(repo, PR, '- second');
    expect((await readRun(runsRoot(repo), 'gh-9', TS)).summary).toBe('- second');
    await replaceRunSummary(repo, PR, undefined);
    expect((await readRun(runsRoot(repo), 'gh-9', TS)).summary).toBeUndefined();
  });

  it('rewrites each record atomically: a fresh file renamed over the old one, no temp file left behind', async () => {
    await beginRun(repo, 'gh-9', TS).writeStages([{ name: 'implementer', result: { ...result, taskId: 'gh-9' } }], { prUrl: PR, summary: '- first' });
    const dir = join(runsRoot(repo), 'gh-9');
    const before = await readdir(dir);
    const records = before.filter((f) => f.endsWith('.json'));
    expect(records.length).toBeGreaterThan(0);
    const inodes = await Promise.all(records.map(async (f) => (await stat(join(dir, f))).ino));
    await replaceRunSummary(repo, PR, '- second');
    // An in-place write keeps the inode; temp file + rename gives every rewritten record a new one.
    const after = await Promise.all(records.map(async (f) => (await stat(join(dir, f))).ino));
    after.forEach((ino, i) => expect(ino).not.toBe(inodes[i]));
    expect((await readdir(dir)).sort()).toEqual([...before].sort());
    expect((await readRun(runsRoot(repo), 'gh-9', TS)).summary).toBe('- second');
  });
});
