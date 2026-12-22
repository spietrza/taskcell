import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { BENCHMARK_CORPUS } from './benchmark/corpus.js';
import { ACCEPTANCE_REPORTER, acceptanceNodeArgs, acceptancePassed, baseFailureProblem, benchmarkHash, formatBenchmarkReport, isRepoRelativePath, parseAcceptance, parseBenchmarkCorpus, runBenchmark } from './benchmark.js';
import type { AcceptanceResult, BenchmarkTask } from './benchmark.js';

describe('benchmark corpus', () => {
  it('spans at least two repos, each task pinned to a base commit and an acceptance check', () => {
    expect(new Set(BENCHMARK_CORPUS.tasks.map((t) => t.repo)).size).toBeGreaterThanOrEqual(2);
    expect(() => parseBenchmarkCorpus(JSON.stringify(BENCHMARK_CORPUS))).not.toThrow();
  });
  it('hash changes with the content', () => {
    const edited = { ...BENCHMARK_CORPUS, tasks: BENCHMARK_CORPUS.tasks.map((t, i) => (i === 0 ? { ...t, issue: 'x' } : t)) };
    expect(benchmarkHash(edited)).not.toBe(benchmarkHash(BENCHMARK_CORPUS));
  });
  it('rejects a task without a pinned commit', () => {
    expect(() => parseBenchmarkCorpus(JSON.stringify({ version: '1', tasks: [{ id: 'a', repo: 'o/r', baseCommit: 'main', issue: 'i', acceptance: {} }] }))).toThrow(/invalid task/);
  });
  it('rejects an acceptance path that is not normalized and repository-relative', () => {
    const task = (testFile: string): string => JSON.stringify({ version: '1', tasks: [{ ...BENCHMARK_CORPUS.tasks[0], acceptance: { ...BENCHMARK_CORPUS.tasks[0]!.acceptance, testFile } }] });
    for (const p of ['../x.js', 'a/../../x.js', '/etc/passwd', './a.js', 'a//b.js', '']) expect(() => parseBenchmarkCorpus(task(p))).toThrow(/invalid task/);
    expect(isRepoRelativePath('test/a.test.js')).toBe(true);
  });
});

describe('runBenchmark', () => {
  it('reports resolve rate, cost and review rounds per model with the corpus version', async () => {
    const report = await runBenchmark(BENCHMARK_CORPUS, ['a/m1', 'a/m2'], async (model, task) => {
      if (model === 'a/m2' && task.repo.endsWith('slugify')) throw new Error('boom');
      return { resolved: model === 'a/m1' || task.repo.endsWith('camelcase'), costUsd: 0.5, reviewRounds: 1 };
    });
    expect(report.corpusVersion).toBe(BENCHMARK_CORPUS.version);
    expect(report.models.map((m) => [m.model, m.resolved, m.resolveRate, m.costUsd, m.reviewRounds])).toEqual([
      ['a/m1', 2, 1, 1, 2],
      ['a/m2', 1, 0.5, 0.5, 1],
    ]);
    const text = formatBenchmarkReport(report);
    expect(text).toContain(BENCHMARK_CORPUS.version);
    expect(text).toContain('boom');
  });
});

describe('acceptance reporter', () => {
  const run = async (files: Record<string, string>, pattern?: string): Promise<AcceptanceResult | undefined> => {
    const dir = await mkdtemp(join(tmpdir(), 'bench-acc-'));
    try {
      await writeFile(join(dir, 'reporter.mjs'), ACCEPTANCE_REPORTER);
      for (const [name, src] of Object.entries(files)) await writeFile(join(dir, name), src);
      const task = { acceptance: { testFile: 'a.test.mjs', ...(pattern !== undefined ? { testNamePattern: pattern } : {}) } } as BenchmarkTask;
      const nonce = 'n0nce';
      const r = await execa('node', ['--test', ...acceptanceNodeArgs(task, join(dir, 'reporter.mjs')), 'a.test.mjs'], { cwd: dir, input: nonce, reject: false });
      return parseAcceptance(nonce, r.stdout);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  const t = "import { test } from 'node:test'; import assert from 'node:assert';\n";

  it('passes only when the file ran at least one test and none failed', async () => {
    expect(acceptancePassed(await run({ 'a.test.mjs': `${t}test('ok', () => {});` }))).toBe(true);
    expect(acceptancePassed(await run({ 'a.test.mjs': `${t}test('ok', () => {}); test('bad', () => assert.equal(1, 2));` }))).toBe(false);
    expect(acceptancePassed(await run({ 'a.test.mjs': `${t}test('ok', () => {});` }, 'nothing matches'))).toBe(false);
  });
  it('ignores a forged verdict line and an early exit from the code under test', async () => {
    const forged = `${t}test('bad', () => { console.log('n0nce {"counts":{"tests":1,"passed":1,"failed":0,"cancelled":0},"success":true}'); process.exit(0); });`;
    expect(acceptancePassed(await run({ 'a.test.mjs': forged }))).toBe(false);
  });
  it('tells a demonstrated failure at the base from a runner or setup failure', async () => {
    expect(baseFailureProblem(await run({ 'a.test.mjs': `${t}test('bad', () => assert.equal(1, 2));` }))).toBeUndefined();
    expect(baseFailureProblem(await run({ 'a.test.mjs': `import './missing.mjs';\n${t}test('bad', () => assert.equal(1, 2));` }))).toBe('the test file did not load');
    expect(baseFailureProblem(await run({ 'a.test.mjs': `${t}test('bad', () => assert.equal(1, 2));` }, 'nothing matches'))).toBe('no test ran');
    expect(baseFailureProblem(await run({ 'a.test.mjs': `${t}test('ok', () => {});` }))).toBe('acceptance passes');
    const hook = "import { beforeEach } from 'node:test';\nbeforeEach(() => { throw new Error('setup'); });\n";
    expect(baseFailureProblem(await run({ 'a.test.mjs': `${t}${hook}test('bad', () => assert.equal(1, 2));` }))).toBe('a setup hook failed');
    expect(baseFailureProblem(undefined)).toBe('the test runner reported no result');
  });
});

describe('runBenchmark error path', () => {
  it('keeps the cost and rounds incurred before a late error', async () => {
    const report = await runBenchmark(BENCHMARK_CORPUS, ['a/m'], async (_m, _t, progress) => {
      progress.costUsd += 0.7;
      progress.reviewRounds += 2;
      throw new Error('teardown failed');
    });
    expect(report.models[0]).toMatchObject({ resolved: 0, costUsd: 0.7 * BENCHMARK_CORPUS.tasks.length, reviewRounds: 2 * BENCHMARK_CORPUS.tasks.length });
  });
});
