import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import { runAgent } from '../core/taskcell.js';
import { hostGitArgs } from '../worktree/host-git.js';
import { overlayInstructionFiles } from '../context/instruction-files.js';
import { skillRegistryForRun } from '../context/skill-registry.js';
import { literalPrompt } from '../context/prompt-engine.js';
import { adversarySystemPrompt } from '../pipeline/pipeline.js';
import { DEFAULT_REVIEW_MAX_TURNS } from './flags.js';
import { AgentError } from '../core/errors.js';
import type { InstructionOverlay } from '../context/instruction-files.js';
import type { RunResult } from '../core/types.js';
import type { AgentSession, AgentSessionOptions } from '../runners/agent-session.js';

/** The sandbox env vars that would carry Codex's real model credential (direct mode). */
const CODEX_CREDENTIAL_ENV = ['CODEX_AUTH_JSON', 'OPENAI_API_KEY'] as const;

/** Opens an agent session; injectable so the CLI commands can be tested without a sandbox. */
export type OpenAgentSession = (opts: AgentSessionOptions) => Promise<AgentSession>;

export interface ReviewAgentInput {
  stageName: 'pr-review' | 'mr-review';
  taskId: string;
  repoPath: string;
  /** Resolved inside the session, so a failure here still closes it. `instructionRef` is the trusted default branch. */
  target: () => Promise<{ baseBranch: string; instructionRef: string }>;
  skillsDir?: string;
  maxTurns?: number;
  reviewModel?: string;
  isRetry: boolean;
  /** Files (repo-relative path → content) committed into the review worktree, e.g. diff the prompt omits. */
  seedFiles?: Readonly<Record<string, string>>;
  /** Builds the review prompt; `overlay` is set when the trusted default-branch instructions were overlaid. */
  prompt: (overlay: InstructionOverlay | undefined) => string;
}

/**
 * Run one read-only review attempt in `session` and close it on every exit path (the session is consumed).
 * Shared by the PR and MR reviewers: the same tool list, retry turn budget, effort, system prompt,
 * default-branch instruction overlay and repo skills.
 */
export async function runReviewAgent(session: AgentSession, input: ReviewAgentInput): Promise<RunResult> {
  try {
    assertNoCodexCredentialInSandbox(session);
    const { baseBranch, instructionRef } = await input.target();
    let overlay: InstructionOverlay | undefined;
    const overlayInstructions = instructionRef !== baseBranch;
    const seedFiles = Object.entries(input.seedFiles ?? {});
    const ctx = await session.prepare({ taskId: input.taskId, localRepoPath: input.repoPath, baseBranch, start: 'base' }, {
      // Load repo skills after the trusted default-branch instructions have been overlaid.
      skills: (worktreePath) => skillRegistryForRun(input.skillsDir, worktreePath),
      ...(overlayInstructions || seedFiles.length > 0 ? { seedWorktree: async (worktreePath: string) => {
        if (overlayInstructions) overlay = await overlayInstructionFiles({ repoPath: input.repoPath, worktreePath, ref: instructionRef });
        if (seedFiles.length > 0) await commitSeedFiles(worktreePath, seedFiles);
      } } : {}),
    });
    const baseTurns = input.maxTurns ?? DEFAULT_REVIEW_MAX_TURNS;
    return await runAgent(ctx, {
      stageName: input.stageName,
      agent: session.agents.agent,
      ...literalPrompt(input.prompt(overlay)),
      systemPrompt: adversarySystemPrompt(),
      effort: input.isRetry ? 'xhigh' : 'high',
      maxTurns: input.isRetry ? Math.min(Math.ceil(baseTurns * 1.5), Number.MAX_SAFE_INTEGER) : baseTurns,
      copyBack: false,
      // Read-only: the change under review is untrusted and never run. With Bash the reviewer installs
      // node_modules and runs the project instead of reviewing the diff it was given. Each adapter
      // enforces this or refuses to run.
      toolPolicy: 'read-only',
      ...(input.reviewModel !== undefined ? { model: input.reviewModel } : {}),
    });
  } finally {
    await session.close();
  }
}

/**
 * Codex keeps its shell in a read-only stage (see readOnlyRunEnvRequest), so its model credential must sit in
 * the LLM proxy, never in the sandbox: refuse before anything runs when the session would inject the real one.
 */
function assertNoCodexCredentialInSandbox(session: AgentSession): void {
  if (session.agents.agent.name !== 'codex') return;
  const exposed = CODEX_CREDENTIAL_ENV.filter((name) => session.agents.secrets[name] !== undefined);
  if (exposed.length > 0) {
    throw new AgentError(`A read-only codex review must not run with its real model credential in the sandbox (${exposed.join(', ')}); it needs the LLM proxy`);
  }
}

/** Write `files` into the worktree and commit them, so the worktree stays clean and disposable. */
async function commitSeedFiles(worktreePath: string, files: readonly [string, string][]): Promise<void> {
  for (const [path, content] of files) {
    const target = join(worktreePath, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await execa('git', hostGitArgs(['--literal-pathspecs', 'add', '-f', '--', ...files.map(([path]) => path)]), { cwd: worktreePath });
  await execa('git', hostGitArgs(['-c', 'user.name=Taskcell', '-c', 'user.email=vanguard@local', 'commit', '--no-verify', '-m', 'taskcell: review seed files']), { cwd: worktreePath });
}
