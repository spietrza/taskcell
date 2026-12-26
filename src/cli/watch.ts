import { DEFAULT_LINEAR_AGENT_STATE, sameName } from './flags.js';
import { RETRO_LABELS } from './retro-file.js';
import { configuredLabel, readAppConfig } from '../hub/app-config.js';
import { CliUsageError } from '../core/errors.js';
import { DEFAULT_GITHUB_AGENT_LABEL } from '../core/labels.js';
import { watchLinear, watchGithub, watchGithubProject, watchLinearLoopV1, watchGithubLoopV1, watchGitlab, watchGitlabLoopV1, watchJira, watchJiraLoopV1 } from '../runners/watch.js';
import { githubDepsFromEnv, repoDefaultFlow, assertFlowOnDefaultBranch } from '../runners/github.js';
import { gitlabDepsFromEnv } from '../runners/gitlab.js';
import { jiraDepsFromEnv } from '../runners/jira.js';
import { JiraTaskFetcher, defaultJiraRequest, jiraConfigFromEnv } from '../tasks/jira.js';
import { pickRunOptions } from '../runners/source-adapter.js';
import { ciRunUrl } from '../core/links.js';
import { setRunTrigger } from '../core/run-store.js';
import { openRunEnvironment, refuseLlmProxyWithoutPrimarySidecar } from '../runners/run-environment.js';
import { loadProviderChoice } from './provider-choice.js';
import { LinearCliTaskFetcher } from '../tasks/linear-cli.js';
import { GitHubTaskFetcher } from '../tasks/github.js';
import { GitLabTaskFetcher } from '../tasks/gitlab.js';
import { GITHUB_CLAIMED_LABEL, GITHUB_REVIEW_LABEL, GITHUB_SPEC_CLAIMED_LABEL } from '../github-labels.js';
import { GITLAB_CLAIMED_LABEL, GITLAB_REVIEW_LABEL, GITLAB_SPEC_CLAIMED_LABEL } from '../gitlab-labels.js';
import { formatPreflightReport, preflightFailed, runPreflight } from './preflight.js';
import type { AgentAuth } from '../agents/auth.js';
import type { SandboxContext } from '../sandbox/sandbox-context.js';
import type { Command } from './args.js';
import type { RunSpecGeneratorDeps } from '../runners/spec.js';

type WatchCommand = Extract<Command, { kind: 'watch' }>;

const SPEC_CLAIMED_STATE = 'Speccing'; // Linear default; override with --spec-claimed-state.

/** Without `--spec-label`, the factory's configured spec trigger (app.json `specLabel`, shared with `stats`) replaces the default; the parser's label checks run again on it. */
export async function withConfiguredSpecLabel(cmd: WatchCommand): Promise<WatchCommand> {
  if (cmd.specLabelDefaulted !== true) return cmd;
  // readAppConfig returns raw JSON (possibly null): anything but a nonblank string keeps the default.
  const specLabel = configuredLabel(((await readAppConfig(cmd.repoPath)) as { specLabel?: unknown } | null)?.specLabel);
  if (specLabel === undefined) return cmd;
  if (cmd.source === 'github' && RETRO_LABELS.some((r) => sameName(specLabel, r))) {
    throw new CliUsageError(`watch cannot route on "${specLabel}" (app.json specLabel): it is a label of factory retro issues (taskcell retro --file).`);
  }
  if (cmd.specOnly === true && cmd.agentLabel !== undefined && sameName(cmd.agentLabel, specLabel)) {
    throw new CliUsageError(`watch --spec-only cannot advance specced issues into the spec trigger label "${specLabel}" (app.json specLabel); set --agent-label to another label.`);
  }
  return { ...cmd, specLabel };
}

/** Run the autonomous watch loop for the chosen source (poll -> claim -> run -> review), with egress. */
export async function watchCommand(cmd: WatchCommand): Promise<void> {
  // S6: customs load + re-validate FIRST (the sync parser skipped pairing checks for a custom
  // --provider). Loaded once per watch process: customs and the enclave allowlist are a
  // watch-start snapshot — restart the watch to pick up app.json edits.
  const choice = await loadProviderChoice(cmd);
  cmd = choice.customProviders !== undefined ? { ...cmd, customProviders: choice.customProviders } : cmd;

  cmd = await withConfiguredSpecLabel(cmd);

  // Before preflight, whose llm-auth check would otherwise report a missing Claude key.
  const request = { choice, egress: cmd.egress, llmProxy: cmd.llmProxy === true };
  refuseLlmProxyWithoutPrimarySidecar(request);
  const report = await runPreflight(cmd);
  for (const line of formatPreflightReport(report)) console.log(line);
  if (!report.ok) throw preflightFailed();

  // The hub's Enable factory checklist counts only these records as "worker seen". The CI factory
  // (implement.yml runs `watch --once`) is not a self-hosted worker, so a run inside CI is not stamped.
  setRunTrigger(ciRunUrl() === undefined ? 'watch' : undefined);

  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const { auth, sandbox: ctx, close } = await openRunEnvironment(request);

  const labelSuffix = cmd.label !== undefined ? ` labeled "${cmd.label}"` : '';
  console.log(`watch[${cmd.source}]: polling every ${cmd.intervalMs / 1000}s for items${labelSuffix}. Ctrl-C to stop.`);
  const reviewNote = specOnlyReviewNote(cmd);
  if (reviewNote !== undefined) console.log(reviewNote);
  try {
    if (cmd.source === 'linear') {
      await watchLinearSource(cmd, auth, ctx, controller.signal);
    } else if (cmd.source === 'project') {
      await watchGithubProjectSource(cmd, auth, ctx, controller.signal);
    } else if (cmd.source === 'jira') {
      await watchJiraSource(cmd, auth, ctx, controller.signal);
    } else if (cmd.source === 'gitlab') {
      await watchGitlabSource(cmd, auth, ctx, controller.signal);
    } else {
      await watchGithubSource(cmd, auth, ctx, controller.signal);
    }
  } finally {
    await close();
  }
}

/** Under --spec-only, where specced issues go; a build job that triggers there leaves no review window. */
export function specOnlyReviewNote(cmd: WatchCommand): string | undefined {
  if (cmd.specOnly !== true) return undefined;
  if (cmd.source === 'linear') {
    return `watch: --spec-only moves specced issues to state "${cmd.agentState ?? DEFAULT_LINEAR_AGENT_STATE}". Its state type must differ from the --spec-state type, or the spec pass specs them again on every poll, and from the build job's trigger type (unstarted by default), or there is no review window.`;
  }
  return cmd.agentLabel !== undefined
    ? `watch: --spec-only moves specced issues to label "${cmd.agentLabel}". For a review window the build job must not trigger on it. Taskcell only checks that it is not the default build label "${DEFAULT_GITHUB_AGENT_LABEL}"; it cannot see a build job on another label. The build job's --label must be the approval label a human applies, not the loop-v1 ownership --label, which stays on every issue.`
    : undefined;
}

export async function watchLinearSource(
  cmd: WatchCommand,
  auth: AgentAuth | undefined,
  ctx: SandboxContext,
  signal: AbortSignal,
): Promise<void> {
  const linearKey = process.env.LINEAR_API_KEY;
  if (linearKey === undefined || linearKey === '') {
    throw new Error('Set LINEAR_API_KEY so Taskcell can read and update Linear issues.');
  }
  const skillsDir = cmd.skillsDir ?? process.env.SKILLS_DIR;
  if (skillsDir === undefined) {
    throw new Error('Pass --skills <dir> or set SKILLS_DIR (a clone of schpet/linear-cli /skills).');
  }
  // parseCli guarantees --label for the linear source (single-pass and loop-v1), so it is present here.
  const label = cmd.label!;

  const agentDeps = {
    ...(auth !== undefined ? { auth } : {}),
    linearKey,
    skillsDir,
    repoPath: cmd.repoPath,
    sandboxContext: ctx,
    ...pickRunOptions(cmd),
  };

  // Loop v1: activated when --spec-state is supplied. parseCli guarantees --spec-state-name and
  // --needs-info-state accompany it.
  if (cmd.specState !== undefined) {
    const specStateName = cmd.specStateName!;
    const needsInfoState = cmd.needsInfoState!;
    const specDeps: RunSpecGeneratorDeps = {
      ...(cmd.feedbackAuthors !== undefined ? { feedbackAuthors: cmd.feedbackAuthors } : {}),
      ...(auth !== undefined ? { auth } : {}),
      repoPath: cmd.repoPath,
      fetcher: new LinearCliTaskFetcher({
        ...(cmd.team !== undefined ? { team: cmd.team } : {}),
      }),
      sandboxSecrets: { LINEAR_API_KEY: linearKey },
      sandboxContext: ctx,
      ...(cmd.provider !== undefined ? { provider: cmd.provider } : {}),
      ...(cmd.customProviders !== undefined ? { customProviders: cmd.customProviders } : {}),
      ...(cmd.specModel !== undefined ? { specModel: cmd.specModel } : {}),
      ...(cmd.baseBranch !== undefined ? { baseBranch: cmd.baseBranch } : {}),
      ...(cmd.maxTurns !== undefined ? { maxTurns: cmd.maxTurns } : {}),
      skillsDir,
    };
    await watchLinearLoopV1({
      spec: {
        deps: specDeps,
        label,
        specTriggerState: cmd.specState,
        specTriggerStateName: specStateName,
        claimedState: cmd.specClaimedState ?? SPEC_CLAIMED_STATE,
        agentState: cmd.agentState ?? DEFAULT_LINEAR_AGENT_STATE,
        needsInfoState,
        ...(cmd.team !== undefined ? { team: cmd.team } : {}),
      },
      agent: {
        deps: agentDeps,
        label,
        triggerState: cmd.triggerState ?? 'unstarted',
        triggerStateName: cmd.triggerStateName ?? cmd.agentState ?? DEFAULT_LINEAR_AGENT_STATE,
        claimedState: cmd.claimedState ?? 'In Progress',
        reviewState: cmd.reviewState ?? 'In Review',
        needsInfoState,
        ...(cmd.team !== undefined ? { team: cmd.team } : {}),
      },
      concurrency: cmd.concurrency,
      intervalMs: cmd.intervalMs,
      once: cmd.once,
      ...(cmd.maxTasks !== undefined ? { maxTasks: cmd.maxTasks } : {}),
      ...(cmd.specOnly === true ? { specOnly: true } : {}),
      signal,
    });
    return;
  }

  if (cmd.specOnly === true) throw new Error('--spec-state is required with --spec-only for linear loop-v1');
  await watchLinear({
    deps: agentDeps,
    label,
    triggerState: cmd.triggerState ?? 'unstarted',
    triggerStateName: cmd.triggerStateName ?? 'Todo',
    claimedState: cmd.claimedState ?? 'In Progress',
    reviewState: cmd.reviewState ?? 'In Review',
    concurrency: cmd.concurrency,
    intervalMs: cmd.intervalMs,
    once: cmd.once,
    ...(cmd.maxTasks !== undefined ? { maxTasks: cmd.maxTasks } : {}),
    signal,
    ...(cmd.team !== undefined ? { team: cmd.team } : {}),
  });
}

export async function buildGithubDeps(cmd: WatchCommand, auth: AgentAuth | undefined, ctx: SandboxContext) {
  const deps = await githubDepsFromEnv(cmd.repoPath, cmd.repoSlug, cmd, process.env, { ...(auth !== undefined ? { auth } : {}) });
  deps.sandboxContext = ctx;
  Object.assign(deps, pickRunOptions(cmd));
  return deps;
}

export async function watchGithubSource(
  cmd: WatchCommand,
  auth: AgentAuth | undefined,
  ctx: SandboxContext,
  signal: AbortSignal,
): Promise<void> {
  const built = await buildGithubDeps(cmd, auth, ctx);
  const deps = {
    ...built,
    repoDefaultFlow: () => repoDefaultFlow(cmd.repoPath, built.repoSlug),
    assertLabelFlow: (flow: string) => assertFlowOnDefaultBranch(flow, cmd.repoPath, built.repoSlug),
  };

  // Loop v1: activated when --spec-label is supplied. parseCli guarantees --agent-label and
  // --needs-info-label accompany it.
  if (cmd.specLabel !== undefined) {
    const agentLabel = cmd.agentLabel!;
    const needsInfoLabel = cmd.needsInfoLabel!;
    const repoSlug = deps.repoSlug;
    const specDeps: RunSpecGeneratorDeps = {
      ...(cmd.feedbackAuthors !== undefined ? { feedbackAuthors: cmd.feedbackAuthors } : {}),
      ...(auth !== undefined ? { auth } : {}),
      repoPath: cmd.repoPath,
      fetcher: new GitHubTaskFetcher(repoSlug),
      sandboxContext: ctx,
      ...(cmd.provider !== undefined ? { provider: cmd.provider } : {}),
      ...(cmd.customProviders !== undefined ? { customProviders: cmd.customProviders } : {}),
      ...(cmd.specModel !== undefined ? { specModel: cmd.specModel } : {}),
      ...(cmd.baseBranch !== undefined ? { baseBranch: cmd.baseBranch } : {}),
      ...(cmd.maxTurns !== undefined ? { maxTurns: cmd.maxTurns } : {}),
      ...(cmd.skillsDir !== undefined ? { skillsDir: cmd.skillsDir } : {}),
    };
    await watchGithubLoopV1({
      spec: {
        deps: specDeps,
        repoSlug,
        specLabel: cmd.specLabel,
        claimedLabel: cmd.specClaimedLabel ?? GITHUB_SPEC_CLAIMED_LABEL,
        agentLabel,
        needsInfoLabel,
        ...(cmd.dependencyRepos !== undefined ? { dependencyRepos: cmd.dependencyRepos } : {}),
        ...(cmd.label !== undefined ? { ownerLabel: cmd.label } : {}),
        ...(cmd.issue !== undefined ? { issueRef: cmd.issue } : {}),
      },
      agent: {
        deps,
        label: agentLabel,
        claimedLabel: cmd.claimedState ?? GITHUB_CLAIMED_LABEL,
        reviewLabel: cmd.reviewState ?? GITHUB_REVIEW_LABEL,
        needsInfoLabel,
        ...(cmd.dependencyRepos !== undefined ? { dependencyRepos: cmd.dependencyRepos } : {}),
        ...(cmd.label !== undefined ? { ownerLabel: cmd.label } : {}),
        ...(cmd.issue !== undefined ? { issueRef: cmd.issue } : {}),
      },
      concurrency: cmd.concurrency,
      intervalMs: cmd.intervalMs,
      once: cmd.once,
      ...(cmd.maxTasks !== undefined ? { maxTasks: cmd.maxTasks } : {}),
      ...(cmd.specOnly === true ? { specOnly: true } : {}),
      signal,
    });
    return;
  }

  if (cmd.specOnly === true) throw new Error('--spec-label is required with --spec-only for github loop-v1');
  // parseCli guarantees --label for the single-pass github source.
  const label = cmd.label!;
  await watchGithub({
    deps,
    label,
    claimedLabel: cmd.claimedState ?? GITHUB_CLAIMED_LABEL,
    reviewLabel: cmd.reviewState ?? GITHUB_REVIEW_LABEL,
    ...(cmd.dependencyRepos !== undefined ? { dependencyRepos: cmd.dependencyRepos } : {}),
    concurrency: cmd.concurrency,
    intervalMs: cmd.intervalMs,
    once: cmd.once,
    ...(cmd.maxTasks !== undefined ? { maxTasks: cmd.maxTasks } : {}),
    ...(cmd.issue !== undefined ? { issueRef: cmd.issue } : {}),
    signal,
  });
}

export async function watchGithubProjectSource(
  cmd: WatchCommand,
  auth: AgentAuth | undefined,
  ctx: SandboxContext,
  signal: AbortSignal,
): Promise<void> {
  if (cmd.specOnly === true) throw new Error('--spec-only is not supported with --source project');
  // parseCli guarantees --project for the project source.
  const projectNumber = cmd.projectNumber!;
  const built = await buildGithubDeps(cmd, auth, ctx);
  await watchGithubProject({
    deps: { ...built, assertLabelFlow: (flow: string) => assertFlowOnDefaultBranch(flow, cmd.repoPath, built.repoSlug) },
    projectNumber,
    triggerStatus: cmd.triggerState ?? 'Todo',
    claimedStatus: cmd.claimedState ?? 'In Progress',
    reviewStatus: cmd.reviewState ?? 'In Review',
    ...(cmd.label !== undefined ? { label: cmd.label } : {}),
    concurrency: cmd.concurrency,
    intervalMs: cmd.intervalMs,
    once: cmd.once,
    ...(cmd.maxTasks !== undefined ? { maxTasks: cmd.maxTasks } : {}),
    signal,
  });
}

/** Jira: trigger by label (loop-v1: `ready for spec` / `ready for agent`) or status; own state changes are workflow transitions. */
export async function watchJiraSource(
  cmd: WatchCommand,
  auth: AgentAuth | undefined,
  ctx: SandboxContext,
  signal: AbortSignal,
): Promise<void> {
  const deps = jiraDepsFromEnv(cmd.repoPath, cmd, process.env, { ...(auth !== undefined ? { auth } : {}) });
  deps.sandboxContext = ctx;
  Object.assign(deps, pickRunOptions(cmd));
  const project = process.env['JIRA_PROJECT'];
  const projectOpt = project !== undefined && project !== '' ? { project } : {};
  const claimedState = cmd.claimedState ?? 'In Progress';
  const reviewState = cmd.reviewState ?? 'In Review';
  const common = {
    concurrency: cmd.concurrency,
    intervalMs: cmd.intervalMs,
    once: cmd.once,
    ...(cmd.maxTasks !== undefined ? { maxTasks: cmd.maxTasks } : {}),
    signal,
  };

  if (cmd.specLabel !== undefined) {
    if (cmd.agentLabel === undefined) throw new Error('--agent-label is required with --spec-label for jira loop-v1');
    const needsInfoState = cmd.needsInfoState ?? 'Needs Info';
    const specDeps: RunSpecGeneratorDeps = {
      ...(cmd.feedbackAuthors !== undefined ? { feedbackAuthors: cmd.feedbackAuthors } : {}),
      ...(auth !== undefined ? { auth } : {}),
      repoPath: cmd.repoPath,
      fetcher: new JiraTaskFetcher({ siteUrl: deps.siteUrl }, defaultJiraRequest(jiraConfigFromEnv())),
      sandboxContext: ctx,
      ...(cmd.provider !== undefined ? { provider: cmd.provider } : {}),
      ...(cmd.customProviders !== undefined ? { customProviders: cmd.customProviders } : {}),
      ...(cmd.specModel !== undefined ? { specModel: cmd.specModel } : {}),
      ...(cmd.baseBranch !== undefined ? { baseBranch: cmd.baseBranch } : {}),
      ...(cmd.maxTurns !== undefined ? { maxTurns: cmd.maxTurns } : {}),
      ...(cmd.skillsDir !== undefined ? { skillsDir: cmd.skillsDir } : {}),
    };
    await watchJiraLoopV1({
      spec: {
        deps: specDeps,
        siteUrl: deps.siteUrl,
        ...projectOpt,
        specLabel: cmd.specLabel,
        claimedLabel: cmd.specClaimedLabel ?? 'taskcell-speccing',
        agentLabel: cmd.agentLabel,
        needsInfoState,
        ...(cmd.label !== undefined ? { ownerLabel: cmd.label } : {}),
      },
      agent: {
        deps,
        ...projectOpt,
        label: cmd.agentLabel,
        claimedState,
        reviewState,
        needsInfoState,
        ...(cmd.label !== undefined ? { ownerLabel: cmd.label } : {}),
      },
      ...common,
      ...(cmd.specOnly === true ? { specOnly: true } : {}),
    });
    return;
  }

  await watchJira({
    deps,
    ...projectOpt,
    ...(cmd.label !== undefined ? { label: cmd.label } : {}),
    ...(cmd.triggerStateName !== undefined ? { triggerStatus: cmd.triggerStateName } : {}),
    claimedState,
    reviewState,
    ...(cmd.needsInfoState !== undefined ? { needsInfoState: cmd.needsInfoState } : {}),
    ...common,
  });
}

export async function watchGitlabSource(
  cmd: WatchCommand,
  auth: AgentAuth | undefined,
  ctx: SandboxContext,
  signal: AbortSignal,
): Promise<void> {
  const deps = await gitlabDepsFromEnv(cmd.repoPath, cmd.project, cmd, process.env, { ...(auth !== undefined ? { auth } : {}) });
  deps.sandboxContext = ctx;
  Object.assign(deps, pickRunOptions(cmd));

  // Loop v1: activated when --spec-label is supplied.
  if (cmd.specLabel !== undefined) {
    if (cmd.agentLabel === undefined || cmd.needsInfoLabel === undefined) {
      throw new Error('--agent-label and --needs-info-label are required with --spec-label for gitlab loop-v1');
    }
    const specDeps: RunSpecGeneratorDeps = {
      ...(cmd.feedbackAuthors !== undefined ? { feedbackAuthors: cmd.feedbackAuthors } : {}),
      ...(auth !== undefined ? { auth } : {}),
      repoPath: cmd.repoPath,
      fetcher: new GitLabTaskFetcher(deps.project),
      sandboxContext: ctx,
      ...(cmd.provider !== undefined ? { provider: cmd.provider } : {}),
      ...(cmd.customProviders !== undefined ? { customProviders: cmd.customProviders } : {}),
      ...(cmd.specModel !== undefined ? { specModel: cmd.specModel } : {}),
      ...(cmd.baseBranch !== undefined ? { baseBranch: cmd.baseBranch } : {}),
      ...(cmd.maxTurns !== undefined ? { maxTurns: cmd.maxTurns } : {}),
      ...(cmd.skillsDir !== undefined ? { skillsDir: cmd.skillsDir } : {}),
    };
    await watchGitlabLoopV1({
      spec: {
        deps: specDeps,
        project: deps.project,
        specLabel: cmd.specLabel,
        claimedLabel: cmd.specClaimedLabel ?? GITLAB_SPEC_CLAIMED_LABEL,
        agentLabel: cmd.agentLabel,
        needsInfoLabel: cmd.needsInfoLabel,
        ...(cmd.label !== undefined ? { ownerLabel: cmd.label } : {}),
      },
      agent: {
        deps,
        label: cmd.agentLabel,
        claimedLabel: cmd.claimedState ?? GITLAB_CLAIMED_LABEL,
        reviewLabel: cmd.reviewState ?? GITLAB_REVIEW_LABEL,
        needsInfoLabel: cmd.needsInfoLabel,
        ...(cmd.label !== undefined ? { ownerLabel: cmd.label } : {}),
      },
      concurrency: cmd.concurrency,
      intervalMs: cmd.intervalMs,
      once: cmd.once,
      ...(cmd.maxTasks !== undefined ? { maxTasks: cmd.maxTasks } : {}),
      ...(cmd.specOnly === true ? { specOnly: true } : {}),
      signal,
    });
    return;
  }

  if (cmd.specOnly === true) throw new Error('--spec-label is required with --spec-only for gitlab loop-v1');
  if (cmd.label === undefined) throw new Error('--label is required for gitlab watch source');
  await watchGitlab({
    deps,
    label: cmd.label,
    claimedLabel: cmd.claimedState ?? GITLAB_CLAIMED_LABEL,
    reviewLabel: cmd.reviewState ?? GITLAB_REVIEW_LABEL,
    concurrency: cmd.concurrency,
    intervalMs: cmd.intervalMs,
    once: cmd.once,
    ...(cmd.maxTasks !== undefined ? { maxTasks: cmd.maxTasks } : {}),
    signal,
  });
}
