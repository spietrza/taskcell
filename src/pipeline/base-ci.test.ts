import { describe, expect, it, vi } from 'vitest';
import { githubForgeCi, gitlabForgeCi } from './base-ci.js';

const gh = (out: string | Error) => vi.fn(async (_args: string[]) => { if (out instanceof Error) throw out; return out; });
const run = (name: string, status: string, conclusion: string | null = null, suite = 1): string =>
  JSON.stringify({ id: 1, name, status, conclusion, check_suite: { id: suite }, app: { slug: 'github-actions' } });
const wf = (name: string, path: string, suite: number): string => JSON.stringify({ name, path, check_suite_id: suite });
const nd = (...l: string[]): string => l.join('\n') + '\n';
/** Routes the check-runs and actions/runs calls of githubForgeCi. */
const ghBoth = (checks: string, workflows: string | Error = '') =>
  vi.fn(async (args: string[]) => {
    if (!args[1]!.includes('/actions/runs')) return checks;
    if (workflows instanceof Error) throw workflows;
    return workflows;
  });
const none = { requiredChecks: '' };
/** A runner that never settles on its own and records whether its call was cancelled (as execa kills the child). */
const hanging = (answerFirst?: string) => {
  const cancelled: boolean[] = [];
  const hang = vi.fn((args: string[], ...rest: unknown[]) => new Promise<string>((resolve, reject) => {
    if (answerFirst !== undefined && cancelled.length === 0 && !args[1]!.includes('/actions/runs')) { cancelled.push(false); resolve(answerFirst); return; }
    const sig = ((rest[rest.length - 1] ?? {}) as { cancelSignal?: AbortSignal }).cancelSignal;
    sig?.addEventListener('abort', () => { cancelled.push(true); reject(new Error('killed')); });
  }));
  return { hang, cancelled };
};

describe('githubForgeCi', () => {
  it('green: all real runs completed success/skipped/neutral', async () => {
    const out = nd(run('test', 'completed', 'success'), run('lint', 'completed', 'skipped'), run('x', 'completed', 'neutral'));
    expect(await githubForgeCi('o/r', gh(out), none).greenOn('abc123')).toBe('GitHub checks on abc123');
  });
  it('failed or in-progress real run is not green', async () => {
    expect(await githubForgeCi('o/r', gh(nd(run('test', 'completed', 'success'), run('lint', 'completed', 'failure'))), none).greenOn('abc')).toBeUndefined();
    expect(await githubForgeCi('o/r', gh(nd(run('test', 'completed', 'success'), run('lint', 'in_progress'))), none).greenOn('abc')).toBeUndefined();
  });
  it('only Taskcell workflows green (real job names) does not skip the baseline', async () => {
    const checks = nd(run('approve', 'completed', 'success', 10), run('implement / implement', 'completed', 'success', 11));
    const flows = nd(wf('Taskcell Approver (shadow)', '.github/workflows/taskcell-approver.yml', 10), wf('Taskcell Implement', '.github/workflows/taskcell-implement.yml', 11));
    expect(await githubForgeCi('o/r', ghBoth(checks, flows), none).greenOn('abc')).toBeUndefined();
  });
  it('Taskcell workflows are ignored next to a green real check', async () => {
    const checks = nd(run('implement / implement', 'in_progress', null, 11), run('test', 'completed', 'success', 20));
    const flows = nd(wf('Taskcell Implement', '.github/workflows/taskcell-implement.yml', 11), wf('CI', '.github/workflows/ci.yml', 20));
    expect(await githubForgeCi('o/r', ghBoth(checks, flows), none).greenOn('abc')).toBe('GitHub checks on abc');
  });
  it('a real workflow run still in progress is not green', async () => {
    const checks = nd(run('approve', 'completed', 'success', 10), run('test', 'in_progress', null, 20));
    const flows = nd(wf('Taskcell Approver', '.github/workflows/taskcell-approver.yml', 10), wf('CI', '.github/workflows/ci.yml', 20));
    expect(await githubForgeCi('o/r', ghBoth(checks, flows), none).greenOn('abc')).toBeUndefined();
  });
  it('a failing workflow-runs call runs the baseline', async () => {
    expect(await githubForgeCi('o/r', ghBoth(nd(run('test', 'completed', 'success')), new Error('403')), none).greenOn('abc')).toBeUndefined();
  });
  it('a check run without check_suite counts as real CI', async () => {
    const noSuite = JSON.stringify({ id: 1, name: 'ext', status: 'completed', conclusion: 'failure' });
    const flows = nd(wf('Taskcell Implement', '.github/workflows/taskcell-implement.yml', 11));
    expect(await githubForgeCi('o/r', ghBoth(nd(noSuite, run('x', 'completed', 'success', 11)), flows), none).greenOn('abc')).toBeUndefined();
  });
  it('a required check name repeated with mixed conclusions is not green', async () => {
    const out = nd(run('test', 'completed', 'failure', 1), run('test', 'completed', 'success', 2));
    expect(await githubForgeCi('o/r', gh(out), { requiredChecks: 'test' }).greenOn('abc')).toBeUndefined();
  });
  it('a timed-out workflow-runs call kills the call and runs the baseline', async () => {
    const { hang, cancelled } = hanging(nd(run('test', 'completed', 'success')));
    expect(await githubForgeCi('o/r', hang, { ...none, timeoutMs: 20 }).greenOn('abc')).toBeUndefined();
    expect(cancelled).toContain(true);
  });
  it('none is not green', async () => {
    expect(await githubForgeCi('o/r', gh(''), none).greenOn('abc')).toBeUndefined();
  });
  it('TASKCELL_BASE_CI_CHECKS: only listed checks count', async () => {
    const out = nd(run('test', 'completed', 'success'), run('flaky', 'completed', 'failure'));
    expect(await githubForgeCi('o/r', gh(out), { requiredChecks: 'test' }).greenOn('abc')).toBe('GitHub checks on abc');
    expect(await githubForgeCi('o/r', gh(out), { requiredChecks: 'test, missing' }).greenOn('abc')).toBeUndefined();
    expect(await githubForgeCi('o/r', gh(nd(run('test', 'in_progress'))), { requiredChecks: 'test' }).greenOn('abc')).toBeUndefined();
  });
  it('API error and timeout are not green', async () => {
    expect(await githubForgeCi('o/r', gh(new Error('boom')), none).greenOn('abc')).toBeUndefined();
    const { hang } = hanging();
    expect(await githubForgeCi('o/r', hang, { ...none, timeoutMs: 10 }).greenOn('abc')).toBeUndefined();
  });
});

describe('gitlabForgeCi', () => {
  const opts = { currentPipelineId: '' };
  const pl = (id: number, status: string, source = 'push'): { id: number; status: string; source: string } => ({ id, status, source });
  /** Routes pipeline list pages, per-pipeline variables and per-pipeline jobs. */
  const glabFor = (pages: unknown[][], vars: Record<number, string[]> = {}, jobs: Record<number, string[]> = {}) =>
    vi.fn(async (args: string[]) => {
      const m = /pipelines\/(\d+)\/variables/.exec(args[1]!);
      if (m) return JSON.stringify((vars[Number(m[1])] ?? []).map((key) => ({ key })));
      const page = Number(/[&?]page=(\d+)/.exec(args[1]!)?.[1] ?? 1);
      const j = /pipelines\/(\d+)\/jobs/.exec(args[1]!);
      if (j) return JSON.stringify((jobs[Number(j[1])] ?? []).slice((page - 1) * 100, page * 100).map((name) => ({ name })));
      return JSON.stringify(pages[page - 1] ?? []);
    });
  it('green: newest real pipeline success', async () => {
    const glab = glabFor([[pl(42, 'success')]]);
    expect(await gitlabForgeCi('g/p', glab, opts).greenOn('abc123')).toBe('GitLab pipeline 42 on abc123');
    expect(glab.mock.calls[0]![0][1]).toContain('projects/g%2Fp/pipelines?sha=abc123');
  });
  it('ignores the current and Taskcell-marked pipelines', async () => {
    const glab = glabFor([[pl(50, 'running'), pl(49, 'success', 'schedule'), pl(48, 'success', 'web'), pl(47, 'success')]],
      { 49: ['TASKCELL_SWEEP'], 48: ['TASKCELL_DOCTOR'] });
    expect(await gitlabForgeCi('g/p', glab, { currentPipelineId: '50' }).greenOn('abc')).toBe('GitLab pipeline 47 on abc');
  });
  it('a scheduled sweep (schedule variables not returned by the API) is recognised by its taskcell jobs', async () => {
    const glab = glabFor([[pl(49, 'failed', 'schedule'), pl(47, 'success')]], {}, { 49: ['taskcell-implement', 'taskcell-review'] });
    expect(await gitlabForgeCi('g/p', glab, opts).greenOn('abc')).toBe('GitLab pipeline 47 on abc');
  });
  it('a scheduled sweep whose taskcell job is beyond the first page of jobs is still recognised', async () => {
    const many = [...Array.from({ length: 250 }, (_, i) => `build-${i}`), 'taskcell-implement'];
    const glab = glabFor([[pl(49, 'success', 'schedule'), pl(47, 'failed')]], {}, { 49: many });
    expect(await gitlabForgeCi('g/p', glab, opts).greenOn('abc')).toBeUndefined();
    expect(glab.mock.calls.some((c) => c[0][1]!.includes('pipelines/49/jobs?per_page=100&page=3'))).toBe(true);
  });
  it('a failed newer project nightly is not reported green from an older push success', async () => {
    const glab = glabFor([[pl(49, 'failed', 'schedule'), pl(47, 'success')]]);
    expect(await gitlabForgeCi('g/p', glab, opts).greenOn('abc')).toBeUndefined();
  });
  it('a project schedule pipeline that succeeded counts as real', async () => {
    const glab = glabFor([[pl(49, 'success', 'schedule')]]);
    expect(await gitlabForgeCi('g/p', glab, opts).greenOn('abc')).toBe('GitLab pipeline 49 on abc');
  });
  it('pages past the first 100 sweeps to find the real pipeline', async () => {
    const sweeps = Array.from({ length: 100 }, (_, i) => pl(1000 - i, 'success', 'schedule'));
    const vars = Object.fromEntries(sweeps.map((p) => [p.id, ['TASKCELL_SWEEP']]));
    const glab = glabFor([sweeps, [pl(5, 'success')]], vars);
    expect(await gitlabForgeCi('g/p', glab, opts).greenOn('abc')).toBe('GitLab pipeline 5 on abc');
  });
  it('only Taskcell pipelines is not green', async () => {
    const glab = glabFor([[pl(49, 'success', 'schedule')]], { 49: ['TASKCELL_SWEEP'] });
    expect(await gitlabForgeCi('g/p', glab, opts).greenOn('abc')).toBeUndefined();
  });
  it('failed pipeline is not green', async () => {
    expect(await gitlabForgeCi('g/p', glabFor([[pl(1, 'failed')]]), opts).greenOn('abc')).toBeUndefined();
  });
  it('none, API error and timeout are not green; timeout kills the call', async () => {
    expect(await gitlabForgeCi('g/p', glabFor([[]]), opts).greenOn('abc')).toBeUndefined();
    expect(await gitlabForgeCi('g/p', gh(new Error('boom')), opts).greenOn('abc')).toBeUndefined();
    const { hang, cancelled } = hanging();
    expect(await gitlabForgeCi('g/p', hang, { ...opts, timeoutMs: 10 }).greenOn('abc')).toBeUndefined();
    expect(cancelled).toEqual([true]);
  });
});
