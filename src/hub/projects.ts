// Hub-side project/config logic (ported from the removed desktop Rust module).
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { readAppConfig } from './app-config.js';
import { defaultRunsRoot, listRunSummaries } from './runs.js';
import { withCiRuns } from './ci-metrics.js';
import { listActive } from './active.js';
import { MissingRepoError } from '../sidecar/sidecar.js';
import { fanOut } from '../pipeline/fan-out.js';
import { redactForPublish } from '../core/secret-scan.js';
import type { RepoReadFailure, RepoStamp, RunLocationId, RunSummary, TaskSourceId } from '../wire.js';

export interface Project {
  path: string;
  name: string;
  runCount: number;
  taskCount: number;
  totalCostUsd: number;
  /** Of `runCount`, the runs known only from the metrics branch (CI). */
  ciRunCount?: number;
  failedCount: number;
  /** Of the runs, those whose agent stopped to ask (not counted in `failedCount`). Absent when none. */
  askedCount?: number;
  lastRun?: string;
  /** In-flight runs right now (from active sessions). */
  runningCount: number;
  /** Completed runs whose timestamp is within the last 24h (velocity). */
  runsLast24h: number;
  /** Configured per-project color (`#rrggbb`), or undefined -> the UI derives one from the path. */
  color?: string;
  /** Per-project task source / run location from `app.json`; undefined = the defaults (GitHub Issues, GitHub Actions). */
  taskSource?: TaskSourceId;
  runLocation?: RunLocationId;
}

const TASK_SOURCES: readonly string[] = ['github', 'github-project', 'gitlab', 'linear', 'jira', 'hub'];
const RUN_LOCATIONS: readonly string[] = ['github-actions', 'gitlab-ci', 'watch', 'local'];
// A hand-edited app.json may hold anything: only known ids reach the wire.
const isTaskSource = (v: unknown): v is TaskSourceId => typeof v === 'string' && TASK_SOURCES.includes(v);
export const isRunLocation = (v: unknown): v is RunLocationId => typeof v === 'string' && RUN_LOCATIONS.includes(v);
/** `taskSource`, else the pre-`taskSource` `source` (github | gitlab | linear): the resolution Settings uses. */
export const resolveTaskSource = (cfg: { taskSource?: unknown; source?: unknown }): TaskSourceId | undefined =>
  isTaskSource(cfg.taskSource) ? cfg.taskSource : isTaskSource(cfg.source) ? cfg.source : undefined;

function projectsFile(configDir: string): string {
  return join(configDir, 'projects.json');
}

/** The persisted project list is just an array of repo paths; metrics are recomputed on read. */
export async function loadPaths(configDir: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(projectsFile(configDir), 'utf8');
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') {
      return [];
    }
    throw e;
  }
  // Surface a corrupt store as an error — do NOT default to empty, or the next add/remove would
  // save_paths over it and wipe the user's whole project list.
  return JSON.parse(raw) as string[];
}

/** Serialises project-file read-modify-write cycles per process so concurrent add/remove calls do not lose an update. */
let saveQueue: Promise<unknown> = Promise.resolve();

function serialised<T>(task: () => Promise<T>): Promise<T> {
  const run = saveQueue.then(task);
  saveQueue = run.catch(() => undefined);
  return run;
}

/** Atomic (tmp + rename) so a crash mid-write never leaves an unparsable store. Not queued: callers hold the queue. */
async function writePaths(configDir: string, paths: string[]): Promise<void> {
  await mkdir(configDir, { recursive: true });
  const tmp = `${projectsFile(configDir)}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(paths, null, 2));
  await rename(tmp, projectsFile(configDir));
}

export const savePaths = (configDir: string, paths: string[]): Promise<void> => serialised(() => writePaths(configDir, paths));

export const repoDisplayName = (repoPath: string): string => basename(repoPath) || repoPath;

/** Aggregate a repo's `.taskcell/runs` into a dashboard summary (+ live running count). */
/** Marks the runs of done cards (`markMerged`), so a done card's asked run is not counted as waiting. */
export type MarkDone = <T extends RunSummary>(repoPath: string, runs: T[]) => Promise<T[]>;

export async function aggregate(repoPath: string, now: Date = new Date(), markDone?: MarkDone): Promise<Project> {
  const name = repoDisplayName(repoPath);
  const [summaries, runningCount, appConfig] = await Promise.all([
    listRunSummaries(defaultRunsRoot(repoPath)).then((local) => withCiRuns(repoPath, local)).then((all) => (markDone !== undefined ? markDone(repoPath, all) : all)),
    listActive(repoPath).then((active) => active.length),
    readAppConfig(repoPath),
  ]);
  const { color, runLocation } = appConfig;
  const taskSource = resolveTaskSource(appConfig);
  const cutoff = now.getTime() - 24 * 60 * 60 * 1000;

  const tasks = new Set<string>();
  // A card's newest run: an older asked run was answered by the run after it.
  const newest = new Map<string, string>();
  for (const s of summaries) if ((newest.get(s.taskId) ?? '') < s.timestamp) newest.set(s.taskId, s.timestamp);
  let totalCostUsd = 0;
  let failedCount = 0;
  let askedCount = 0;
  let runsLast24h = 0;
  let ciRunCount = 0;
  let lastRun: string | undefined;
  for (const s of summaries) {
    tasks.add(s.taskId);
    totalCostUsd += s.totalCostUsd;
    if (s.source === 'ci') ciRunCount += 1;
    // A run that stopped to ask waits on a person until answered (a newer run) or its card is done: counted apart, never as failed.
    if (s.asked !== undefined) {
      if (s.cardDone !== true && newest.get(s.taskId) === s.timestamp) askedCount += 1;
    }
    else if (s.anyFailed && s.stoppedBy === undefined) failedCount += 1;
    if (lastRun === undefined || s.timestamp > lastRun) {
      lastRun = s.timestamp;
    }
    const parsed = new Date(s.timestamp).getTime();
    if (!Number.isNaN(parsed) && parsed >= cutoff) {
      runsLast24h += 1;
    }
  }

  return {
    path: repoPath,
    name,
    runCount: summaries.length,
    taskCount: tasks.size,
    totalCostUsd,
    ...(ciRunCount > 0 ? { ciRunCount } : {}),
    failedCount,
    ...(askedCount > 0 ? { askedCount } : {}),
    ...(lastRun !== undefined ? { lastRun } : {}),
    runningCount,
    runsLast24h,
    ...(color !== undefined ? { color } : {}),
    ...(taskSource !== undefined ? { taskSource } : {}),
    ...(isRunLocation(runLocation) ? { runLocation } : {}),
  };
}

/** The hub's project paths, limited to `only` when given. */
export async function loadScopedPaths(configDir: string, only?: readonly string[]): Promise<string[]> {
  const paths = await loadPaths(configDir);
  return only === undefined ? paths : paths.filter((p) => only.includes(p));
}

export async function list(configDir: string, only?: readonly string[], markDone?: MarkDone): Promise<Project[]> {
  const paths = await loadScopedPaths(configDir, only);
  return Promise.all(paths.map((p) => aggregate(p, new Date(), markDone)));
}

/** Add a path (de-duped — adding an already-present path is a no-op for the stored list). */
export async function add(configDir: string, path: string): Promise<Project[]> {
  await serialised(async () => {
    const paths = await loadPaths(configDir);
    if (!paths.includes(path)) {
      paths.push(path);
      await writePaths(configDir, paths);
    }
  });
  return list(configDir);
}

/** Remove a path (idempotent — removing an absent path is fine). */
export async function remove(configDir: string, path: string): Promise<Project[]> {
  await serialised(async () => writePaths(configDir, (await loadPaths(configDir)).filter((p) => p !== path)));
  return list(configDir);
}

/**
 * Run `read` over every project (the same loop as `list`) and stamp each returned item with its
 * repository. One repository failing does not empty the rest: it is named in `failures` instead.
 * `resolve` gates each path (the hub's allowlist) inside that isolation. Bounded concurrency: each
 * read can start `gh` subprocesses or tracker calls.
 */
export async function listAcrossProjects<T extends object>(
  configDir: string,
  resolve: (repoPath: string) => Promise<string>,
  read: (repoPath: string) => Promise<T[]>,
  only?: readonly string[],
): Promise<{ items: (T & RepoStamp)[]; failures: RepoReadFailure[] }> {
  const paths = await loadScopedPaths(configDir, only);
  const outcomes = await fanOut(paths, async (repoPath) => read(await resolve(repoPath)), { concurrency: 4 });
  const items: (T & RepoStamp)[] = [];
  const failures: RepoReadFailure[] = [];
  for (const o of outcomes) {
    const stamp = { repoPath: o.item, repoName: repoDisplayName(o.item) };
    if (o.status === 'fulfilled') items.push(...o.value.map((i) => ({ ...i, ...stamp })));
    else failures.push({ ...stamp, error: failureMessage(o.reason), ...(o.reason instanceof MissingRepoError ? { kind: 'missing-repo' as const } : {}) });
  }
  return { items, failures };
}

/** A failure's error goes to the browser: redacted, and capped so one runaway message cannot flood the list. */
const MAX_FAILURE_ERROR = 300;
export function failureMessage(reason: unknown): string {
  const text = redactForPublish(reason instanceof Error ? reason.message : String(reason));
  return text.length > MAX_FAILURE_ERROR ? `${text.slice(0, MAX_FAILURE_ERROR)}…` : text;
}

/** The registered project path `input` names (exact, or the same directory through a symlink), as
 * stored in projects.json — teams store that string so list filters and removals match it. */
export async function registeredPath(configDir: string, input: string): Promise<string | undefined> {
  const paths = await loadPaths(configDir);
  if (paths.includes(input)) return input;
  const real = await realpath(input).catch(() => undefined);
  if (real === undefined) return undefined;
  for (const p of paths) if ((await realpath(p).catch(() => undefined)) === real) return p;
  return undefined;
}
