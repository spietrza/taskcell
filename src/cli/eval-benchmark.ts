import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import pino from 'pino';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import { literalPrompt } from '../context/prompt-engine.js';
import { runAgent } from '../core/taskcell.js';
import type { RunContext } from '../core/taskcell.js';
import { shellQuote } from '../agents/shell.js';
import { estimatedCostUsd } from '../core/run-metric.js';
import { trustedTestCommand } from '../evals/agentic-runner.js';
import { BENCHMARK_CORPUS } from '../evals/benchmark/corpus.js';
import { ACCEPTANCE_ISOLATE, ACCEPTANCE_REPORTER, acceptanceNodeArgs, acceptancePassed, baseFailureProblem, formatBenchmarkReport, isRepoRelativePath, parseAcceptance, parseBenchmarkCorpus, runBenchmark } from '../evals/benchmark.js';
import type { AcceptanceResult, BenchmarkCorpus, BenchmarkRun, BenchmarkRunner, BenchmarkTask } from '../evals/benchmark.js';
import { openRunEnvironment } from '../runners/run-environment.js';
import { openAgentSession } from '../runners/agent-session.js';
import type { AgentSession, AgentSessionOptions } from '../runners/agent-session.js';
import { DockerSandboxProvider, sandboxImage } from '../sandbox/docker.js';
import { egressEnv } from '../sandbox/egress-proxy.js';
import { resolveSandboxProfile } from '../sandbox/limits.js';
import { startSandboxContext } from '../sandbox/sandbox-context.js';
import type { IsolatedSandboxProvider } from '../sandbox/provider.js';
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

/**
 * The pinned blob at `path` in `commit`'s tree, read from git objects and never from a checkout: `path` must be a
 * normalized repository-relative path naming a regular file (not a symlink, submodule or directory).
 */
async function gitFile(repo: string, commit: string, path: string): Promise<string> {
  if (!isRepoRelativePath(path)) throw new Error(`acceptance file ${JSON.stringify(path)} is not a normalized repository-relative path`);
  const dir = await mkdtemp(join(tmpdir(), 'taskcell-benchmark-'));
  try {
    const git = (...args: string[]) => execa('git', ['-C', dir, ...args], { stripFinalNewline: false });
    await git('init', '-q', '--bare');
    await git('fetch', '-q', '--depth', '1', `https://github.com/${repo}.git`, commit);
    const entry = (await git('ls-tree', '-z', commit, '--', path)).stdout;
    const [head, blob] = /^(?:100644|100755) blob ([0-9a-f]{40,64})\t/.exec(entry) ?? [];
    if (blob === undefined || entry !== `${head}${path}\0`) throw new Error(`acceptance file ${path} is not a regular file at ${commit.slice(0, 7)}`);
    return (await git('cat-file', 'blob', blob)).stdout;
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

/** Where the feedback run's reporter is written in the agent's sandbox: outside the tree under test. */
const REPORTER_PATH = '/tmp/taskcell-acceptance/reporter.mjs';
/** Root-only (0700) dir holding the grading reporter and the isolating preload. */
export const GRADING_DIR = '/tmp/taskcell-grading';

const writeFileCommand = (content: string, path: string): string => `printf %s ${shellQuote(Buffer.from(content).toString('base64'))} | base64 -d > ${shellQuote(path)}`;

function acceptanceFiles(task: BenchmarkTask, testSource: string): Record<string, string> {
  if (!isRepoRelativePath(task.acceptance.testFile)) throw new Error(`acceptance file ${JSON.stringify(task.acceptance.testFile)} is not a normalized repository-relative path`);
  return { [task.acceptance.testFile]: testSource };
}

/**
 * The grading command, run as root in a sandbox with no model credentials. The runner, its reporter (holding the stdin
 * nonce) and the test child running the pinned acceptance file and its assertions all run as root from the root-only
 * `dir`. The test child preloads {@link ACCEPTANCE_ISOLATE}, so the code under test loads only in a separate process
 * dropped to the owner of `cwd` and is called across IPC: it cannot patch the assertions, read the nonce or `dir`,
 * signal or trace the runner, or write the runner's output.
 */
export function acceptanceGradeCommand(task: BenchmarkTask, testSource: string, dir = GRADING_DIR, cwd = '/workspace'): string {
  const reporter = `${dir}/reporter.mjs`;
  const isolate = `${dir}/isolate.mjs`;
  return [
    `umask 077 && rm -rf -- ${shellQuote(dir)} && mkdir -- ${shellQuote(dir)}`,
    writeFileCommand(ACCEPTANCE_REPORTER, reporter),
    writeFileCommand(ACCEPTANCE_ISOLATE, isolate),
    'umask 022',
    trustedTestCommand(acceptanceFiles(task, testSource), cwd, [`--import=${isolate}`, ...acceptanceNodeArgs(task, reporter)]),
  ].join(' && ');
}

/**
 * Run `task`'s acceptance check in `sandbox` and read the verdict from the trusted reporter's nonce-tagged line; the
 * nonce goes in on stdin, so code under test cannot print a matching line. `grade`: the privilege-separated
 * {@link acceptanceGradeCommand} on `/workspace` (a grading sandbox only). Otherwise feedback for the agent, run in its
 * own sandbox on a throwaway copy so the acceptance file never lands in the tree the agent edits.
 */
async function runAcceptance(sandbox: IsolatedSandboxProvider, task: BenchmarkTask, testSource: string, grade: boolean): Promise<{ result?: AcceptanceResult; output: string }> {
  const nonce = randomBytes(16).toString('hex');
  let command: string;
  if (grade) {
    command = acceptanceGradeCommand(task, testSource);
  } else {
    const reporter = `mkdir -p -- ${shellQuote(dirname(REPORTER_PATH))} && ${writeFileCommand(ACCEPTANCE_REPORTER, REPORTER_PATH)}`;
    const check = trustedTestCommand(acceptanceFiles(task, testSource), '"$d"', acceptanceNodeArgs(task, REPORTER_PATH));
    command = `${reporter} && d=$(mktemp -d) && cp -a /workspace/. "$d" && (${check}); s=$?; rm -rf -- "$d"; exit $s`;
  }
  const r = await sandbox.exec(command, { input: nonce, timeoutMs: 120_000, loginShell: false, ...(grade ? { user: '0' } : {}) });
  const result = parseAcceptance(nonce, r.stdout);
  return { ...(result !== undefined ? { result } : {}), output: `${r.stdout}\n${r.stderr}` };
}

async function install(sandbox: IsolatedSandboxProvider, task: BenchmarkTask): Promise<void> {
  if (task.install === undefined) return;
  const r = await sandbox.exec(`cd /workspace && ${task.install}`, { timeoutMs: 300_000, loginShell: false });
  if (r.exitCode !== 0) throw new Error(`install failed (exit ${r.exitCode}): ${`${r.stdout}\n${r.stderr}`.slice(-1000)}`);
}

/** Run every closer, last first, even when one throws; rethrow the first failure. */
async function closeAll(closers: Array<() => Promise<void>>): Promise<void> {
  let failure: unknown;
  for (const close of closers.reverse()) {
    try { await close(); } catch (e) { failure ??= e; }
  }
  if (failure !== undefined) throw failure;
}

/**
 * Open the agent's sandbox on `dir`'s `main`, run the task's install there and pass it to `fn`; every resource is released
 * after, even when an earlier close throws (the first failure is rethrown). A failed install is an error, not a result.
 */
async function withSandbox<T>(choice: AgentSessionOptions['choice'], dir: string, taskId: string, task: BenchmarkTask, fn: (ctx: RunContext, session: AgentSession) => Promise<T>): Promise<T> {
  const closers: Array<() => Promise<void>> = [];
  try {
    const env = await openRunEnvironment({ choice, egress: true, llmProxy: false });
    closers.push(() => env.close());
    const session = await openAgentSession({ choice, repoPath: dir, ...(env.auth !== undefined ? { auth: env.auth } : {}), sandboxContext: env.sandbox });
    closers.push(() => session.close());
    const ctx = await session.prepare({ taskId, localRepoPath: dir, baseBranch: 'main', start: 'base', logger: stderrLogger });
    await install(ctx.sandbox, task);
    return await fn(ctx, session);
  } finally {
    await closeAll(closers);
  }
}

/**
 * A sandbox for grading and corpus validation: no agent session, no model credentials or preflight, `dir` copied to
 * `/workspace` and the task installed. It may setuid (SETUID/SETGID), so {@link acceptanceGradeCommand}'s test children
 * can start the code under test as the run user. Every process the install left behind is killed before `fn` runs.
 */
async function withGradingSandbox<T>(dir: string, task: BenchmarkTask, fn: (sandbox: IsolatedSandboxProvider) => Promise<T>): Promise<T> {
  const closers: Array<() => Promise<void>> = [];
  try {
    const context = await startSandboxContext({ egress: true, llmProxy: false });
    closers.push(() => context.destroy());
    const profile = resolveSandboxProfile(process.env);
    const sandbox = new DockerSandboxProvider({
      image: sandboxImage(),
      ...(context.network !== undefined ? { network: context.network } : {}),
      ...(context.proxyUrl !== undefined ? { env: egressEnv(context.proxyUrl) } : {}),
      profile: { ...profile, security: { ...profile.security, capAdd: [...profile.security.capAdd, 'SETUID', 'SETGID'] } },
    });
    closers.push(() => sandbox.destroy());
    await sandbox.start();
    await sandbox.copyIn(dir, '/workspace');
    await install(sandbox, task);
    // As the run user: signals every other process it owns, so nothing can swap the acceptance file once root writes it.
    await sandbox.exec('kill -9 -1; kill -9 -1; true', { loginShell: false });
    return await fn(sandbox);
  } finally {
    await closeAll(closers);
  }
}

/** Commit the agent's copied-back tree and fast-forward `dir`'s `main` to it, so a fresh sandbox can be cut from it. */
async function commitWork(dir: string, worktree: string): Promise<void> {
  const git = (cwd: string, ...args: string[]) =>
    execa('git', ['-C', cwd, '-c', 'user.name=bench', '-c', 'user.email=bench@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args]);
  await git(worktree, 'add', '-A');
  await git(worktree, 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'benchmark: agent work');
  await git(dir, 'merge', '-q', '--ff-only', (await git(worktree, 'rev-parse', 'HEAD')).stdout.trim());
}

function makeRunner(deps: BenchmarkDeps): BenchmarkRunner {
  const fetchFile = deps.fetchFile ?? gitFile;
  return async (spec, task: BenchmarkTask, progress): Promise<BenchmarkRun> => {
    const { provider, model } = parseBenchModel(spec);
    const testSource = await fetchFile(task.repo, task.acceptance.fixCommit, task.acceptance.testFile);
    const dir = await checkoutAt(task.repo, task.baseCommit);
    try {
      await withSandbox({ provider }, dir, `benchmark-${task.id}`, task, async (ctx, session) => {
        let prompt = `${task.issue}\n\nWhen done, write <promise>COMPLETE</promise>.`;
        for (;;) {
          const result = await runAgent(ctx, { ...literalPrompt(prompt), agent: session.agents.agent, ...(model !== undefined ? { model } : {}) });
          progress.costUsd += result.costUsd ?? estimatedCostUsd(result) ?? 0;
          if (progress.reviewRounds >= BENCHMARK_MAX_ROUNDS) break;
          // Feedback only: this runs beside the agent's own processes, so the verdict comes from the fresh sandbox below.
          const tests = await runAcceptance(ctx.sandbox, task, testSource, false);
          if (acceptancePassed(tests.result)) break;
          progress.reviewRounds++;
          prompt = `The acceptance checks for this task fail. Fix the code so they pass.\n\nTask: ${task.issue}\n\nOutput:\n${tests.output.slice(-4000)}\n\nWhen done, write <promise>COMPLETE</promise>.`;
        }
        await commitWork(dir, ctx.worktreePath);
      });
      // Graded in a fresh sandbox on the agent's committed tree: nothing the agent left running or installed is there,
      // the grader runs the install itself, and the verdict is the trusted reporter's nonce-tagged line.
      const resolved = await withGradingSandbox(dir, task, async (sandbox) => acceptancePassed((await runAcceptance(sandbox, task, testSource, true)).result));
      return { resolved, costUsd: progress.costUsd, reviewRounds: progress.reviewRounds };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

/**
 * Check the corpus itself, in the sandbox (the corpus picks the code and the install command): every task's acceptance
 * file must load, run at least one test and fail one at its pinned base commit, and pass at the upstream fix. A failed
 * checkout, install or test run is a problem too. Returns one line per violation (empty = the corpus is sound).
 */
export async function validateBenchmarkCorpus(corpus: BenchmarkCorpus, deps: BenchmarkDeps = {}): Promise<string[]> {
  const fetchFile = deps.fetchFile ?? gitFile;
  const problems: string[] = [];
  for (const task of corpus.tasks) {
    const testSource = await fetchFile(task.repo, task.acceptance.fixCommit, task.acceptance.testFile);
    for (const [label, commit] of [['base', task.baseCommit], ['fix', task.acceptance.fixCommit]] as const) {
      let problem: string | undefined;
      try {
        const dir = await checkoutAt(task.repo, commit);
        try {
          const { result } = await withGradingSandbox(dir, task, async (sandbox) => runAcceptance(sandbox, task, testSource, true));
          problem = label === 'base' ? baseFailureProblem(result) : acceptancePassed(result) ? undefined : 'acceptance fails';
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      } catch (e) {
        problem = e instanceof Error ? e.message : String(e);
      }
      if (problem !== undefined) problems.push(`${task.id}: at ${label} ${commit.slice(0, 7)}: ${problem}`);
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
