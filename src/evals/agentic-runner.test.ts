import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { makeAgenticRunner } from './agentic-runner.js';
import { createFixtureRepo, runAgenticCase, runCheck } from './agentic.js';
import { agenticCases } from './corpus/agentic.js';
import { programmaticJudge } from './judges.js';
import type { AgenticRunnerDeps } from './agentic-runner.js';

/** Deps whose "agent" runs `edit` on the worktree (the fixture dir itself) and records where everything ran. */
function fakeDeps(edit: (dir: string) => Promise<void>, seen: { repoPath?: string; localRepoPath?: string }): AgenticRunnerDeps {
  return {
    openEnvironment: (async () => ({ sandbox: {}, close: async () => undefined })) as unknown as AgenticRunnerDeps['openEnvironment'],
    openSession: (async (opts: { repoPath: string }) => {
      seen.repoPath = opts.repoPath;
      return {
        agents: { agent: {} },
        prepare: async (p: { localRepoPath: string }) => {
          seen.localRepoPath = p.localRepoPath;
          return { sandbox: { exec: async () => ({ stdout: '', exitCode: 0, stderr: '' }) }, worktreePath: p.localRepoPath, droppedCiPaths: new Set(['.github/workflows/ci.yml']) };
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
    const seen: { repoPath?: string; localRepoPath?: string } = {};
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
    const { readFile, writeFile } = await import('node:fs/promises');
    const fixed = makeAgenticRunner(fakeDeps(async (dir) => {
      const f = `${dir}/lib/math.js`;
      await writeFile(f, (await readFile(f, 'utf8')).replace('return sum(values) / values.length;', 'return values.length === 0 ? 0 : sum(values) / values.length;'));
    }, {}));
    const done = await runAgenticCase(control, fixed, judge);
    expect(done.checks.find((c) => c.check === 'tests-pass')?.passed).toBe(true);
  });
});
