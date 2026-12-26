import { execa } from 'execa';
import { resolveRunAuth } from './run-environment.js';
import { runSpecGenerator } from './spec.js';
import { NO_CHANGE_MSG, holdMessage, commentAndRevert, failureOrCapComment, runSpecCore, triageAgentRun } from './watch-shared.js';
import type { WatchPrimitives, SpecWatchPrimitives, GenerateSpec } from './watch-shared.js';
import type { RunSpecGeneratorDeps } from './spec.js';
import { implementReviewSimplifyStages } from '../pipeline/pipeline.js';
import { runSourcedIssue } from './source-adapter.js';
import { knownGitlabProjectFromOrigin, gitlabReviewHost } from './gitlab.js';
import { githubReviewHost } from './github.js';
import { renderSecretBlockComment } from '../core/secret-scan.js';
import {
  JiraTaskFetcher, commentJiraIssue, defaultJiraRequest, editJiraLabels, jiraConfigFromEnv, jiraLabel, jiraReviewUrls,
  linkJiraReview, transitionJiraIssue, unmetJiraDependencies,
} from '../tasks/jira.js';
import type { JiraRequest } from '../tasks/jira.js';
import type { AgentAuth } from '../agents/auth.js';
import type { ProviderChoice } from '../agents/registry.js';
import type { Task } from '../tasks/fetcher.js';
import type { SecretBlock } from '../core/secret-scan.js';
import type { RunIssueDeps, RunIssueResult, Tracker } from './source-adapter.js';

/** Everything needed to run a single Jira issue end to end. The token stays on the host: it is never a sandbox secret. */
export interface RunJiraIssueDeps extends RunIssueDeps {
  /** Jira Cloud site, e.g. `https://acme.atlassian.net`. */
  siteUrl: string;
  /** Injected for tests; default: basic auth from JIRA_EMAIL + JIRA_API_TOKEN. */
  request?: JiraRequest;
}

function requestOf(deps: { siteUrl: string; request?: JiraRequest }): JiraRequest {
  return deps.request ?? defaultJiraRequest(jiraConfigFromEnv({ ...process.env, JIRA_SITE_URL: deps.siteUrl }));
}

/** @internal Exported for unit tests; production callers use runJiraIssue. */
export function jiraTracker(deps: RunJiraIssueDeps): Tracker {
  const request = requestOf(deps);
  const best = (key: string, body: string): Promise<void> => commentJiraIssue(request, key, body).catch(() => undefined);
  return {
    async prepare(issueRef: string) {
      return { task: await new JiraTaskFetcher({ siteUrl: deps.siteUrl }, request).fetch(issueRef) };
    },
    taskId: (task: Task) => `jira-${task.id.toLowerCase()}`,
    stages: implementReviewSimplifyStages,
    linkPr: (_issueRef: string, task: Task, url: string) => linkJiraReview(request, task.id, url),
    signalSecretBlock: (_issueRef: string, task: Task, block: SecretBlock) => best(task.id, renderSecretBlockComment(block)),
    signalFlowEnd: (_issueRef: string, task: Task, body: string) => best(task.id, body),
    signalBaseRed: (_issueRef: string, task: Task, body: string) => best(task.id, body),
  };
}

/**
 * Run one Jira issue: fetch on the host, run the canonical pipeline, open a draft GitHub PR (a draft GitLab MR when
 * origin is on gitlab.com or GITLAB_HOST, as for Linear) and comment the link back onto the issue.
 */
export async function runJiraIssue(issueRef: string, deps: RunJiraIssueDeps): Promise<RunIssueResult> {
  const gitlabProject = await knownGitlabProjectFromOrigin(deps.repoPath);
  const host = gitlabProject === undefined ? githubReviewHost(deps.repoPath) : gitlabReviewHost(gitlabProject);
  return runSourcedIssue(issueRef, deps, jiraTracker(deps), host);
}

/** Assemble the run deps from the environment (JIRA_SITE_URL, JIRA_EMAIL, JIRA_API_TOKEN). */
export function jiraDepsFromEnv(repoPath: string, choice: ProviderChoice = {}, env: NodeJS.ProcessEnv = process.env, resolved?: { auth?: AgentAuth }): RunJiraIssueDeps {
  const auth = resolved !== undefined ? resolved.auth : resolveRunAuth({ choice, egress: false, llmProxy: false, env });
  const { siteUrl } = jiraConfigFromEnv(env);
  return {
    ...(auth !== undefined ? { auth } : {}),
    repoPath,
    siteUrl,
    ...(choice.provider !== undefined ? { provider: choice.provider } : {}),
    ...(choice.reviewProvider !== undefined ? { reviewProvider: choice.reviewProvider } : {}),
  };
}

export interface WatchJiraOptions {
  deps: RunJiraIssueDeps;
  /** Jira project key; scopes the poll. */
  project?: string;
  /** Trigger label (stored with spaces as hyphens). Either this or `triggerStatus` must be set. */
  label?: string;
  /** Extra ownership label; issues must carry both. */
  ownerLabel?: string;
  /** Trigger status name (e.g. `Ready for Agent`). */
  triggerStatus?: string;
  /** Workflow transition target on claim, e.g. `In Progress`. */
  claimedState: string;
  /** Transition target once a PR/MR opens, e.g. `In Review`. */
  reviewState: string;
  /** When set, a vague ticket is commented and moved here (triage gate), spending no implement budget. */
  needsInfoState?: string;
  /** Transition target once the issue's PR/MR is merged (completion); default `Done`. */
  doneState?: string;
  /** Injected for tests; default asks `gh` (PR) or `glab` (MR) whether the review is merged. */
  reviewMerged?: (url: string) => Promise<boolean>;
  concurrency?: number;
  intervalMs?: number;
  once?: boolean;
  maxTasks?: number;
  signal?: AbortSignal;
}

function triggerFilter(opts: { label?: string; ownerLabel?: string; triggerStatus?: string }): { labels: string[]; state?: string } {
  return {
    labels: [opts.ownerLabel, opts.label].filter((l): l is string => l !== undefined).map(jiraLabel),
    ...(opts.triggerStatus !== undefined ? { state: opts.triggerStatus } : {}),
  };
}

export const DEFAULT_JIRA_DONE_STATE = 'Done';

/** Whether a PR (`gh`) or MR (`glab`, a `/-/merge_requests/` URL) is merged. */
export async function defaultReviewMerged(url: string, cwd: string): Promise<boolean> {
  if (url.includes('/-/merge_requests/')) {
    const { stdout } = await execa('glab', ['mr', 'view', url, '--output', 'json'], { cwd });
    return (JSON.parse(stdout) as { state?: string }).state === 'merged';
  }
  const { stdout } = await execa('gh', ['pr', 'view', url, '--json', 'state'], { cwd });
  return (JSON.parse(stdout) as { state?: string }).state === 'MERGED';
}

/**
 * Completion: move each issue in the review status whose Taskcell-linked PR/MR has merged to the done status.
 * Only issues carrying Taskcell's own link-back comment are touched. Best-effort per issue: one failure never
 * stops the sweep or the poll.
 */
export async function completeMergedJiraIssues(
  request: JiraRequest,
  fetcher: JiraTaskFetcher,
  opts: { reviewState: string; doneState: string; ownerLabel?: string; reviewMerged: (url: string) => Promise<boolean> },
): Promise<string[]> {
  const inReview = await fetcher.list({ state: opts.reviewState, labels: opts.ownerLabel !== undefined ? [jiraLabel(opts.ownerLabel)] : [] });
  const done: string[] = [];
  for (const { id } of inReview) {
    try {
      const url = jiraReviewUrls(await fetcher.fetch(id)).at(-1);
      if (url === undefined || !(await opts.reviewMerged(url))) continue;
      await transitionJiraIssue(request, id, opts.doneState);
      done.push(id);
    } catch {
      // Retried next poll.
    }
  }
  return done;
}

/** Jira primitives: trigger by label and/or status; claim, review, needs-info and done (on merge) are workflow transitions. */
export function jiraWatchPrimitives(opts: WatchJiraOptions): WatchPrimitives {
  const request = requestOf(opts.deps);
  const fetcher = new JiraTaskFetcher({ siteUrl: opts.deps.siteUrl }, request, opts.project);
  const comment = (id: string, body: string): Promise<void> => commentJiraIssue(request, id, body);
  const restoreTrigger = async (id: string): Promise<void> => {
    if (opts.label !== undefined) await editJiraLabels(request, id, { add: [jiraLabel(opts.label)] });
    if (opts.triggerStatus !== undefined) await transitionJiraIssue(request, id, opts.triggerStatus);
  };
  const needsInfoState = opts.needsInfoState;
  // A status-only watch has no label: its trigger is the status.
  const metricTrigger = opts.label ?? opts.triggerStatus;
  const runDeps = { ...opts.deps, ...(metricTrigger !== undefined ? { triggerLabel: metricTrigger } : {}) };
  const triageMetrics = { repoPath: opts.deps.repoPath, ...(metricTrigger !== undefined ? { trigger: metricTrigger } : {}) };
  const reviewMerged = opts.reviewMerged ?? ((url: string) => defaultReviewMerged(url, opts.deps.repoPath));
  return {
    listReady: async () => {
      const tasks = await fetcher.list(triggerFilter(opts));
      const ready: Task[] = [];
      for (const task of tasks) if ((await unmetJiraDependencies(request, task)).length === 0) ready.push(task);
      await completeMergedJiraIssues(request, fetcher, {
        reviewState: opts.reviewState,
        doneState: opts.doneState ?? DEFAULT_JIRA_DONE_STATE,
        ...(opts.ownerLabel !== undefined ? { ownerLabel: opts.ownerLabel } : {}),
        reviewMerged,
      }).catch(() => undefined);
      return ready.map((task) => ({ id: task.id }));
    },
    claim: async (id) => {
      // Transition first: when the workflow disallows it the error names the offered transitions and the trigger label stays.
      await transitionJiraIssue(request, id, opts.claimedState);
      if (opts.label !== undefined) await editJiraLabels(request, id, { remove: [jiraLabel(opts.label)] });
    },
    runOne:
      needsInfoState === undefined
        ? (id) => runJiraIssue(id, runDeps)
        : (id) =>
            triageAgentRun(id, fetcher, (i, assignmentRecorded) => runJiraIssue(i, { ...runDeps, assignmentRecorded }), {
              comment: (body) => comment(id, body),
              toNeedsInfo: () => transitionJiraIssue(request, id, needsInfoState),
            }, opts.deps.feedbackAuthors, triageMetrics),
    review: (id) => transitionJiraIssue(request, id, opts.reviewState),
    onNoChange: (id) => commentAndRevert(comment(id, NO_CHANGE_MSG), restoreTrigger(id)),
    onSecretBlocked: (id) =>
      comment(id, holdMessage(`It stays in "${opts.claimedState}" so the watch will not re-run it.`, `move it back and re-apply the trigger ${opts.label !== undefined ? `label \`${jiraLabel(opts.label)}\`` : 'status'}`)),
    onFailure: (id, error) => comment(id, failureOrCapComment('Taskcell run failed', error)),
  };
}

export interface WatchJiraSpecOptions {
  deps: RunSpecGeneratorDeps;
  siteUrl: string;
  project?: string;
  specLabel: string;
  ownerLabel?: string;
  /** Label added on claim (spec label removed) so re-polls skip it. */
  claimedLabel: string;
  /** Label added after a spec is generated: the agent-pass trigger. */
  agentLabel: string;
  /** Transition target when triage flags the ticket as too vague. */
  needsInfoState: string;
  request?: JiraRequest;
  generateSpec?: GenerateSpec;
}

/** Jira SPEC primitives: label trigger, triage, then spec + agent label, or clarification + the needs-info transition. */
export function jiraSpecPrimitives(opts: WatchJiraSpecOptions): SpecWatchPrimitives {
  const request = requestOf(opts);
  const fetcher = opts.deps.fetcher;
  const generate = opts.generateSpec ?? runSpecGenerator;
  const [spec, claimed, agent] = [opts.specLabel, opts.claimedLabel, opts.agentLabel].map(jiraLabel) as [string, string, string];
  return {
    listReady: async () => {
      const list = new JiraTaskFetcher({ siteUrl: opts.siteUrl }, request, opts.project);
      return (await list.list(triggerFilter({ label: opts.specLabel, ...(opts.ownerLabel !== undefined ? { ownerLabel: opts.ownerLabel } : {}) }))).map((t) => ({ id: t.id }));
    },
    claim: (id) => editJiraLabels(request, id, { remove: [spec], add: [claimed] }),
    runSpec: async (id) => {
      const task = await fetcher.fetch(id);
      return runSpecCore(task, id, opts.deps, generate, {
        postComment: (body) => commentJiraIssue(request, id, body),
        advance: () => editJiraLabels(request, id, { remove: [claimed], add: [agent] }),
        toNeedsInfo: async () => {
          await transitionJiraIssue(request, id, opts.needsInfoState);
          await editJiraLabels(request, id, { remove: [claimed] });
        },
      });
    },
    onFailure: async (id, error) => {
      await commentJiraIssue(request, id, failureOrCapComment('Taskcell spec failed', error));
      await editJiraLabels(request, id, { remove: [claimed], add: [spec] });
    },
  };
}
