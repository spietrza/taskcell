import { createHash } from 'node:crypto';

/** One fixed task: a real fix from a public repo, replayed from the commit before it. */
export interface BenchmarkTask {
  id: string;
  /** `owner/name` on GitHub. */
  repo: string;
  /** Full SHA the agent starts from (the parent of the upstream fix). */
  baseCommit: string;
  /** The task text the agent is given. */
  issue: string;
  acceptance: {
    /** Commit holding the upstream fix; only its `testFile` is read (never shown to the agent). */
    fixCommit: string;
    /** Path of the test file at `fixCommit`, written over the agent's tree and run with `node --test`. */
    testFile: string;
    /** `--test-name-pattern` narrowing the run to the tests the fix added (some files have unrelated failures). */
    testNamePattern?: string;
  };
  /** Shell command run once in the sandbox before the agent starts (dependencies). */
  install?: string;
}

export interface BenchmarkCorpus {
  version: string;
  tasks: BenchmarkTask[];
}

/** What one agent attempt at one task produced. */
export interface BenchmarkRun {
  resolved: boolean;
  costUsd?: number;
  /** Repair rounds used: re-prompts after the acceptance check failed. */
  reviewRounds: number;
}

/** Spend and rounds a runner has incurred so far; it updates this as it goes so a late error cannot erase them. */
export interface BenchmarkProgress {
  costUsd: number;
  reviewRounds: number;
}

export type BenchmarkRunner = (model: string, task: BenchmarkTask, progress: BenchmarkProgress) => Promise<BenchmarkRun>;

/** The `node --test` flags the acceptance check runs with: TAP output carries the executed-test counts parsed below. */
export function acceptanceNodeArgs(task: BenchmarkTask): string[] {
  return ['--test-reporter=tap', ...(task.acceptance.testNamePattern !== undefined ? [`--test-name-pattern=${task.acceptance.testNamePattern}`] : [])];
}

/** Passed only when node exited 0 AND at least one test ran and none failed: a filter matching nothing is not a pass. */
export function acceptancePassed(exitCode: number | undefined, stdout: string): boolean {
  const count = (name: string): number => Number(new RegExp(`^# ${name} (\\d+)`, 'm').exec(stdout)?.[1] ?? 0);
  return exitCode === 0 && count('pass') >= 1 && count('fail') === 0;
}

export interface ModelResult {
  model: string;
  tasks: number;
  resolved: number;
  resolveRate: number;
  costUsd: number;
  reviewRounds: number;
  perTask: Array<{ id: string; resolved: boolean; costUsd?: number; reviewRounds: number; error?: string }>;
}

export interface BenchmarkReport {
  corpusVersion: string;
  corpusHash: string;
  repos: string[];
  models: ModelResult[];
}

/** Stable hash of the task content, so a report names exactly which corpus produced it. */
export function benchmarkHash(corpus: BenchmarkCorpus): string {
  const tasks = [...corpus.tasks].sort((a, b) => a.id.localeCompare(b.id));
  return `sha256:${createHash('sha256').update(JSON.stringify({ version: corpus.version, tasks })).digest('hex')}`;
}

/** Run every task once per model; a runner error counts the task as unresolved instead of aborting the run. */
export async function runBenchmark(corpus: BenchmarkCorpus, models: string[], run: BenchmarkRunner): Promise<BenchmarkReport> {
  const results: ModelResult[] = [];
  for (const model of models) {
    const perTask: ModelResult['perTask'] = [];
    for (const task of corpus.tasks) {
      const progress: BenchmarkProgress = { costUsd: 0, reviewRounds: 0 };
      try {
        const r = await run(model, task, progress);
        perTask.push({ id: task.id, resolved: r.resolved, reviewRounds: r.reviewRounds, ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}) });
      } catch (e) {
        perTask.push({ id: task.id, resolved: false, reviewRounds: progress.reviewRounds, ...(progress.costUsd > 0 ? { costUsd: progress.costUsd } : {}), error: e instanceof Error ? e.message : String(e) });
      }
    }
    const resolved = perTask.filter((t) => t.resolved).length;
    results.push({
      model,
      tasks: perTask.length,
      resolved,
      resolveRate: perTask.length === 0 ? 0 : resolved / perTask.length,
      costUsd: perTask.reduce((n, t) => n + (t.costUsd ?? 0), 0),
      reviewRounds: perTask.reduce((n, t) => n + t.reviewRounds, 0),
      perTask,
    });
  }
  return { corpusVersion: corpus.version, corpusHash: benchmarkHash(corpus), repos: [...new Set(corpus.tasks.map((t) => t.repo))].sort(), models: results };
}

export function formatBenchmarkReport(report: BenchmarkReport): string {
  const lines = [
    `Benchmark corpus ${report.corpusVersion} (${report.corpusHash.slice(0, 19)}), repos: ${report.repos.join(', ')}`,
    '',
    '| model | resolved | resolve rate | cost (USD) | review rounds |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const m of report.models) {
    lines.push(`| ${m.model} | ${m.resolved}/${m.tasks} | ${(m.resolveRate * 100).toFixed(1)}% | ${m.costUsd.toFixed(2)} | ${m.reviewRounds} |`);
  }
  for (const m of report.models) {
    for (const t of m.perTask) if (t.error !== undefined) lines.push(`${m.model} ${t.id}: error: ${t.error}`);
  }
  return lines.join('\n');
}

export function parseBenchmarkCorpus(text: string): BenchmarkCorpus {
  const raw = JSON.parse(text) as Partial<BenchmarkCorpus>;
  if (typeof raw.version !== 'string' || !Array.isArray(raw.tasks)) throw new Error('benchmark corpus: expected {version, tasks[]}');
  for (const t of raw.tasks) {
    if (typeof t?.id !== 'string' || typeof t.repo !== 'string' || !/^[0-9a-f]{40}$/.test(t.baseCommit ?? '') || typeof t.issue !== 'string' ||
      !/^[0-9a-f]{40}$/.test(t.acceptance?.fixCommit ?? '') || typeof t.acceptance?.testFile !== 'string') {
      throw new Error(`benchmark corpus: invalid task ${JSON.stringify((t as { id?: unknown } | undefined)?.id)}`);
    }
  }
  return raw as BenchmarkCorpus;
}
