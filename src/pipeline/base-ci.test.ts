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
    const hang = vi.fn(() => new Promise<string>(() => undefined));
    expect(await githubForgeCi('o/r', hang, { ...none, timeoutMs: 10 }).greenOn('abc')).toBeUndefined();
  });
});

describe('gitlabForgeCi', () => {
  const opts = { currentPipelineId: '' };
  it('green: newest real pipeline success', async () => {
    const glab = gh(JSON.stringify([{ id: 42, status: 'success', source: 'push' }]));
    expect(await gitlabForgeCi('g/p', glab, opts).greenOn('abc123')).toBe('GitLab pipeline 42 on abc123');
    expect(glab.mock.calls[0]![0][1]).toContain('projects/g%2Fp/pipelines?sha=abc123');
  });
  it('ignores the current and Taskcell-created pipelines', async () => {
    const out = JSON.stringify([
      { id: 50, status: 'running', source: 'push' },
      { id: 49, status: 'success', source: 'schedule' },
      { id: 48, status: 'success', source: 'web' },
      { id: 47, status: 'success', source: 'push' },
    ]);
    expect(await gitlabForgeCi('g/p', gh(out), { currentPipelineId: '50' }).greenOn('abc')).toBe('GitLab pipeline 47 on abc');
  });
  it('only Taskcell pipelines is not green', async () => {
    const out = JSON.stringify([{ id: 49, status: 'success', source: 'schedule' }]);
    expect(await gitlabForgeCi('g/p', gh(out), opts).greenOn('abc')).toBeUndefined();
  });
  it('failed pipeline is not green', async () => {
    expect(await gitlabForgeCi('g/p', gh(JSON.stringify([{ id: 1, status: 'failed', source: 'push' }])), opts).greenOn('abc')).toBeUndefined();
  });
  it('none, API error and timeout are not green', async () => {
    expect(await gitlabForgeCi('g/p', gh('[]'), opts).greenOn('abc')).toBeUndefined();
    expect(await gitlabForgeCi('g/p', gh(new Error('boom')), opts).greenOn('abc')).toBeUndefined();
    const hang = vi.fn(() => new Promise<string>(() => undefined));
    expect(await gitlabForgeCi('g/p', hang, { ...opts, timeoutMs: 10 }).greenOn('abc')).toBeUndefined();
  });
});
