import { runLinearIssue, runLinearParent } from '../runners/linear.js';
import { runGithubIssue, runGithubProject, githubDepsFromEnv } from '../runners/github.js';
import { runGitlabIssue, gitlabDepsFromEnv } from '../runners/gitlab.js';
import { runJiraIssue, jiraDepsFromEnv } from '../runners/jira.js';
import type { RunIssueResult } from '../runners/source-adapter.js';
import { reapContainers, dockerContainerLister, dockerContainerRemover, pruneWorktrees } from '../core/gc.js';
import { openRunEnvironment } from '../runners/run-environment.js';
import { loadProviderChoice } from './provider-choice.js';
import { pickRunOptions } from '../runners/source-adapter.js';
import type { RunLinearIssueDeps } from '../runners/linear.js';
import type { SandboxWiring } from '../sandbox/sandbox-context.js';
import type { AgentAuth } from '../agents/auth.js';
import type { FanOutOutcome } from '../pipeline/fan-out.js';
import type { Command } from './args.js';

type RunCommand = Extract<Command, { kind: 'run' }>;

/** Dispatch `taskcell run` to the right source runner, assembling deps from env + flags. */
export async function runCommand(cmd: RunCommand): Promise<void> {
  // S6: customs load + re-validate FIRST — before gc, auth, and (critically) startSandboxContext.
  // The parse-time validateProviderChoice was skipped for a non-built-in --provider (sync parser
  // can't read app.json); relying on selectAgents' internal validation instead would spin the
  // enclave — and under --llm-proxy hand the custom's key to an Anthropic-upstream sidecar —
  // before the directOnly/collision rejection fires.
  const choice = await loadProviderChoice(cmd);
  if (cmd.gcBefore) {
    const reaped = await reapContainers(dockerContainerLister(), dockerContainerRemover());
    await pruneWorktrees(cmd.repoPath);
    console.log(`gc-before: reaped ${reaped.length} stale container(s), pruned worktrees.`);
  }

  const { auth, sandbox: ctx, close } = await openRunEnvironment({ choice, egress: cmd.egress, llmProxy: cmd.llmProxy === true });

  // The runners rebuild the choice from cmd fields, so the loaded customs must ride ON cmd —
  // pickRunOptions copies field-by-field and would otherwise strip them before selectAgents.
  const cmdWithCustoms: RunCommand =
    choice.customProviders !== undefined ? { ...cmd, customProviders: choice.customProviders } : cmd;

  try {
    if (cmd.source === 'linear') {
      await runLinear(cmdWithCustoms, auth, ctx);
    } else if (cmd.source === 'project') {
      await runProject(cmdWithCustoms, ctx, { ...(auth !== undefined ? { auth } : {}) });
    } else if (cmd.source === 'jira') {
      await runJira(cmdWithCustoms, ctx, { ...(auth !== undefined ? { auth } : {}) });
    } else if (cmd.source === 'gitlab') {
      await runGitlab(cmdWithCustoms, ctx, { ...(auth !== undefined ? { auth } : {}) });
    } else {
      await runGithub(cmdWithCustoms, ctx, { ...(auth !== undefined ? { auth } : {}) });
    }
  } finally {
    await close();
  }
}

export function linearDeps(
  cmd: RunCommand,
  auth: AgentAuth | undefined,
  sandboxContext: SandboxWiring,
): RunLinearIssueDeps {
  const linearKey = process.env.LINEAR_API_KEY;
  if (linearKey === undefined || linearKey === '') {
    throw new Error('Set LINEAR_API_KEY so the in-sandbox linear CLI can read the issue.');
  }
  const skillsDir = cmd.skillsDir ?? process.env.SKILLS_DIR;
  if (skillsDir === undefined) {
    throw new Error('Pass --skills <dir> or set SKILLS_DIR (a clone of schpet/linear-cli /skills).');
  }
  return {
    ...(auth !== undefined ? { auth } : {}),
    linearKey,
    skillsDir,
    repoPath: cmd.repoPath,
    sandboxContext,
    ...(cmd.reuse === true ? { reuse: true } : {}),
    ...(cmd.forkN !== undefined ? { forkN: cmd.forkN } : {}),
    ...pickRunOptions(cmd),
  };
}

async function runLinear(
  cmd: RunCommand,
  auth: AgentAuth | undefined,
  sandboxContext: SandboxWiring,
): Promise<void> {
  const deps = linearDeps(cmd, auth, sandboxContext);
  if (!cmd.parent) {
    const result = await runLinearIssue(cmd.id, deps);
    report(result);
    return;
  }
  const { parent, outcomes } = await runLinearParent(cmd.id, deps, { concurrency: cmd.concurrency });
  console.log(`Parent: ${parent.id} — ${parent.title} (${parent.children.length} sub-tasks)`);
  reportFanOut(outcomes, parent.children.length);
}

export async function runGithub(
  cmd: RunCommand,
  sandboxContext: SandboxWiring,
  /** The auth the run environment resolved; absent (tests), it is resolved from the env. */
  resolved?: { auth?: AgentAuth },
): Promise<void> {
  const deps = await githubDepsFromEnv(cmd.repoPath, cmd.repoSlug, cmd, process.env, resolved);
  deps.sandboxContext = sandboxContext;
  if (cmd.reuse === true) deps.reuse = true;
  if (cmd.forkN !== undefined) deps.forkN = cmd.forkN;
  Object.assign(deps, pickRunOptions(cmd));
  const result = await runGithubIssue(cmd.id, deps);
  report(result);
}

export async function runJira(
  cmd: RunCommand,
  sandboxContext: SandboxWiring,
  resolved?: { auth?: AgentAuth },
): Promise<void> {
  if (cmd.parent) throw new Error('--parent is not supported with --jira.');
  const deps = jiraDepsFromEnv(cmd.repoPath, cmd, process.env, resolved);
  deps.sandboxContext = sandboxContext;
  if (cmd.reuse === true) deps.reuse = true;
  if (cmd.forkN !== undefined) deps.forkN = cmd.forkN;
  Object.assign(deps, pickRunOptions(cmd));
  report(await runJiraIssue(cmd.id, deps));
}

export async function runGitlab(
  cmd: RunCommand,
  sandboxContext: SandboxWiring,
  /** The auth the run environment resolved; absent (tests), it is resolved from the env. */
  resolved?: { auth?: AgentAuth },
): Promise<void> {
  if (cmd.parent) throw new Error('--parent is not supported with --gitlab.');
  // If --gitlab-project is absent, extract project from the ref prefix (group/project#42).
  const projectFromRef = cmd.project === undefined && cmd.id.includes('#')
    ? cmd.id.split('#')[0]
    : undefined;
  const deps = await gitlabDepsFromEnv(cmd.repoPath, cmd.project ?? projectFromRef, cmd, process.env, resolved);
  deps.sandboxContext = sandboxContext;
  if (cmd.reuse === true) deps.reuse = true;
  if (cmd.forkN !== undefined) deps.forkN = cmd.forkN;
  Object.assign(deps, pickRunOptions(cmd));
  const result = await runGitlabIssue(cmd.id, deps);
  report(result);
}

export async function runProject(
  cmd: RunCommand,
  sandboxContext: SandboxWiring,
  /** The auth the run environment resolved; absent (tests), it is resolved from the env. */
  resolved?: { auth?: AgentAuth },
): Promise<void> {
  const projectNumber = Number(cmd.id);
  const deps = await githubDepsFromEnv(cmd.repoPath, cmd.repoSlug, cmd, process.env, resolved);
  deps.sandboxContext = sandboxContext;
  if (cmd.forkN !== undefined) deps.forkN = cmd.forkN;
  Object.assign(deps, pickRunOptions(cmd));
  const { tasks, outcomes } = await runGithubProject(deps, {
    projectNumber,
    concurrency: cmd.concurrency,
    ...(cmd.label !== undefined ? { label: cmd.label } : {}),
  });
  console.log(`Project ${projectNumber} (${deps.repoSlug}): ${tasks.length} task(s)`);
  reportFanOut(outcomes, tasks.length);
}

function report(result: RunIssueResult): void {
  const { id } = result.task;
  if (result.prUrl !== undefined) {
    console.log(`PR for review: ${result.prUrl} (linked back onto ${id})`);
    return;
  }
  if (result.unknownFlow === true) {
    console.log(`Unknown flow label — no PR for ${id}.`);
    return;
  }
  if (result.parked === true) {
    console.log(`Waiting at a flow gate — no PR for ${id}.`);
    return;
  }
  if (result.ended !== undefined) {
    console.log(`Flow ended — no PR for ${id}: ${result.ended}`);
    return;
  }
  console.log(
    result.secretBlocked === true
      ? `Secret scan blocked publish — no PR for ${id} (masked findings printed above).`
      : `No changes — no PR for ${id}.`,
  );
}

/** Print a fan-out summary (one line per task + totals). Shared by --parent and --project. */
function reportFanOut<I extends { id: string }, T extends { prUrl?: string; secretBlocked?: boolean; parked?: boolean; unknownFlow?: boolean; ended?: string }>(
  outcomes: ReadonlyArray<FanOutOutcome<I, T>>,
  total: number,
): void {
  let opened = 0;
  let failed = 0;
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled') {
      if (outcome.value.prUrl !== undefined) opened += 1;
      const status =
        outcome.value.prUrl ??
        (outcome.value.secretBlocked === true ? 'secret scan blocked (no PR)' : outcome.value.unknownFlow === true ? 'unknown flow label (no PR)' : outcome.value.parked === true ? 'waiting at a flow gate (no PR)' : outcome.value.ended !== undefined ? 'flow ended (no PR)' : 'no changes (no PR)');
      console.log(`  ${outcome.item.id}: ${status}`);
    } else {
      failed += 1;
      console.log(`  ${outcome.item.id}: FAILED — ${String(outcome.reason)}`);
    }
  }
  console.log(`Done: ${opened} PR(s) opened, ${failed} failed, of ${total}.`);
}
