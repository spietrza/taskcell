import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import pino from 'pino';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { literalPrompt } from '../context/prompt-engine.js';
import { runAgent } from '../core/taskcell.js';
import { estimatedCostUsd } from '../core/run-metric.js';
import { trustedTestCommand } from '../evals/agentic-runner.js';
import { BENCHMARK_CORPUS } from '../evals/benchmark/corpus.js';
import { acceptanceNodeArgs, acceptancePassed, formatBenchmarkReport, parseBenchmarkCorpus, runBenchmark } from '../evals/benchmark.js';
import type { BenchmarkCorpus, BenchmarkRun, BenchmarkRunner, BenchmarkTask } from '../evals/benchmark.js';
import { openRunEnvironment } from '../runners/run-environment.js';
import { openAgentSession } from '../runners/agent-session.js';
import { parseBenchModel } from './eval-reviewer-bench.js';
import type { Command } from './args.js';

type EvalCommand = Extract<Command, { kind: 'eval' }>;

/** Re-prompts after a failed acceptance check before the task counts as unresolved. */
export const BENCHMARK_MAX_ROUNDS = 2;

export interface BenchmarkDeps {
  corpus?: BenchmarkCorpus;
  run?: BenchmarkRunner;
  /** Read `path` at `commit` in `repo` (default: a shallow git fetch of that commit on the host). */
  fetchFile?: (repo: string, commit: string, path: string) => Promise<string>;
}

async function gitFile(repo: string, commit: string, path: string): Promise<string> {
  const dir = await checkoutAt(repo, commit);
  try {
    return await readFile(join(dir, path), 'utf8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A fresh checkout of `repo` at exactly `commit` on a local `main`; removed again if setup fails part way. */
async function checkoutAt(repo: string, commit: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'taskcell-benchmark-'));
  try {
    const git = (...args: string[]) => execa('git', ['-C', dir, '-c', 'user.name=bench', '-c', 'user.email=bench@localhost', ...args]);
    await git('init', '-q', '-b', 'main');
    await git('fetch', '-q', '--depth', '1', `https://github.com/${repo}.git`, commit);
    await git('checkout', '-q', 'FETCH_HEAD');
    await git('checkout', '-q', '-B', 'main');
    return dir;
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}

/** Progress logs go to stderr: stdout carries only the report, so `--json` stays one parseable document. */
const stderrLogger = pino({ level: 'info' }, pino.destination(2));

function makeRunner(deps: BenchmarkDeps): BenchmarkRunner {
  const fetchFile = deps.fetchFile ?? gitFile;
  return async (spec, task: BenchmarkTask, progress): Promise<BenchmarkRun> => {
    const { provider, model } = parseBenchModel(spec);
    const testSource = await fetchFile(task.repo, task.acceptance.fixCommit, task.acceptance.testFile);
    const check = (cwd: string): string => trustedTestCommand({ [task.acceptance.testFile]: testSource }, cwd, acceptanceNodeArgs(task));
    const dir = await checkoutAt(task.repo, task.baseCommit);
    const closers: Array<() => Promise<void>> = [() => rm(dir, { recursive: true, force: true })];
    try {
      const env = await openRunEnvironment({ choice: { provider }, egress: true, llmProxy: false });
      closers.push(() => env.close());
      const session = await openAgentSession({ choice: { provider }, repoPath: dir, ...(env.auth !== undefined ? { auth: env.auth } : {}), sandboxContext: env.sandbox });
      closers.push(() => session.close());
      const ctx = await session.prepare({ taskId: `benchmark-${task.id}`, localRepoPath: dir, baseBranch: 'main', start: 'base', logger: stderrLogger });
      if (task.install !== undefined) await ctx.sandbox.exec(`cd /workspace && ${task.install}`, { timeoutMs: 300_000, loginShell: false });
      let prompt = `${task.issue}\n\nWhen done, write <promise>COMPLETE</promise>.`;
      for (;;) {
        const result = await runAgent(ctx, { ...literalPrompt(prompt), agent: session.agents.agent, ...(model !== undefined ? { model } : {}) });
        progress.costUsd += result.costUsd ?? estimatedCostUsd(result) ?? 0;
        // Run on a throwaway copy so the acceptance file never lands in the tree the agent edits.
        const tests = await ctx.sandbox.exec(
          `d=$(mktemp -d) && cp -a /workspace/. "$d" && (${check('"$d"')}); s=$?; rm -rf -- "$d"; exit $s`,
          { timeoutMs: 120_000, loginShell: false },
        );
        const resolved = acceptancePassed(tests.exitCode, tests.stdout);
        if (resolved || progress.reviewRounds >= BENCHMARK_MAX_ROUNDS) return { resolved, costUsd: progress.costUsd, reviewRounds: progress.reviewRounds };
        progress.reviewRounds++;
        prompt = `The acceptance checks for this task fail. Fix the code so they pass.\n\nTask: ${task.issue}\n\nOutput:\n${`${tests.stdout}\n${tests.stderr}`.slice(-4000)}\n\nWhen done, write <promise>COMPLETE</promise>.`;
      }
    } finally {
      // Every resource is released even when an earlier close throws; the first failure is rethrown.
      let failure: unknown;
      for (const close of closers.reverse()) {
        try { await close(); } catch (e) { failure ??= e; }
      }
      if (failure !== undefined) throw failure;
    }
  };
}

/**
 * Check the corpus itself: on the host, every task's acceptance test must fail at its pinned base commit and
 * pass at the upstream fix. Returns one line per violation (empty = the corpus is sound).
 */
export async function validateBenchmarkCorpus(corpus: BenchmarkCorpus, deps: BenchmarkDeps = {}): Promise<string[]> {
  const fetchFile = deps.fetchFile ?? gitFile;
  const problems: string[] = [];
  for (const task of corpus.tasks) {
    const testSource = await fetchFile(task.repo, task.acceptance.fixCommit, task.acceptance.testFile);
    for (const [label, commit, expectPass] of [['base', task.baseCommit, false], ['fix', task.acceptance.fixCommit, true]] as const) {
      const dir = await checkoutAt(task.repo, commit);
      try {
        if (task.install !== undefined) await execa('sh', ['-c', task.install], { cwd: dir });
        await writeFile(join(dir, task.acceptance.testFile), testSource);
        const r = await execa('node', ['--test', ...acceptanceNodeArgs(task), task.acceptance.testFile], { cwd: dir, reject: false });
        if (acceptancePassed(r.exitCode, r.stdout) !== expectPass) problems.push(`${task.id}: acceptance ${expectPass ? 'fails' : 'passes'} at ${label} ${commit.slice(0, 7)}`);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
  return problems;
}

const loadCorpus = async (cmd: EvalCommand): Promise<BenchmarkCorpus> =>
  cmd.benchCorpus !== undefined ? parseBenchmarkCorpus(await readFile(cmd.benchCorpus, 'utf8')) : BENCHMARK_CORPUS;

/** `eval --benchmark`: run the fixed cross-repo corpus once per `provider/model` and print resolve rate, cost and review rounds. */
export async function benchmarkCommand(cmd: EvalCommand, deps: BenchmarkDeps = {}): Promise<void> {
  if (cmd.benchValidate === true) {
    const problems = await validateBenchmarkCorpus(deps.corpus ?? await loadCorpus(cmd), deps);
    for (const p of problems) console.error(p);
    if (problems.length > 0) process.exitCode = 1;
    else console.log('benchmark corpus ok: every acceptance check fails at its base and passes at the fix');
    return;
  }
  const specs = (cmd.benchModels ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (specs.length === 0) throw new Error('benchmark: pass --bench-models provider/model[,provider/model…] (e.g. claude/claude-opus-5-5)');
  for (const s of specs) parseBenchModel(s);
  const corpus = deps.corpus ?? await loadCorpus(cmd);
  const report = await runBenchmark(corpus, specs, deps.run ?? makeRunner(deps));
  console.log(cmd.json ? JSON.stringify(report, null, 2) : formatBenchmarkReport(report));
}
