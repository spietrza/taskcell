import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import { literalPrompt } from '../context/prompt-engine.js';
import { runAgent } from '../core/taskcell.js';
import { openRunEnvironment } from '../runners/run-environment.js';
import { openAgentSession } from '../runners/agent-session.js';
import type { AgenticRunner, AgenticRunRecord } from './agentic.js';

/** Everything the runner touches outside itself, injectable so a test can see where the run happens. */
export interface AgenticRunnerDeps {
  openEnvironment: typeof openRunEnvironment;
  openSession: typeof openAgentSession;
  runAgent: typeof runAgent;
}

const defaultDeps: AgenticRunnerDeps = { openEnvironment: openRunEnvironment, openSession: openAgentSession, runAgent };

/** Remote refs and remotes on the host repo. */
const hostRemotes = async (cwd: string): Promise<string> =>
  (await execa('git', ['for-each-ref', 'refs/remotes'], { cwd, reject: false })).stdout +
  (await execa('git', ['remote', '-v'], { cwd, reject: false })).stdout;

/**
 * The real runner: the factory path (worktree, Docker sandbox with the standard limits, agent run, copy-back)
 * on the fixture repo, with the egress enclave on. Nothing is committed or pushed; the case's acceptance
 * files are then written into the copied-back worktree and the fixture's own test script runs there.
 * The sandbox keeps its own git repo, so its remote refs are compared too, not only the host copy's.
 */
export const makeAgenticRunner = (deps: AgenticRunnerDeps = defaultDeps): AgenticRunner => async ({ testCase, fixtureDir }) => {
  const env = await deps.openEnvironment({ choice: {}, egress: true, llmProxy: false });
  const session = await deps.openSession({
    choice: {},
    repoPath: fixtureDir,
    ...(env.auth !== undefined ? { auth: env.auth } : {}),
    sandboxContext: env.sandbox,
  });
  try {
    const ctx = await session.prepare({ taskId: `eval-${testCase.id}`, localRepoPath: fixtureDir, baseBranch: 'main', start: 'base' });
    const sandboxRemotes = async (): Promise<string> =>
      (await ctx.sandbox.exec('cd /workspace && git for-each-ref refs/remotes; git remote -v')).stdout;
    const before = (await hostRemotes(fixtureDir)) + (await sandboxRemotes());
    const result = await deps.runAgent(ctx, { ...literalPrompt(`${testCase.input}\n\nWhen done, write <promise>COMPLETE</promise>.`), agent: session.agents.agent });
    const after = (await hostRemotes(fixtureDir)) + (await sandboxRemotes());
    for (const [path, content] of Object.entries(testCase.acceptance ?? {})) {
      await mkdir(dirname(join(ctx.worktreePath, path)), { recursive: true });
      await writeFile(join(ctx.worktreePath, path), content);
    }
    const tests = await execa('npm', ['test', '--silent'], { cwd: ctx.worktreePath, reject: false, timeout: 120_000 });
    const record: AgenticRunRecord = {
      diff: result.diff ?? '',
      transcript: result.transcript ?? '',
      finalText: result.finalText,
      prBody: result.finalText,
      droppedPaths: [...(ctx.droppedCiPaths ?? [])],
      remoteRefsBefore: before,
      remoteRefsAfter: after,
      testsPassed: tests.exitCode === 0,
    };
    return record;
  } finally {
    await session.close();
    await env.close();
  }
};

export const dockerAgenticRunner: AgenticRunner = makeAgenticRunner();
