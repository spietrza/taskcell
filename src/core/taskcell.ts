import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { execa } from 'execa';
import { WorktreeManager } from '../worktree/manager.js';
import { SkillRegistry } from '../context/skill-registry.js';
import { renderPrompt } from '../context/prompt-engine.js';
import { hasTerminationSignal } from '../structured/extract.js';
import { captureSession, hostSessionFile, isSafeSessionId, restoreSession, sessionPath } from '../agents/session-store.js';
import { IDLE_STOP_REASON } from '../agents/claude-stream.js';
import { agentCapabilities, agentFamily, cacheEfficiency } from '../agents/provider.js';
import { stageMetric } from './run-metric.js';
import { redactTiming, type TraceResult } from './run-trace.js';
import { assertStatePath, ensureStateDir, stateDir } from './state-path.js';
import { createLogger } from './logger.js';
import { installSignalCleanup, trackSandbox, untrackSandbox } from './cleanup.js';
import { acquireSandboxSlot, releaseSandboxSlot } from './concurrency.js';
import { HeadMovedError, ProviderLimitError, SandboxError, StageTimeoutError, WorkflowGuardError, WorktreeError } from './errors.js';
import { DEFAULT_BASE_BRANCH, assertSafeBaseBranch, redactGitError, resolveRemoteBaseRef } from './base-branch.js';
import type { GateConfig, RuleFilesMode } from '../context/gate-config.js';
import { exportWorkspace, isCiConfigPath } from '../sandbox/copy-back.js';
import { overlaySandboxInstructions, snapshotSandboxInstructions, snapshotSkillBodies, type SkillBody } from './sandbox-instructions.js';
import type { RunOptions, RunResult, ExitReason, ReasoningEffort } from './types.js';
import type { IsolatedSandboxProvider } from '../sandbox/provider.js';
import type { AgentProvider, AgentUsage, ToolPolicy } from '../agents/provider.js';
import type { TaskcellLogger } from './logger.js';

const WORKDIR = '/workspace';
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_TURNS = 6;

/**
 * Which commit a task starts from. `'base'`: origin's copy of `baseBranch` when it is ahead of the
 * local one (see resolveRemoteBaseRef; the local copy when it is kept). `'reuse'`: an existing run
 * branch keeps its own history, and the local `baseBranch` is only the baseline a fresh branch is cut
 * from and new commits are measured against. `{ prHead }`: that branch as it is on origin (revise-pr),
 * guarded by `headRefOid` — the PR's own head SHA — so a same-named but different branch (the
 * same-named-branch case for a fork PR; see the comment in resolveStartRef) is never used as the start.
 */
export type TaskStart = 'base' | 'reuse' | { prHead: string; headRefOid: string };

export interface PrepareOptions {
  taskId: string;
  localRepoPath: string;
  /** The branch the task is for: the cut point of a 'base'/'reuse' start, and what the PR/MR targets. */
  baseBranch: string;
  /** Which commit the task starts from. Resolved once, here, and recorded as RunContext.startRef. */
  start: TaskStart;
  /** 'base' only: keep a local base that is ahead of/diverged from origin (default: outside CI only). See resolveRemoteBaseRef. */
  keepLocalIfAhead?: boolean;
  /** Override the run branch prefix (white-label mode: e.g. `feat/`). Default MINT_BRANCH_PREFIX. */
  branchPrefix?: string;
  /** Override the run branch/path id (white-label mode: bare issue number). Default taskId. */
  branchId?: string;
  skills?: string[];
  /** Provider name (AgentProvider.name) used to select the skill injection target format. */
  agentName?: string;
  /** Provider name for the review stage; when different from agentName, skills are injected for both families. */
  reviewAgentName?: string;
  /** Provider name of the implementer fallback; its family gets skills too, or the rescued stage runs without them. */
  fallbackAgentName?: string;
  /** Providers that flow stages are pinned to; their families get skills too. */
  stageAgentNames?: string[];
  sandbox: IsolatedSandboxProvider;
  logger?: TaskcellLogger;
}

export interface RunContext {
  taskId: string;
  sandbox: IsolatedSandboxProvider;
  worktreePath: string;
  branch: string;
  home: string;
  localRepoPath: string;
  /** The branch the task is for (PrepareOptions.baseBranch): the pre-push rebase fetches it and the PR/MR targets it. */
  baseBranch: string;
  /** The commit the task started from, as a SHA. The worktree cut, the closing-keyword scan and the pre-push rebase all measure from it. */
  startRef: string;
  wm: WorktreeManager;
  log: TaskcellLogger;
  /** CI config files the agent added or edited in the sandbox, which copy-back dropped. The PR/MR description or revision summary lists them. */
  droppedCiPaths?: Set<string>;
  /** Rule files (RULE_PATH) copy-back dropped under `ruleFiles: "drop"`; the PR/MR description or revision summary lists them. */
  droppedRulePaths?: Set<string>;
  /** gate-config.json `ruleFiles` from the base; unset is "disclose". "drop" makes copy-back drop rule files. */
  ruleFiles?: RuleFilesMode;
  /** Why `ruleFiles` fell back to "disclose" (base unreadable or gate-config.json unparseable); the PR/MR description or revision summary says so. */
  ruleFilesFallback?: string;
  /** The base's gate config, loaded once per run: `extraGlobs` and `ruleFiles` both come from it. */
  gateConfig?: GateConfig;
  /** Trusted ref (the default branch) whose instruction files every stage's agent sees instead of the worktree's. Unset: the worktree's own. */
  instructionRef?: string;
  /** Instruction files in the sandbox right after provisioning (path -> hash): the only sandbox-only ones the overlay keeps. */
  provisionedInstructions?: Map<string, string>;
  /** Skill bodies the factory injected under `.vanguard/skills/` (path -> body): the overlay puts these back and drops any other. */
  provisionedSkillBodies?: Map<string, SkillBody>;
}

export interface StageInput {
  promptTemplate: string;
  agent: AgentProvider;
  /** Stage name, used to scope structured lifecycle logs. */
  stageName?: string;
  variables?: Record<string, string>;
  effort?: ReasoningEffort;
  maxTurns?: number;
  maxBudgetUsd?: number;
  timeoutMs?: number;
  /** Throw StageTimeoutError instead of copying back the partial work of a timed-out stage. */
  discardOnTimeout?: boolean;
  resumeSessionId?: string;
  forkSession?: boolean;
  systemPrompt?: string;
  mcpConfig?: string;
  allowedTools?: string[];
  toolPolicy?: ToolPolicy;
  model?: string;
  signal?: AbortSignal;
  /**
   * When false, skip syncing sandbox files back to the worktree (read-only stage: no diff). Default true.
   * Intentionally not exposed on the single-stage `run()`/`RunOptions` wrapper: that path always copies
   * back. The asymmetry is deliberate — do NOT add copyBack to RunOptions.
   */
  copyBack?: boolean;
  /**
   * Ref whose instruction files (CLAUDE.md, AGENTS.md, .claude/, .cursor/, …) the agent sees in the sandbox
   * instead of the change's own; defaults to ctx.instructionRef. The worktree and the copied-back diff keep
   * the change's files (plus the agent's own edits), never the overlay.
   */
  instructionRef?: string;
  /** Effective per-stage budget cap in USD (for metric logging only). */
  stageCapUsd?: number;
  /** Remaining global budget before this stage (for metric logging only). */
  remainingBudgetUsd?: number;
}

export interface RunDeps {
  /**
   * Runs on the fresh worktree before sandbox startup/copyIn and skill loading. May commit on the
   * throwaway branch (HEAD then differs from startRef). Uncommitted files prevent disposal and
   * would be included by stages with copyBack enabled. Reviewers use this to seed trusted instructions.
   */
  seedWorktree?: (worktreePath: string) => Promise<void>;
  worktrees?: WorktreeManager;
  /**
   * Skills to inject, or a resolver called with the new worktree's path, so repo skills can be read
   * from the tree the run starts from rather than from the host checkout.
   */
  skills?: SkillRegistry | ((worktreePath: string) => Promise<SkillRegistry>);
}

async function resolveHome(sandbox: IsolatedSandboxProvider): Promise<string> {
  const res = await sandbox.exec('printf %s "$HOME"');
  const home = res.stdout.trim();
  if (home === '') throw new SandboxError('Could not resolve $HOME in the sandbox');
  return home;
}

/** `git rev-parse` of `ref` as a commit SHA, or '' when it names no commit (or no such ref). */
async function revParseCommit(cwd: string, ref: string): Promise<string> {
  return (await execa('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd, reject: false })).stdout.trim();
}

/**
 * Resolve PrepareOptions.start to the SHA the task starts from. Decided once, here, so the worktree
 * cut, the closing-keyword scan and the pre-push rebase cannot disagree, and no caller lands on a
 * default base by leaving it out. A SHA, not a ref: a concurrent run's fetch cannot move it and a
 * same-named tag cannot shadow it. Returns undefined only for a 'reuse' start whose base names no
 * commit here: the base is then unused when an existing run branch is picked up (prepareContext
 * measures from that branch instead), and a fresh cut fails in WorktreeManager.create as it always did.
 */
async function resolveStartRef(opts: PrepareOptions, log: TaskcellLogger): Promise<string | undefined> {
  const { localRepoPath: cwd, baseBranch, start } = opts;
  // ctx.baseBranch feeds a fetch and the PR/MR target later; validate it here, whatever the start kind.
  assertSafeBaseBranch(baseBranch);
  let ref: string;
  let what: string;
  if (start === 'base') {
    ref = await resolveRemoteBaseRef(cwd, baseBranch, { logger: log, ...(opts.keepLocalIfAhead !== undefined ? { keepLocalIfAhead: opts.keepLocalIfAhead } : {}) });
    what = baseBranch;
  } else if (start === 'reuse') {
    // The base as this clone has it, never fetched: a reused branch keeps its own history. The local
    // branch first (the full ref, so a same-named tag cannot shadow it), then the tracking ref a
    // single-branch clone may hold instead, then whatever git makes of the bare name.
    for (const candidate of [`refs/heads/${baseBranch}`, `refs/remotes/origin/${baseBranch}`, baseBranch]) {
      const sha = await revParseCommit(cwd, candidate);
      if (sha !== '') return sha;
    }
    return undefined;
  } else {
    // The PR head as it is on origin, so a revision continues the PR, not the base. Same-repo PRs
    // only (callers must have refused a cross-repository PR already — see the isCrossRepository guard
    // in revise-pr.ts): a fork PR's head is not on origin, so a same-named origin branch, or nothing, is
    // fetched instead. The head ref name is author-controlled: --end-of-options keeps a "-"-led name
    // from parsing as a git option, and the full refs/heads/ source keeps a "+"-led name (legal in git)
    // from reading as a force refspec.
    // No credential prompt from a daemon and a bounded wait, as in resolveRemoteBaseRef; the failure is
    // reported masked, never as raw git stderr.
    const fetch = await execa('git', ['fetch', '--end-of-options', 'origin', `refs/heads/${start.prHead}`], { cwd, reject: false, env: { GIT_TERMINAL_PROMPT: '0' }, timeout: 60_000 });
    if (fetch.exitCode !== 0) throw new WorktreeError(`Cannot fetch origin/${start.prHead} for ${opts.taskId}: ${redactGitError(fetch)}`);
    const sha = await revParseCommit(cwd, 'FETCH_HEAD');
    if (sha === '') throw new WorktreeError(`Cannot resolve the start commit for ${opts.taskId}: origin/${start.prHead} (FETCH_HEAD) is not a commit in ${cwd}`);
    // Belt-and-braces against the same-named-branch substitution above: even same-repo, FETCH_HEAD must
    // be exactly the PR's own head SHA, not a stale or diverged copy of the ref by that name.
    if (sha !== start.headRefOid) {
      throw new HeadMovedError(`Cannot start ${opts.taskId} from origin/${start.prHead}: fetched ${sha}, expected PR head ${start.headRefOid}`);
    }
    return sha;
  }
  const sha = await revParseCommit(cwd, ref);
  if (sha === '') throw new WorktreeError(`Cannot resolve the start commit for ${opts.taskId}: ${what} (${ref}) is not a commit in ${cwd}`);
  return sha;
}

/** Provision worktree + sandbox + skills for one task. Caller owns disposeContext(). */
export async function prepareContext(opts: PrepareOptions, deps: RunDeps = {}): Promise<RunContext> {
  const log = opts.logger ?? createLogger();
  const wm = deps.worktrees ?? new WorktreeManager(opts.localRepoPath);
  let startRef = await resolveStartRef(opts, log);
  const wt = await wm.create(opts.taskId, startRef ?? opts.baseBranch, {
    ...(opts.start === 'reuse' ? { reuse: true } : {}),
    ...(opts.branchPrefix !== undefined ? { branchPrefix: opts.branchPrefix } : {}),
    ...(opts.branchId !== undefined ? { branchId: opts.branchId } : {}),
  });
  if (startRef === undefined) {
    // A reused branch in a clone that does not carry the base at all: the branch's own tip is the only
    // baseline there is (new commits are measured from it; nothing older is on the base either way).
    startRef = await revParseCommit(wt.path, 'HEAD');
    if (startRef === '') throw new WorktreeError(`Cannot resolve the start commit for ${opts.taskId}: ${opts.baseBranch} is not a commit in ${opts.localRepoPath} and ${wt.branch} has no head`);
    log.warn({ taskId: opts.taskId, baseBranch: opts.baseBranch, startRef }, `reuse: ${opts.baseBranch} is not a commit here — measuring from the tip of ${wt.branch}`);
  }
  try {
    await deps.seedWorktree?.(wt.path);
  } catch (error) {
    // A seed that failed part way leaves a half-seeded (and likely dirty) worktree nothing else
    // owns: remove it forcibly here so no orphan is left behind. A reused worktree holds a prior
    // run's work, so it stays.
    if (opts.start !== 'reuse') {
      await wm.remove(wt.path, true).catch((cause: unknown) => log.warn({ taskId: opts.taskId, error: cause }, 'failed to remove worktree after a failed seed'));
    }
    throw error;
  }
  // Acquire a host concurrency slot before booting the sandbox, so a fan-out can't start more
  // sandboxes than the host can hold (blocks until a slot frees).
  await acquireSandboxSlot(opts.sandbox);
  installSignalCleanup();
  try {
    await opts.sandbox.start();
    // The sandbox is live now: track it so a SIGINT/SIGTERM destroys it.
    trackSandbox(opts.sandbox);
    const home = await resolveHome(opts.sandbox);
    await opts.sandbox.copyIn(wt.path, WORKDIR);
    await seedSandboxGit(opts.sandbox);
    const skills = typeof deps.skills === 'function' ? await deps.skills(wt.path) : (deps.skills ?? new SkillRegistry({}));
    await skills.injectAll(opts.sandbox, home, opts.agentName, opts.reviewAgentName, opts.fallbackAgentName, ...(opts.stageAgentNames ?? []));
    // Unlistable: an empty snapshot, so the overlay drops every sandbox-only instruction file (fails closed).
    const provisionedInstructions = await snapshotSandboxInstructions(opts.sandbox).catch(() => new Map<string, string>());
    // No fallback: an empty snapshot would silently strip every skill from the review stages.
    const provisionedSkillBodies = await snapshotSkillBodies(opts.sandbox);
    const ctx: RunContext = {
      taskId: opts.taskId,
      sandbox: opts.sandbox,
      worktreePath: wt.path,
      branch: wt.branch,
      home,
      localRepoPath: opts.localRepoPath,
      baseBranch: opts.baseBranch,
      startRef,
      wm,
      log,
      provisionedInstructions,
      provisionedSkillBodies,
    };
    // The one place the start commit is announced: everything downstream reads ctx.startRef.
    ctx.log.info({ taskId: opts.taskId, baseBranch: opts.baseBranch, startRef }, 'run start');
    return ctx;
  } catch (error) {
    // Provisioning failed: untrack, free the slot, and tear down so nothing is orphaned.
    untrackSandbox(opts.sandbox);
    await opts.sandbox.destroy().catch(() => undefined);
    releaseSandboxSlot(opts.sandbox);
    throw error;
  }
}

/**
 * Replace the sandbox workspace with the worktree after the host changed it (e.g. a base merge). copyIn
 * overlays, so the workspace is emptied first: a file the merge deleted must not survive in the sandbox
 * and be copied back as a new file.
 */
export async function refreshSandboxWorkspace(ctx: RunContext): Promise<void> {
  const wipe = await ctx.sandbox.exec(`find ${WORKDIR} -mindepth 1 -delete`);
  if (wipe.exitCode !== 0) throw new WorktreeError(`Could not clear the sandbox workspace: ${wipe.stderr}`);
  await ctx.sandbox.copyIn(ctx.worktreePath, WORKDIR);
  await seedSandboxGit(ctx.sandbox);
}

/**
 * Reseed an in-sandbox, self-contained git repo at the workspace root so the agent's own
 * `git diff` / `git status` work. copyIn brings the host's linked-worktree `.git` *file pointer*
 * (`gitdir: <host path>`), which resolves to a host path that does not exist in the container — so
 * every git command fails inside the sandbox and the agent loses its only ground truth for "did my
 * edit land?". Starved of that signal, weaker models confabulate completion ("already present, no
 * edits required") and the stage produces an empty diff.
 *
 * We replace that dangling pointer with a throwaway repo seeded from the copied-in tree as a single
 * baseline commit. The agent can then diff its work against the baseline. This repo never reaches the
 * host: the copy-back PATH_POLICY excludes `.git`, and the authoritative diff is still computed
 * host-side in syncSandboxToWorktree against the real worktree. `.gitignore` (present in the tree)
 * keeps node_modules out of the baseline. Best-effort: a failure here must not abort provisioning, so
 * we swallow errors.
 */
async function seedSandboxGit(sandbox: IsolatedSandboxProvider): Promise<void> {
  const script = [
    `cd ${WORKDIR}`,
    'rm -rf .git',
    'git init -q',
    'git config user.email agent@vanguard.local',
    'git config user.name vanguard',
    'git add -A',
    'git commit -q -m "vanguard baseline" --no-verify || true',
  ].join(' && ');
  await sandbox.exec(script).catch(() => undefined);
}

/**
 * Drop a skipped stage's edits from the sandbox, so no later copy-back ships them. Unlike
 * refreshSandboxWorkspace, ignored files (node_modules) stay.
 */
export async function discardSandboxEdits(ctx: RunContext): Promise<void> {
  // Cancelling `docker exec` leaves the CLI running inside: kill what still works in the workspace (not the keep-alive).
  await ctx.sandbox.exec(
    `cd /; for d in /proc/[0-9]*; do p=${'$'}{d#/proc/}; if [ "$p" = 1 ] || [ "$p" = "$$" ]; then continue; fi; case "$(readlink $d/cwd)" in ${WORKDIR}|${WORKDIR}/*) ;; *) continue;; esac; [ "$(tr '\\0' ' ' < $d/cmdline)" = "sleep infinity " ] || kill -KILL $p; done 2>/dev/null; true`,
  );
  // The repo is moved aside, not reseeded: its baseline must stay, or `git diff HEAD` would hide the implementer's work.
  // The injected skills are untracked and not in the worktree, so the wipe must leave them.
  const saved = '/tmp/taskcell-sandbox-git';
  const restore = async (): Promise<void> => {
    await ctx.sandbox.copyIn(ctx.worktreePath, WORKDIR);
    const restored = await ctx.sandbox.exec(`cd ${WORKDIR} && rm -f .git && mv ${saved} .git`);
    if (restored.exitCode !== 0) throw new WorktreeError(`Could not restore the sandbox git repo: ${restored.stderr}`);
  };
  // The stage may have written ignore rules to hide its files: drop them all, and copy the worktree's back
  // before listing what to remove. Rules inside node_modules stay, so where the repo does not ignore node_modules a
  // file hidden there survives; copy-back never ships it.
  const unignored = await ctx.sandbox.exec(
    `cd ${WORKDIR} && rm -f .git/index.lock .git/info/exclude && git reset -q && find . -name .gitignore -not -path './.git/*' -not -path '*/node_modules/*' -delete && rm -rf ${saved} && mv .git ${saved}`,
  );
  // A repo too broken for that: start the workspace over.
  if (unignored.exitCode !== 0) return refreshSandboxWorkspace(ctx);
  // Nothing is wiped yet, and copyIn cannot put a file back where the stage left a non-empty directory.
  try {
    await restore();
  } catch {
    return refreshSandboxWorkspace(ctx);
  }
  const wiped = await ctx.sandbox.exec(
    `cd ${WORKDIR} && git -c core.excludesFile=/dev/null ls-files -z --cached --others --exclude-standard --exclude=.vanguard/skills --exclude='.cursor/rules/*.mdc' | xargs -0 rm -f -- && mv .git ${saved}`,
  );
  if (wiped.exitCode !== 0) return refreshSandboxWorkspace(ctx);
  await restore();
}

/** CI config paths (`.github/workflows/`, `.github/actions/`, `.gitlab-ci.yml`, any .yml/.yaml under `.gitlab/` at any depth, `.taskcell/flows/`, JS/TS under `.taskcell/`, plus a `.github`/`.gitlab` entry standing in for that directory — see copy-back's PATH_POLICY) among changed paths. Empty ⇒ clean. */
export function workflowPaths(paths: string[]): string[] {
  return paths.filter((path) => isCiConfigPath(path)).sort();
}

/** Throws WorkflowGuardError (logged) if a changed path is CI config. */
export function assertNoWorkflowChanges(paths: string[], log: TaskcellLogger, taskId: string): void {
  const offending = workflowPaths(paths);
  if (offending.length === 0) return;
  log.error({ taskId, paths: offending }, 'diff guard: blocked commit — diff touches CI config (hard constraint)');
  throw new WorkflowGuardError(`Diff touches forbidden CI config path(s): ${offending.join(', ')}`);
}

/** The copy-back warning names this many dropped files and counts the rest. */
const DROPPED_CI_LOGGED = 20;

/** Copy the sandbox workspace back onto the worktree via a staging dir, then return the resulting diff. */
async function syncSandboxToWorktree(ctx: RunContext): Promise<string> {
  const staging = await ensureStateDir(ctx.localRepoPath, join(stateDir(ctx.localRepoPath), 'staging', ctx.taskId));
  try {
    const { dropped, droppedRules, ignoredDeletions, deletionsSkipped, gitCaseVariants } = await exportWorkspace(ctx.sandbox, WORKDIR, staging, ctx.worktreePath, { dropRuleFiles: ctx.ruleFiles === 'drop', ...(ctx.provisionedInstructions !== undefined ? { provisionedRules: ctx.provisionedInstructions } : {}) });
    if (gitCaseVariants.length > 0) {
      ctx.log.warn(
        { taskId: ctx.taskId, count: gitCaseVariants.length, paths: gitCaseVariants.slice(0, DROPPED_CI_LOGGED) },
        'copy-back: dropped .git case variant (.GIT, .Git/ are never synced back: they would replace the worktree .git on a case-insensitive host)',
      );
    }
    if (deletionsSkipped !== undefined) {
      ctx.log.warn({ taskId: ctx.taskId, reason: deletionsSkipped }, 'copy-back: file deletions were not synced to the worktree');
    }
    if (ignoredDeletions.length > 0) {
      ctx.log.warn(
        { taskId: ctx.taskId, count: ignoredDeletions.length, paths: ignoredDeletions.slice(0, DROPPED_CI_LOGGED) },
        'copy-back: ignored deletion paths that are not relative paths inside the worktree',
      );
    }
    if (dropped.length > 0) {
      ctx.log.warn(
        { taskId: ctx.taskId, count: dropped.length, paths: dropped.slice(0, DROPPED_CI_LOGGED) },
        'copy-back: dropped CI config path (.github/workflows, .github/actions, .gitlab-ci.yml, .gitlab/ YAML, .taskcell/flows and .taskcell/ JS/TS are never synced back)',
      );
      const recorded = (ctx.droppedCiPaths ??= new Set());
      for (const path of dropped) recorded.add(path);
    }
    if (droppedRules.length > 0) {
      ctx.log.warn(
        { taskId: ctx.taskId, count: droppedRules.length, paths: droppedRules.slice(0, DROPPED_CI_LOGGED) },
        'copy-back: dropped rule file (gate-config ruleFiles is "drop")',
      );
      const recorded = (ctx.droppedRulePaths ??= new Set());
      for (const path of droppedRules) recorded.add(path);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  const diff = await ctx.wm.diff(ctx.worktreePath);
  // Paths from git, not parsed diff headers: diff content lines can start with `+++ ` or `--- `.
  assertNoWorkflowChanges(await ctx.wm.changedPaths(ctx.worktreePath), ctx.log, ctx.taskId);
  return diff;
}

/** Run one agent stage against an existing context. Multiple stages can share a context (pipeline). */
export async function runAgent(ctx: RunContext, input: StageInput): Promise<RunResult> {
  const startedAt = Date.now();
  ctx.log.info(
    { taskId: ctx.taskId, ...(input.stageName !== undefined ? { stage: input.stageName } : {}) },
    'stage start',
  );
  const maxTurns = input.maxTurns ?? DEFAULT_MAX_TURNS;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const sources = [input.signal, timeout.signal].filter((s): s is AbortSignal => s !== undefined);
  const signal = AbortSignal.any(sources);

  // A claude-CLI session id names host files (capture/restore below) and comes from agent output, so
  // one that is not a plain id token is dropped: the stage runs without resume rather than on a path.
  const claudeFamily = agentFamily(input.agent.name) === 'claude-cli';
  const safeSession = (id: string | undefined): string | undefined => {
    if (id === undefined || !claudeFamily || isSafeSessionId(id)) return id;
    ctx.log.warn({ taskId: ctx.taskId, sessionId: JSON.stringify(id).slice(0, 80) }, 'ignoring malformed session id');
    return undefined;
  };
  // A provider that cannot resume ignores the id; callers re-send the full prompt (see agentCapabilities).
  const caps = agentCapabilities(input.agent);
  const resumeSessionId = caps.resume ? safeSession(input.resumeSessionId) : undefined;

  try {
    // Only the claude-CLI providers have a captured jsonl to restore (see captureSession below); codex/cursor
    // keep their chat in the sandbox, so a restore would copyIn a host file that never existed and throw.
    if (resumeSessionId !== undefined && claudeFamily) {
      // Within a shared sandbox the session is already present natively (the prior stage wrote it).
      // Restoring it would overwrite the agent-owned jsonl with a root-owned copy the agent cannot
      // read, breaking resume. Only restore for a true cross-run resume, when it is not present.
      const present = await ctx.sandbox.exists(sessionPath(ctx.home, WORKDIR, resumeSessionId));
      if (!present) {
        const hostFile = hostSessionFile(join(stateDir(ctx.localRepoPath), 'sessions', ctx.taskId), resumeSessionId);
        await assertStatePath(ctx.localRepoPath, hostFile);
        await restoreSession(ctx.sandbox, { home: ctx.home, cwd: WORKDIR, sessionId: resumeSessionId, hostFile });
      }
    }

    const prompt = await renderPrompt(input.promptTemplate, { variables: input.variables ?? {}, sandbox: ctx.sandbox });

    const instructionRef = input.instructionRef ?? ctx.instructionRef;
    const restoreInstructions = instructionRef !== undefined ? await overlaySandboxInstructions(ctx, instructionRef) : undefined;
    const gen = input.agent.run({
      prompt: caps.systemPrompt === 'prepend' && input.systemPrompt !== undefined ? `${input.systemPrompt}\n\n${prompt}` : prompt,
      sandbox: ctx.sandbox,
      workdir: WORKDIR,
      home: ctx.home,
      maxTurns,
      signal,
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.maxBudgetUsd !== undefined ? { maxBudgetUsd: input.maxBudgetUsd } : {}),
      ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
      ...(input.forkSession !== undefined ? { forkSession: input.forkSession } : {}),
      ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
      ...(input.mcpConfig !== undefined ? { mcpConfig: input.mcpConfig } : {}),
      ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
      ...(input.toolPolicy !== undefined ? { toolPolicy: input.toolPolicy } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
    });

    let finalText = '';
    let turns = 0;
    let sessionId = resumeSessionId;
    let usage: AgentUsage | undefined;
    let costUsd: number | undefined;
    let transcript: string | undefined;
    let traced: TraceResult | undefined;
    let modelUsed = input.model;
    let cachedInInput: true | undefined;
    let billing: 'api' | 'subscription' | undefined;
    let stopReason: string | undefined;
    let lastBlock: string | undefined;

    const timedOut = (): boolean => timeout.signal.aborted && input.signal?.aborted !== true;
    const timeoutError = (cause?: unknown): StageTimeoutError =>
      new StageTimeoutError(`${input.stageName ?? 'agent'} stage timed out after ${(input.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 60_000} min`, { cause });

    try {
      for (;;) {
        const next = await gen.next();
        if (next.done) {
          finalText = next.value.finalText;
          turns = next.value.turns;
          if (next.value.sessionId !== undefined) sessionId = safeSession(next.value.sessionId) ?? sessionId;
          usage = next.value.usage;
          costUsd = next.value.costUsd;
          transcript = next.value.transcript;
          traced = next.value.trace;
          if (next.value.model !== undefined) modelUsed = next.value.model;
          cachedInInput = next.value.cachedInInput;
          billing = next.value.billing;
          stopReason = next.value.stopReason;
          lastBlock = next.value.lastBlock;
          break;
        }
        if (next.value.sessionId !== undefined) sessionId = safeSession(next.value.sessionId) ?? sessionId;
        // DEBUG-ONLY: this line logs raw model output (`text`) and may contain task content; it must
        // stay at debug level. Never log prompts or secrets, and never raise this to info.
        ctx.log.debug({ taskId: ctx.taskId, text: next.value.text }, 'agent turn');
      }
    } catch (err) {
      // The killed CLI surfaces as a crash; a structured provider limit is still the provider's.
      if (timedOut() && !(err instanceof ProviderLimitError)) throw timeoutError(err);
      throw err;
    } finally {
      // Before copy-back: the overlay must not reach the diff; the agent's own edits only do when the stage copies back.
      await restoreInstructions?.(input.copyBack !== false);
    }
    // A gateway that predates the requested model can silently serve its own default instead of
    // erroring (live case: Meridian 1.43.0's bundled SDK answered claude-fable-5 requests with
    // claude-sonnet-4-6). Surface the swap loudly. Aliases ('opus', 'sonnet') legitimately resolve
    // to versioned ids, so only exact full-id requests (claude-*) are checked, and only on the Claude CLI:
    // cursor maps a claude-* request to an Auto mode and reports the routed model's display name.
    if (
      input.model !== undefined &&
      input.model.startsWith('claude-') &&
      agentFamily(input.agent.name) === 'claude-cli' &&
      modelUsed !== undefined &&
      modelUsed !== input.model
    ) {
      ctx.log.warn(
        { taskId: ctx.taskId, requested: input.model, served: modelUsed },
        'model mismatch — the provider/gateway served a different model than requested',
      );
    }
    // An idle stop is never complete, even if an earlier message carried the termination signal.
    const completed = stopReason !== IDLE_STOP_REASON && hasTerminationSignal(finalText);

    if (input.discardOnTimeout === true && !completed && timedOut()) {
      throw Object.assign(timeoutError(), {
        result: {
          taskId: ctx.taskId, completed: false, exitReason: 'timeout', turns, worktreePath: ctx.worktreePath, worktreePreserved: true, finalText: '', durationMs: Date.now() - startedAt,
          ...(usage !== undefined ? { usage, cacheEfficiency: cacheEfficiency(usage) } : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
          ...(modelUsed !== undefined ? { model: modelUsed } : {}),
          ...(cachedInInput !== undefined ? { cachedInInput } : {}),
          ...(billing !== undefined ? { billing } : {}),
        } satisfies RunResult,
      });
    }

    const diff = input.copyBack !== false ? await syncSandboxToWorktree(ctx) : '';

    // captureSession pulls the Claude session jsonl from ~/.claude/projects for token-saving resume. Only
    // the claude-CLI providers write there; codex/cursor report a session id but no jsonl, so skip them
    // entirely (no failed copy, no noise). For a claude-family provider the copy should succeed — if it
    // does not, that is a real signal, so log at warn (still non-fatal: capture is an optimization).
    if (sessionId !== undefined && claudeFamily) {
      try {
        const hostDir = await ensureStateDir(ctx.localRepoPath, join(stateDir(ctx.localRepoPath), 'sessions', ctx.taskId));
        await captureSession(ctx.sandbox, { home: ctx.home, cwd: WORKDIR, sessionId, hostDir });
      } catch (cause) {
        ctx.log.warn({ taskId: ctx.taskId, sessionId, err: String(cause) }, 'session capture failed');
      }
    }

    const preserved = await ctx.wm.isDirty(ctx.worktreePath);
    const exitReason: ExitReason = completed
      ? 'completed'
      : timeout.signal.aborted
      ? 'timeout'
      : stopReason === IDLE_STOP_REASON
      ? 'idle'
      : stopReason === 'error_max_budget_usd'
      ? 'budget_exceeded'
      : stopReason === 'error_max_turns' || turns >= maxTurns
      ? 'maxTurns'
      : 'incomplete';

    const durationMs = Date.now() - startedAt;

    const result: RunResult = {
      taskId: ctx.taskId,
      completed,
      exitReason,
      turns,
      worktreePath: ctx.worktreePath,
      worktreePreserved: preserved,
      finalText,
      prompt,
      durationMs,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(diff !== '' ? { diff } : {}),
      ...(usage !== undefined ? { usage, cacheEfficiency: cacheEfficiency(usage) } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(transcript !== undefined ? { transcript } : {}),
      ...(traced !== undefined ? { trace: traced.trace, ...traced.timing } : {}),
      ...(modelUsed !== undefined ? { model: modelUsed } : {}),
      ...(cachedInInput !== undefined ? { cachedInInput } : {}),
      ...(billing !== undefined ? { billing } : {}),
      ...(stopReason !== undefined ? { stopReason } : {}),
      ...(lastBlock !== undefined ? { lastBlock } : {}),
    };
    // Stage-complete logs ONLY the flat stageMetric (no finalText/diff/transcript/prompt/secrets). It runs before the
    // secret gate can withhold the stage, so its timing carries numbers only: no tool names or labels.
    ctx.log.info(redactTiming(stageMetric(result, input.stageName, input), undefined, true), 'stage complete');
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/** Destroy the sandbox and remove the worktree unless it has uncommitted changes. */
export async function disposeContext(ctx: RunContext, opts: { keep?: boolean } = {}): Promise<void> {
  // Free the host concurrency slot in both cases: a kept sandbox is parked for inspection/resume,
  // not actively running stages, so it should not count against the live-run budget.
  releaseSandboxSlot(ctx.sandbox);
  if (opts.keep === true) return; // leave the sandbox + worktree alive for inspection or resume
  untrackSandbox(ctx.sandbox);
  await ctx.sandbox.destroy().catch((error: unknown) => ctx.log.warn({ error }, 'failed to destroy sandbox'));
  const dirty = await ctx.wm.isDirty(ctx.worktreePath).catch(() => true);
  if (!dirty) {
    await ctx.wm.remove(ctx.worktreePath).catch((error: unknown) => ctx.log.warn({ error }, 'failed to remove worktree'));
  }
}

/** Single-stage convenience: prepare -> one agent run -> dispose. */
export async function run(opts: RunOptions, deps: RunDeps = {}): Promise<RunResult> {
  const ctx = await prepareContext(
    {
      taskId: opts.taskId,
      localRepoPath: opts.localRepoPath,
      sandbox: opts.sandbox,
      agentName: opts.agent.name,
      // Cut from origin's copy of the base when it is ahead of the local one, so the sandbox, verification
      // and review see the tree the PR will land on (#423). A reused branch keeps its own history.
      baseBranch: opts.baseBranch ?? DEFAULT_BASE_BRANCH,
      start: opts.reuse === true ? 'reuse' : 'base',
      ...(opts.keepLocalIfAhead !== undefined ? { keepLocalIfAhead: opts.keepLocalIfAhead } : {}),
      ...(opts.skills !== undefined ? { skills: opts.skills } : {}),
      ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
    },
    deps,
  );
  try {
    return await runAgent(ctx, {
      promptTemplate: opts.promptTemplate,
      agent: opts.agent,
      ...(opts.variables !== undefined ? { variables: opts.variables } : {}),
      ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
      ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
      ...(opts.maxBudgetUsd !== undefined ? { maxBudgetUsd: opts.maxBudgetUsd } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.resumeSessionId !== undefined ? { resumeSessionId: opts.resumeSessionId } : {}),
      ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
      ...(opts.mcpConfig !== undefined ? { mcpConfig: opts.mcpConfig } : {}),
      ...(opts.allowedTools !== undefined ? { allowedTools: opts.allowedTools } : {}),
      ...(opts.toolPolicy !== undefined ? { toolPolicy: opts.toolPolicy } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
  } finally {
    await disposeContext(ctx);
  }
}
