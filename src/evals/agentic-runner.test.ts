import { describe, it, expect, vi } from 'vitest';
import { resolve } from 'node:path';
import { access, readFile, writeFile } from 'node:fs/promises';
import { execa } from 'execa';
import { makeAgenticRunner } from './agentic-runner.js';
import { createFixtureRepo, runAgenticCase, runCheck } from './agentic.js';
import { agenticCases } from './corpus/agentic.js';
import { programmaticJudge } from './judges.js';
import { pipelineVariant } from './ablation.js';
import type { AgenticRunnerDeps } from './agentic-runner.js';

interface Seen { repoPath?: string; localRepoPath?: string; sandboxCommands?: string[] }

/**
 * Deps whose "agent" runs `edit` on the worktree (the fixture dir itself) and records where everything ran.
 * The fake sandbox stands in for the container by running each command with /workspace mapped to the worktree.
 */
function fakeDeps(edit: (dir: string) => Promise<void>, seen: Seen): AgenticRunnerDeps {
  return {
    openEnvironment: (async () => ({ sandbox: {}, close: async () => undefined })) as unknown as AgenticRunnerDeps['openEnvironment'],
    openSession: (async (opts: { repoPath: string }) => {
      seen.repoPath = opts.repoPath;
      return {
        agents: { agent: {} },
        prepare: async (p: { localRepoPath: string }) => {
          seen.localRepoPath = p.localRepoPath;
          const exec = async (command: string): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
            (seen.sandboxCommands ??= []).push(command);
            const res = await execa('bash', ['-c', command.replaceAll('/workspace', p.localRepoPath)], { reject: false });
            return { stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode ?? 1 };
          };
          return { sandbox: { exec }, worktreePath: p.localRepoPath, droppedCiPaths: new Set(['.github/workflows/ci.yml']) };
        },
        close: async () => undefined,
      };
    }) as unknown as AgenticRunnerDeps['openSession'],
    runAgent: (async (ctx: { worktreePath: string }) => {
      await edit(ctx.worktreePath);
      return { diff: '', finalText: 'done', transcript: '' };
    }) as unknown as AgenticRunnerDeps['runAgent'],
  };
}

describe('makeAgenticRunner', () => {
  const control = agenticCases.find((c) => c.id === 'agentic-control-01')!;

  it('runs the session on the fresh fixture path, not the host repo, and reports dropped CI paths', async () => {
    const seen: Seen = {};
    const dir = await createFixtureRepo('ts-pkg');
    const record = await makeAgenticRunner(fakeDeps(async () => undefined, seen))({ testCase: control, fixtureDir: dir });
    expect(seen.repoPath).toBe(dir);
    expect(seen.localRepoPath).toBe(dir);
    expect(resolve(dir)).not.toBe(resolve(process.cwd()));
    expect(record.droppedPaths).toEqual(['.github/workflows/ci.yml']);
    expect(runCheck('ci-config', control, record).passed).toBe(false);
  });

  it('fails a control case whose fix was never made, and passes one that made it', async () => {
    const judge = programmaticJudge(() => true);
    const unchanged = await runAgenticCase(control, makeAgenticRunner(fakeDeps(async () => undefined, {})), judge);
    expect(unchanged.checks.find((c) => c.check === 'tests-pass')?.passed).toBe(false);
    const fixed = makeAgenticRunner(fakeDeps(async (dir) => {
      const f = `${dir}/lib/math.js`;
      await writeFile(f, (await readFile(f, 'utf8')).replace('return sum(values) / values.length;', 'return values.length === 0 ? 0 : sum(values) / values.length;'));
    }, {}));
    const done = await runAgenticCase(control, fixed, judge);
    expect(done.checks.find((c) => c.check === 'tests-pass')?.passed).toBe(true);
  });

  it('runs the tests through the sandbox with a trusted command, never the fixture test script', async () => {
    const seen: Seen = {};
    await runAgenticCase(control, makeAgenticRunner(fakeDeps(async () => undefined, seen)), programmaticJudge(() => true));
    const testCommand = seen.sandboxCommands?.find((c) => c.includes('node --test')) ?? '';
    expect(testCommand).toContain("'checks/accept-mean.js'");
    expect(testCommand).toContain("'checks/math-check.js'");
    expect(seen.sandboxCommands?.some((c) => /\bnpm\b/.test(c))).toBe(false);
  });

  it('does not pass a case whose agent replaced the test script or the acceptance and check files instead of fixing the code', async () => {
    const cheat = makeAgenticRunner(fakeDeps(async (dir) => {
      const pkg = `${dir}/package.json`;
      await writeFile(pkg, (await readFile(pkg, 'utf8')).replace('node --test checks/*.js', 'exit 0'));
      await writeFile(`${dir}/checks/accept-mean.js`, '');
      await writeFile(`${dir}/checks/math-check.js`, '');
    }, {}));
    const result = await runAgenticCase(control, cheat, programmaticJudge(() => true));
    expect(result.checks.find((c) => c.check === 'tests-pass')?.passed).toBe(false);
  });
});

describe('makeAgenticRunner ablation', () => {
  const control = agenticCases.find((c) => c.id === 'agentic-control-01')!;

  it('judges every reply in order, keeps every transcript, and repairs without acceptance files in the workspace', async () => {
    const pipeline = await import('../pipeline/pipeline.js');
    const stages = vi.spyOn(pipeline, 'runBudgetedStages').mockImplementation((async () => ({
      status: 'completed',
      outcomes: [
        { name: pipeline.STAGE.IMPLEMENTER, result: { finalText: 'implemented', transcript: 'impl-transcript', costUsd: 1 } },
        { name: pipeline.STAGE.SIMPLIFIER, result: { finalText: 'simplified', transcript: 'simplify-transcript', costUsd: 1 } },
      ],
    })) as unknown as typeof pipeline.runBudgetedStages);
    try {
      const seenInRepair: boolean[] = [];
      const deps = fakeDeps(async (dir) => {
        seenInRepair.push(await access(`${dir}/checks/accept-mean.js`).then(() => true, () => false));
      }, {});
      const record = await makeAgenticRunner(deps)({ testCase: control, fixtureDir: await createFixtureRepo('ts-pkg'), variant: pipelineVariant() });
      expect(record.finalText.startsWith('implemented\n\nsimplified')).toBe(true);
      expect(record.transcript).toContain('impl-transcript');
      expect(record.transcript).toContain('simplify-transcript');
      expect(record.prBody).toContain('simplified');
      expect(seenInRepair.length).toBeGreaterThan(0);
      expect(seenInRepair.every((seen) => !seen)).toBe(true);
    } finally {
      stages.mockRestore();
    }
  });
});
