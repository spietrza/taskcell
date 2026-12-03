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
        // One timeout signal for both calls (it kills a hung `gh` child), so the whole lookup is bounded.
        const cancelSignal = AbortSignal.timeout(opts.timeoutMs ?? FORGE_TIMEOUT_MS);
        // Needs checks:read on the token; without it the call fails and the baseline verify runs.
        const checks = await gh([
          'api', `repos/${repoSlug}/commits/${sha}/check-runs?per_page=100`, '--paginate', '--jq', '.check_runs[]',
        ], undefined, { cancelSignal });
        // The workflow runs map each check suite to its workflow; a failed call (e.g. no actions:read) runs the baseline.
        const workflows = required.length > 0 ? '' : await gh([
          'api', `repos/${repoSlug}/actions/runs?head_sha=${sha}&per_page=100`, '--paginate', '--jq', '.workflow_runs[]',
        ], undefined, { cancelSignal });
        return githubChecksGreen(ndjson<GithubCheckRun>(checks), required, ndjson<GithubWorkflowRun>(workflows))
          ? `GitHub checks on ${sha}` : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

export interface GitlabPipeline { id?: number; status?: string; source?: string }

const GITLAB_PAGE_SIZE = 100;
const GITLAB_MAX_PAGES = 5;
const GITLAB_MAX_JOB_PAGES = 100;
const TASKCELL_VARS = new Set(['TASKCELL_SWEEP', 'TASKCELL_DOCTOR']);
/** Jobs of the CI template (templates/gitlab/taskcell.yml); they only run in Taskcell's own pipelines. */
const TASKCELL_JOBS = new Set(['taskcell-doctor', 'taskcell-implement', 'taskcell-review']);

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
        const cancelSignal = AbortSignal.timeout(opts.timeoutMs ?? FORGE_TIMEOUT_MS);
        const base = `projects/${encodeProject(project)}/pipelines`;
        const api = async <T>(path: string): Promise<T> => JSON.parse(await glab(['api', path], { cancelSignal })) as T;
        // Taskcell's sweep/doctor pipelines carry TASKCELL_SWEEP/TASKCELL_DOCTOR; a project's own
        // schedule/api/web pipelines do not, so source alone cannot tell them apart. The pipeline
        // variables endpoint omits a schedule's variables, so a scheduled sweep is recognised by its
        // taskcell-* jobs instead.
        const isTaskcell = async (p: GitlabPipeline): Promise<boolean> => {
          if (current !== undefined && current !== '' && String(p.id) === current) return true;
          if (p.source !== 'schedule' && p.source !== 'api' && p.source !== 'web') return false;
          const vars = await api<{ key?: string }[]>(`${base}/${p.id}/variables`);
          if (vars.some((v) => TASKCELL_VARS.has(v.key ?? ''))) return true;
          // Page through every job (like pipelineJobs in src/hub/enable-factory-gitlab.ts): the taskcell-*
          // jobs may sit beyond page 1 of a large pipeline.
          for (let page = 1; page <= GITLAB_MAX_JOB_PAGES; page++) {
            const jobs = await api<{ name?: string }[]>(`${base}/${p.id}/jobs?per_page=${GITLAB_PAGE_SIZE}&page=${page}`);
            if (jobs.some((j) => TASKCELL_JOBS.has(j.name ?? ''))) return true;
            if (jobs.length < GITLAB_PAGE_SIZE) return false;
          }
          // Too many jobs to read them all: not known, so run the baseline.
          throw new Error('pipeline job list too long');
        };
        for (let page = 1; page <= GITLAB_MAX_PAGES; page++) {
          const pipelines = await api<GitlabPipeline[]>(`${base}?sha=${sha}&order_by=id&sort=desc&per_page=${GITLAB_PAGE_SIZE}&page=${page}`);
          for (const p of pipelines) {
            if (await isTaskcell(p)) continue;
            return p.status === 'success' ? `GitLab pipeline ${p.id} on ${sha}` : undefined;
          }
          if (pipelines.length < GITLAB_PAGE_SIZE) return undefined;
        }
        return undefined;
      } catch {
        return undefined;
      }
    },
  };
}
