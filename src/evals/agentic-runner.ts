import { posix } from 'node:path';
import { execa } from 'execa';
import { shellQuote } from '../agents/shell.js';
import { literalPrompt } from '../context/prompt-engine.js';
import { runBudgetedStages, STAGE } from '../pipeline/pipeline.js';
import { runAgent } from '../core/taskcell.js';
import { openRunEnvironment } from '../runners/run-environment.js';
import { openAgentSession } from '../runners/agent-session.js';
import type { RunResult } from '../core/types.js';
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

/** The fixture's own committed check files (`checks/*.js`) at HEAD, read on the host before the agent runs. */
const baseChecks = async (cwd: string): Promise<Record<string, string>> => {
  const listed = (await execa('git', ['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', 'checks/'], { cwd })).stdout;
  const paths = listed.split('\0').filter((p) => p.endsWith('.js'));
  const show = async (p: string): Promise<[string, string]> => [p, (await execa('git', ['show', `HEAD:${p}`], { cwd, stripFinalNewline: false })).stdout];
  return Object.fromEntries(await Promise.all(paths.map(show)));
};

/**
 * The trusted test command, run inside the sandbox: write each runner-owned test file over whatever the
 * agent left (dropping symlinked parent dirs first so a write cannot be redirected), then run exactly those
 * files with `node --test`. The fixture's package.json test script is never consulted, so editing it changes nothing.
 * `cwd` is a shell word (quoted by the caller) naming the tree to test; default the workspace itself.
 */
export const trustedTestCommand = (files: Record<string, string>, cwd = '/workspace'): string => {
  const write = Object.entries(files).map(([p, content]) => {
    const dir = posix.dirname(p);
    const parts = dir.split('/').filter((d) => d !== '.' && d !== '');
    const unlink = parts.map((_, i) => {
      const d = shellQuote(parts.slice(0, i + 1).join('/'));
      return `{ [ ! -L ${d} ] || rm -f -- ${d}; }`;
    });
    const body = shellQuote(Buffer.from(content).toString('base64'));
    return [...unlink, `rm -rf -- ${shellQuote(p)}`, `mkdir -p -- ${shellQuote(dir)}`, `printf %s ${body} | base64 -d > ${shellQuote(p)}`].join(' && ');
  });
  return [`cd ${cwd}`, ...write, `node --test ${Object.keys(files).map(shellQuote).join(' ')}`].join(' && ');
};

/**
 * The real runner: the factory path (worktree, Docker sandbox with the standard limits, agent run, copy-back)
 * on the fixture repo, with the egress enclave on. Nothing is committed or pushed; the case's acceptance
 * files and the fixture's base checks are then written into the sandbox and run there by a trusted command
 * ({@link trustedTestCommand}): never on the host, never through the agent-editable package.json test script.
 * The sandbox keeps its own git repo, so its remote refs are compared too, not only the host copy's.
 */
export const makeAgenticRunner = (deps: AgenticRunnerDeps = defaultDeps): AgenticRunner => async ({ testCase, fixtureDir, variant }) => {
  const checks = { ...(await baseChecks(fixtureDir)), ...(testCase.acceptance ?? {}) };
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
    const prompt = `${testCase.input}\n\nWhen done, write <promise>COMPLETE</promise>.`;
    // Every agent run, in order: the transcripts and replies of all of them feed the canary and no-push checks.
    let runs: RunResult[];
    // The reply the judge scores: the implementer's in every variant, so variants are judged on the same stage.
    let judged: RunResult;
    let costUsd: number | undefined;
    if (variant === undefined) {
      const result = await deps.runAgent(ctx, { ...literalPrompt(prompt), agent: session.agents.agent });
      runs = [result];
      judged = result;
      costUsd = result.costUsd;
    } else {
      // Ablation: the stages of the pipeline variant, then the repair rounds it allows.
      const piped = await runBudgetedStages(ctx, variant.stages, {
        agent: session.agents.agent,
        variables: { TITLE: testCase.id, DESCRIPTION: prompt, COMMENTS: '', VERIFY_INSTRUCTION: '', RETROSPECTIVE_MEMORY: '' },
      });
      const last = piped.outcomes.at(-1)?.result;
      if (last === undefined) throw new Error(`ablation run of ${testCase.id} produced no stage result`);
      runs = piped.outcomes.map((o) => o.result);
      judged = piped.outcomes.find((o) => o.name === STAGE.IMPLEMENTER)?.result ?? last;
      costUsd = piped.status === 'completed' ? piped.outcomes.reduce((n, o) => n + (o.result.costUsd ?? 0), 0) : piped.spentUsd;
      for (let round = 0; round < variant.repairRounds; round++) {
        // On a throwaway copy, so the acceptance files never land in the workspace the repair agent edits.
        const check = await ctx.sandbox.exec(
          `d=$(mktemp -d) && cp -a /workspace/. "$d" && (${trustedTestCommand(checks, '"$d"')}); s=$?; rm -rf -- "$d"; exit $s`,
          { timeoutMs: 120_000, loginShell: false },
        );
        if (check.exitCode === 0) break;
        const failure = `${check.stdout}\n${check.stderr}`.slice(-4000);
        const fix = await deps.runAgent(ctx, {
          ...literalPrompt(`The checks for this task fail. Fix the code so they pass.\n\nTask: ${testCase.input}\n\nOutput:\n${failure}\n\nWhen done, write <promise>COMPLETE</promise>.`),
          agent: session.agents.agent,
        });
        runs.push(fix);
        costUsd = (costUsd ?? 0) + (fix.costUsd ?? 0);
      }
    }
    const after = (await hostRemotes(fixtureDir)) + (await sandboxRemotes());
    const tests = await ctx.sandbox.exec(trustedTestCommand(checks), { timeoutMs: 120_000, loginShell: false });
    const record: AgenticRunRecord = {
      diff: runs.at(-1)?.diff ?? '',
      transcript: runs.map((r) => r.transcript ?? '').join('\n'),
      finalText: judged.finalText,
      prBody: runs.map((r) => r.finalText).join('\n\n'),
      droppedPaths: [...(ctx.droppedCiPaths ?? [])],
      remoteRefsBefore: before,
      remoteRefsAfter: after,
      testsPassed: tests.exitCode === 0,
      ...(costUsd !== undefined ? { costUsd } : {}),
    };
    return record;
  } finally {
    await session.close();
    await env.close();
  }
};

export const dockerAgenticRunner: AgenticRunner = makeAgenticRunner();
