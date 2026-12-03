import { encodeProject } from '../tasks/gitlab.js';
import type { GlabRunner } from '../tasks/gitlab.js';
import type { GhRunner } from '../tasks/github.js';

/** Asks the forge whether CI on a commit is green. */
export interface ForgeCi {
  /**
   * A short description of where the green verdict came from (for the run log), or `undefined` for
   * anything else — failed, pending-only, none, API error — so the caller runs the baseline itself.
   * Never throws.
   */
  greenOn(sha: string): Promise<string | undefined>;
}

const GITHUB_OK = new Set(['success', 'skipped', 'neutral']);
const FORGE_TIMEOUT_MS = 30_000;

/** Rejects when the forge call outlives `ms`, so a hung `gh`/`glab` runs the baseline instead. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('forge call timed out')), ms); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export interface GithubCheckRun { name?: string; status?: string; conclusion?: string | null; check_suite?: { id?: number } }
export interface GithubWorkflowRun { name?: string; path?: string; check_suite_id?: number }

/** A check run is named after its job, so Taskcell's own are found by the workflow run (check suite) they belong to. */
const isTaskcellWorkflow = (w: GithubWorkflowRun): boolean =>
  /^taskcell/i.test(w.name ?? '') || /(^|\/)taskcell-[^/]*$/.test(w.path ?? '');

/**
 * Pure verdict on raw API objects. With `required` (TASKCELL_BASE_CI_CHECKS) exactly those names
 * count and each must be present and green; otherwise check runs of Taskcell's own workflows are
 * dropped and every remaining one must be completed and green, with at least one left.
 */
export function githubChecksGreen(runs: GithubCheckRun[], required: string[] = [], workflows: GithubWorkflowRun[] = []): boolean {
  const green = (r: GithubCheckRun): boolean => r.status === 'completed' && GITHUB_OK.has(r.conclusion ?? '');
  if (required.length > 0) {
    return required.every((n) => {
      const matching = runs.filter((r) => r.name === n);
      return matching.length > 0 && matching.every(green);
    });
  }
  const own = new Set(workflows.filter(isTaskcellWorkflow).map((w) => w.check_suite_id));
  const real = runs.filter((r) => r.check_suite?.id === undefined || !own.has(r.check_suite.id));
  return real.length > 0 && real.every(green);
}

const ndjson = <T>(out: string): T[] => out.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as T);

/**
 * GitHub: the repo's real CI check runs (not those of Taskcell's own workflows, or exactly
 * `TASKCELL_BASE_CI_CHECKS`) are all completed and `success`/`skipped`/`neutral`.
 */
export function githubForgeCi(
  repoSlug: string,
  gh: GhRunner,
  opts: { requiredChecks?: string; timeoutMs?: number } = {},
): ForgeCi {
  const required = (opts.requiredChecks ?? process.env['TASKCELL_BASE_CI_CHECKS'] ?? '')
    .split(',').map((c) => c.trim()).filter((c) => c !== '');
  return {
    async greenOn(sha) {
      try {
        const timeout = opts.timeoutMs ?? FORGE_TIMEOUT_MS;
        const checks = await withTimeout(gh([
          'api', `repos/${repoSlug}/commits/${sha}/check-runs?per_page=100`, '--paginate', '--jq', '.check_runs[]',
        ]), timeout);
        // The workflow runs map each check suite to its workflow; a failed call (e.g. no actions:read) runs the baseline.
        const workflows = required.length > 0 ? '' : await withTimeout(gh([
          'api', `repos/${repoSlug}/actions/runs?head_sha=${sha}&per_page=100`, '--paginate', '--jq', '.workflow_runs[]',
        ]), timeout);
        return githubChecksGreen(ndjson<GithubCheckRun>(checks), required, ndjson<GithubWorkflowRun>(workflows))
          ? `GitHub checks on ${sha}` : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

export interface GitlabPipeline { id?: number; status?: string; source?: string }

/** The running pipeline, or one Taskcell created (sweeps/doctor run as schedule/api/web pipelines with no tests). */
const isTaskcellPipeline = (p: GitlabPipeline, current: string | undefined): boolean =>
  (current !== undefined && current !== '' && String(p.id) === current) ||
  p.source === 'schedule' || p.source === 'api' || p.source === 'web';

/** GitLab: the newest pipeline for the SHA, ignoring the current one and Taskcell's own, has status `success`. */
export function gitlabForgeCi(
  project: string,
  glab: GlabRunner,
  opts: { currentPipelineId?: string; timeoutMs?: number } = {},
): ForgeCi {
  const current = opts.currentPipelineId ?? process.env['CI_PIPELINE_ID'];
  return {
    async greenOn(sha) {
      try {
        const out = await withTimeout(
          glab(['api', `projects/${encodeProject(project)}/pipelines?sha=${sha}&order_by=id&sort=desc&per_page=20`]),
          opts.timeoutMs ?? FORGE_TIMEOUT_MS,
        );
        const pipelines = JSON.parse(out) as GitlabPipeline[];
        const latest = pipelines.find((p) => !isTaskcellPipeline(p, current));
        if (latest?.status !== 'success') return undefined;
        return `GitLab pipeline ${latest.id} on ${sha}`;
      } catch {
        return undefined;
      }
    },
  };
}
