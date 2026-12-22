import { createHash } from 'node:crypto';
import { posix } from 'node:path';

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

/**
 * Trusted `node --test` reporter, loaded by the test runner's parent process before any test file runs. It reads a
 * one-time nonce from stdin (drained before the code under test starts, so that code cannot learn it) and prints one
 * nonce-tagged line: the acceptance file's own counts (absent when the file never loaded) and the run's success.
 */
export const ACCEPTANCE_REPORTER = `import { readFileSync } from 'node:fs';
const nonce = readFileSync(0, 'utf8').trim();
export default async function* (source) {
  let counts;
  let success = false;
  let hookFailures = 0;
  let bodyFailures = 0;
  for await (const e of source) {
    if (e.type === 'test:fail') {
      const type = e.data.details?.error?.failureType;
      if (type === 'hookFailed') hookFailures++;
      else if (type === 'testCodeFailure') bodyFailures++;
    }
    if (e.type !== 'test:summary') continue;
    if (e.data.file !== undefined) counts = e.data.counts;
    else success = e.data.success;
  }
  yield nonce + ' ' + JSON.stringify({ counts, success, hookFailures, bodyFailures }) + '\\n';
}
`;

/** Runs in a separate process, as the owner of the tree under test: imports the candidate's modules and serves calls on them over IPC. */
const CANDIDATE_SERVER = `const handles = [];
const wrap = (v, self) => (typeof v === 'function' ? { fn: handles.push([v, self]) - 1 } : { value: v });
process.on('message', async ({ op, h, key, args, url }) => {
  try {
    if (op === 'import') {
      const ns = await import(url);
      process.send({ fn: handles.push([ns]) - 1, names: Object.keys(ns) });
    } else if (op === 'get') process.send(wrap(handles[h][0][key], handles[h][0]));
    else process.send(wrap(Reflect.apply(handles[h][0], handles[h][1], args)));
  } catch (error) {
    process.send({ error });
  }
});
process.on('disconnect', () => process.exit());
`;

/** Worker thread of the trusted test process: relays each blocking call to the candidate process and wakes the caller with the reply. */
const ISOLATE_WORKER = `const { workerData: { port, lock, server, options } } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['--input-type=module', '-e', server], options);
let pending = false;
const reply = (m) => { if (!pending) return; pending = false; port.postMessage(m); Atomics.store(lock, 0, 1); Atomics.notify(lock, 0); };
port.on('message', (req) => { pending = true; try { child.send(req); } catch (error) { reply({ error }); } });
child.on('message', reply);
child.on('exit', () => reply({ error: new Error('acceptance: the code under test exited') }));
child.on('error', (error) => reply({ error }));
`;

/**
 * Preloaded (`--import`) into the `node --test` child, which runs the pinned acceptance file and its assertions as a
 * trusted process. Every other module (the candidate's code and whatever it imports) is replaced by a proxy: the real
 * module loads in a separate process, dropped to the owner of the tree under test (never root) when grading as root,
 * and the proxy calls it synchronously over IPC. Only structured-cloned values, and handles for returned functions,
 * cross back: the candidate picks its own return values but cannot reach the assertions, the runner or the reporter.
 */
export const ACCEPTANCE_ISOLATE = `import { statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';
if (process.env.NODE_TEST_CONTEXT !== undefined) {
  const testUrl = pathToFileURL(process.argv[1]).href;
  const { uid, gid } = statSync('.');
  const root = process.getuid() === 0;
  if (root && uid === 0) throw new Error('acceptance: refusing to run the code under test as root');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const options = { cwd: process.cwd(), env, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'], ...(root ? { uid, gid } : {}) };
  const lock = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  port1.unref();
  new Worker(${JSON.stringify(ISOLATE_WORKER)}, { eval: true, workerData: { port: port2, lock, server: ${JSON.stringify(CANDIDATE_SERVER)}, options }, transferList: [port2] }).unref();
  const call = (req) => {
    Atomics.store(lock, 0, 0);
    port1.postMessage(req);
    Atomics.wait(lock, 0, 0);
    const res = receiveMessageOnPort(port1)?.message;
    if (res === null || typeof res !== 'object') throw new Error('acceptance: no reply from the code under test');
    if ('error' in res) throw res.error;
    return res;
  };
  const value = (res) => (Number.isInteger(res.fn) ? handle(res.fn) : res.value);
  const handle = (h) => new Proxy(() => {}, {
    apply: (_, __, args) => value(call({ op: 'call', h, args })),
    get: (_, key) => (typeof key === 'string' ? value(call({ op: 'get', h, key })) : undefined),
  });
  globalThis[Symbol.for('taskcell.acceptance')] = (h, key) => value(call({ op: 'get', h, key }));
  registerHooks({
    load(url, context, next) {
      if (url === testUrl || url.startsWith('node:')) return next(url, context);
      const { fn, names } = call({ op: 'import', url });
      if (!Number.isInteger(fn) || !Array.isArray(names) || !names.every((n) => typeof n === 'string')) throw new Error('acceptance: bad module reply');
      const source = names.map((n, i) => 'const v' + i + ' = globalThis[Symbol.for("taskcell.acceptance")](' + fn + ', ' + JSON.stringify(n) + ');\\nexport { v' + i + ' as ' + JSON.stringify(n) + ' };\\n');
      return { format: 'module', source: source.join(''), shortCircuit: true };
    },
  });
}
`;

/** A normalized repository-relative file path: not absolute, no empty, `.` or `..` segment. */
export function isRepoRelativePath(p: string): boolean {
  return !p.includes('\0') && !p.startsWith('/') && posix.normalize(p) === p && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

/** What the trusted reporter saw. `counts` covers the acceptance file's own tests; undefined = the file never ran (e.g. a broken import). */
export interface AcceptanceResult {
  counts?: { tests: number; passed: number; failed: number; cancelled: number };
  success: boolean;
  /** Failures of a hook and of a test's own body (its assertions), across the run. */
  hookFailures?: number;
  bodyFailures?: number;
}

/** The `node --test` flags: TAP on stderr (feedback for the agent), the trusted reporter's verdict on stdout. */
export function acceptanceNodeArgs(task: BenchmarkTask, reporterPath: string): string[] {
  return [
    '--test-reporter=tap', '--test-reporter-destination=stderr', `--test-reporter=${reporterPath}`, '--test-reporter-destination=stdout',
    ...(task.acceptance.testNamePattern !== undefined ? [`--test-name-pattern=${task.acceptance.testNamePattern}`] : []),
  ];
}

/** The reporter's line for `nonce`; undefined when there is none (the runner crashed or was killed before reporting). */
export function parseAcceptance(nonce: string, stdout: string): AcceptanceResult | undefined {
  const line = stdout.split('\n').findLast((l) => l.startsWith(`${nonce} `));
  if (line === undefined) return undefined;
  try {
    return JSON.parse(line.slice(nonce.length + 1)) as AcceptanceResult;
  } catch {
    return undefined;
  }
}

/** Passed only when the run succeeded AND at least one test of the file ran and none failed: a filter matching nothing is not a pass. */
export function acceptancePassed(r: AcceptanceResult | undefined): boolean {
  return r?.success === true && r.counts !== undefined && r.counts.passed >= 1 && r.counts.failed === 0 && r.counts.cancelled === 0;
}

/** Why a base-commit run does not demonstrate the issue; undefined = it does (the file loaded, its tests ran and one failed). */
export function baseFailureProblem(r: AcceptanceResult | undefined): string | undefined {
  if (r === undefined) return 'the test runner reported no result';
  if (r.counts === undefined) return 'the test file did not load';
  if (r.counts.tests === 0) return 'no test ran';
  if (r.counts.cancelled > 0) return 'tests were cancelled';
  if (r.counts.failed === 0) return 'acceptance passes';
  if ((r.hookFailures ?? 0) > 0) return 'a setup hook failed';
  if ((r.bodyFailures ?? 0) === 0) return 'no test body failed';
  return undefined;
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
      !/^[0-9a-f]{40}$/.test(t.acceptance?.fixCommit ?? '') || typeof t.acceptance?.testFile !== 'string' || !isRepoRelativePath(t.acceptance.testFile)) {
      throw new Error(`benchmark corpus: invalid task ${JSON.stringify((t as { id?: unknown } | undefined)?.id)}`);
    }
  }
  return raw as BenchmarkCorpus;
}
