import type { RunLocationId, TaskSourceId } from './wire';

/** Per-project factory setup: where tasks come from and where work runs (docs/task-sources.md). */
/** `planned` = nothing reads it yet (no board, no task creation, no runner): Settings lists it but does not let it be picked. None is today. */
export const TASK_SOURCES: { id: TaskSourceId; label: string; planned?: true }[] = [
  { id: 'github', label: 'GitHub' },
  { id: 'github-project', label: 'GitHub Projects' },
  { id: 'gitlab', label: 'GitLab' },
  { id: 'linear', label: 'Linear' },
  { id: 'jira', label: 'Jira' },
  { id: 'hub', label: 'Taskcell board' },
];

/** `implemented` = Enable factory can set it up from the hub; the rest link to where it is tracked. */
export const RUN_LOCATIONS: { id: RunLocationId; label: string; implemented: boolean; trackingUrl?: string }[] = [
  { id: 'github-actions', label: 'GitHub Actions', implemented: true },
  { id: 'gitlab-ci', label: 'GitLab CI', implemented: true },
  { id: 'watch', label: 'Self-hosted (watch)', implemented: true },
  { id: 'local', label: 'Local hub', implemented: true },
];

export const DEFAULT_TASK_SOURCE: TaskSourceId = 'github';
export const DEFAULT_RUN_LOCATION: RunLocationId = 'github-actions';

const taskSourceIds: readonly string[] = TASK_SOURCES.map((s) => s.id);
const runLocationIds: readonly string[] = RUN_LOCATIONS.map((r) => r.id);
const isTaskSourceId = (v: string | null | undefined): v is TaskSourceId => v != null && taskSourceIds.includes(v);

/** Stored values come from a hand-editable file: anything unknown falls back to the default. */
export function taskSourceOf(v: string | null | undefined): TaskSourceId {
  return isTaskSourceId(v) ? v : DEFAULT_TASK_SOURCE;
}
/**
 * The configured task source: `taskSource`, else the pre-`taskSource` `source`; undefined when neither
 * holds a known id. Same resolution as the dashboard aggregators (`src/hub/projects.ts`).
 */
export function resolveTaskSource(cfg: { taskSource?: string | null; source?: string | null }): TaskSourceId | undefined {
  return isTaskSourceId(cfg.taskSource) ? cfg.taskSource : isTaskSourceId(cfg.source) ? cfg.source : undefined;
}
export function runLocationOf(v: string | null | undefined): RunLocationId {
  return v != null && runLocationIds.includes(v) ? (v as RunLocationId) : DEFAULT_RUN_LOCATION;
}

/** The run location a project effectively has: the hub runs a Hub-board project's tasks itself, so an unset location is the local hub, not the GitHub Actions default. */
export function effectiveRunLocation(source: string | null | undefined, location: string | null | undefined): RunLocationId {
  return location == null && source === 'hub' ? 'local' : runLocationOf(location);
}

/**
 * Where a project's cards actually run: a factory installed in CI (Enable factory, which does not change the stored
 * setting) wins over the stored run location; otherwise the stored one, as effectiveRunLocation reads it.
 */
export function runsOn(p: { taskSource?: string | null; runLocation?: string | null }, f?: { state: string; plan?: { provider: 'github' | 'gitlab' } }): RunLocationId {
  if (f?.state === 'ready' && p.taskSource !== 'hub') return (f.plan?.provider ?? (p.taskSource === 'gitlab' ? 'gitlab' : 'github')) === 'gitlab' ? 'gitlab-ci' : 'github-actions';
  return effectiveRunLocation(p.taskSource, p.runLocation);
}

export const taskSourceLabel = (v: string | null | undefined): string => TASK_SOURCES.find((s) => s.id === taskSourceOf(v))!.label;
export const runLocationLabel = (v: string | null | undefined): string => RUN_LOCATIONS.find((r) => r.id === runLocationOf(v))!.label;

/** The `source` (board/transport/CLI `--source`) a task source maps to; none for sources the board does not read. */
export function legacySource(v: TaskSourceId): string | undefined {
  return v === 'github' || v === 'gitlab' || v === 'linear' ? v : undefined;
}

/**
 * Why a task source + run location pair does not work as it stands, or null when it does. These are
 * explained in the UI rather than blocked: the settings still save.
 */
export function combinationNote(source: string | null | undefined, location: string | null | undefined): string | null {
  const s = taskSourceOf(source);
  const l = runLocationOf(location);
  if (s === 'linear' && l === 'gitlab-ci') {
    return 'Linear only supplies cards: the MR is opened on the code host, so the repo\'s origin must be on GitLab (set GITLAB_HOST for a self-hosted one).';
  }
  if (s === 'linear' && l === 'github-actions') {
    return 'Linear only supplies cards: the PR is opened on GitHub, so the repo\'s origin must be on github.com.';
  }
  if (s === 'linear') {
    return 'Linear only supplies cards: you still need a code host (GitHub or GitLab) for the PR/MR.';
  }
  if (s === 'jira' && l !== 'watch') {
    return 'Jira is read by `taskcell run --jira` / `watch --source jira`, not by CI events or the hub: run it self-hosted (watch).';
  }
  if (s === 'gitlab' && l === 'github-actions') {
    return 'GitLab cards with GitHub Actions: Actions cannot read GitLab issues, so use GitLab CI or run `watch` yourself.';
  }
  if (s === 'github' && l === 'gitlab-ci') {
    return 'GitHub cards with GitLab CI: GitLab CI cannot be triggered by GitHub issues, so use GitHub Actions or run `watch` yourself.';
  }
  if (s === 'github-project' && l !== 'watch' && l !== 'local') {
    return 'GitHub Projects is read by `taskcell run --project` / `watch`, not by CI events: run it self-hosted (watch) or locally.';
  }
  if (s === 'hub' && (l === 'github-actions' || l === 'gitlab-ci')) {
    return 'The Taskcell board lives in the hub, which neither CI nor a `taskcell watch` worker can read: the hub runs its cards itself.';
  }
  return null;
}
