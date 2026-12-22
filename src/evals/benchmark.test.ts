import { describe, expect, it } from 'vitest';
import { BENCHMARK_CORPUS } from './benchmark/corpus.js';
import { acceptancePassed, benchmarkHash, formatBenchmarkReport, parseBenchmarkCorpus, runBenchmark } from './benchmark.js';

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

describe('acceptancePassed', () => {
  const tap = (pass: number, fail: number): string => `# tests ${pass + fail}\n# pass ${pass}\n# fail ${fail}\n`;
  it('needs a clean exit and at least one executed passing test', () => {
    expect(acceptancePassed(0, tap(1, 0))).toBe(true);
    expect(acceptancePassed(0, tap(0, 0))).toBe(false); // a name filter that matched nothing
    expect(acceptancePassed(0, '')).toBe(false);
    expect(acceptancePassed(1, tap(1, 1))).toBe(false);
    expect(acceptancePassed(0, tap(2, 1))).toBe(false);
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
