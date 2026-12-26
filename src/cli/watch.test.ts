import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { scopeToRun } from '../sandbox/egress-refusals.js';

// Mock the watch runners so the deps builders run without entering a real poll loop. We capture the
// deps each builder produces and assert the RunOptions fields survived — a guard the type system
// cannot provide, since the *Deps are wider structural types than RunOptions.
vi.mock('../runners/watch.js', () => ({
  watchLinear: vi.fn(async () => {}),
  watchLinearLoopV1: vi.fn(async () => {}),
  watchGithub: vi.fn(async () => {}),
  watchGithubLoopV1: vi.fn(async () => {}),
  watchGithubProject: vi.fn(async () => {}),
  watchGitlab: vi.fn(async () => {}),
  watchGitlabLoopV1: vi.fn(async () => {}),
}));
vi.mock('../runners/github.js', () => ({
  githubDepsFromEnv: vi.fn(async (repoPath: string, repoSlug: string) => ({ repoPath, repoSlug })),
  assertFlowOnDefaultBranch: vi.fn(async () => undefined),
}));
vi.mock('../runners/gitlab.js', () => ({
  gitlabDepsFromEnv: vi.fn(async (repoPath: string, project: string) => ({ repoPath, project })),
}));
vi.mock('./preflight.js', () => ({
  runPreflight: vi.fn(async () => ({ ok: true, checks: [] })),
  formatPreflightReport: vi.fn(() => []),
}));
vi.mock('./provider-choice.js', () => ({ loadProviderChoice: vi.fn(async () => ({})) }));
vi.mock('../hub/app-config.js', async (importOriginal) => ({ ...(await importOriginal<object>()), readAppConfig: vi.fn(async () => ({})) }));
vi.mock('../core/run-store.js', async (importOriginal) => ({ ...(await importOriginal<object>()), setRunTrigger: vi.fn() }));
// The real run environment by default; one test swaps in a sandbox context with fake per-run egress hooks.
vi.mock('../runners/run-environment.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runners/run-environment.js')>();
  return { ...actual, openRunEnvironment: vi.fn(actual.openRunEnvironment) };
});

import { watchLinear, watchGithub, watchGithubProject, watchGitlab, watchLinearLoopV1, watchGithubLoopV1, watchGitlabLoopV1 } from '../runners/watch.js';
import {
  buildGithubDeps,
  specOnlyReviewNote,
  withConfiguredSpecLabel,
  watchCommand as runWatchCommand,
  watchLinearSource,
  watchGithubSource,
  watchGithubProjectSource,
  watchGitlabSource,
} from './watch.js';
import { assertFlowOnDefaultBranch } from '../runners/github.js';
import { RUN_OPTIONS } from './run-options.fixture.js';
import { setRunTrigger } from '../core/run-store.js';
import { readAppConfig } from '../hub/app-config.js';
import { parseCli } from './args.js';
import { openRunEnvironment } from '../runners/run-environment.js';
import type { Command } from './args.js';
import type { SandboxContext } from '../sandbox/sandbox-context.js';

type WatchCommand = Extract<Command, { kind: 'watch' }>;

function watchCommand(overrides: Partial<WatchCommand> = {}): WatchCommand {
  return {
    kind: 'watch',
    source: 'github',
    label: 'agent',
    repoPath: '/repo',
    concurrency: 2,
    intervalMs: 1000,
    once: true,
    egress: false,
    ...RUN_OPTIONS,
    ...overrides,
  } as WatchCommand;
}

const ctx = { destroy: async () => {} } as SandboxContext;
const signal = new AbortController().signal;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('watch deps builders thread RunOptions', () => {
  it('watchLinearSource carries every option field', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'key');
    await watchLinearSource(watchCommand({ source: 'linear', skillsDir: '/skills' }), undefined, ctx, signal);
    const deps = vi.mocked(watchLinear).mock.calls[0]![0].deps;
    expect(deps).toMatchObject(RUN_OPTIONS);
  });

  it('buildGithubDeps carries every option field', async () => {
    const deps = await buildGithubDeps(watchCommand(), undefined, ctx);
    expect(deps).toMatchObject(RUN_OPTIONS);
  });

  it('watchGithubProjectSource checks a labelled flow against the default branch', async () => {
    await watchGithubProjectSource(watchCommand({ source: 'project', projectNumber: 7 }), undefined, ctx, signal);
    const deps = vi.mocked(watchGithubProject).mock.calls[0]![0].deps;
    await deps.assertLabelFlow!('mine');
    expect(assertFlowOnDefaultBranch).toHaveBeenCalledWith('mine', '/repo', deps.repoSlug);
  });

  it('buildGithubDeps hands the worker\'s sandbox context, with its egress hooks, to each run', async () => {
    const calls: string[] = [];
    const withHooks = {
      ...ctx,
      proxyMode: false,
      proxyUrl: 'http://vg-proxy:3128',
      egressRefusals: async () => [],
      egressAllowRun: async (_run: unknown, hosts: readonly string[]) => { calls.push(`allow ${hosts.join(',')}`); },
      egressUsedHosts: async () => { calls.push('used'); return []; },
      egressReleaseRun: async () => { calls.push('release'); },
    } as SandboxContext;
    const deps = await buildGithubDeps(watchCommand(), undefined, withHooks);
    expect(deps.sandboxContext).toBe(withHooks);
    // What runSourcedIssue does with it for each run: scope to a run credential and use the hooks.
    const run = scopeToRun(deps.sandboxContext!);
    await run.runProject!.allow(['cdn.example']);
    await run.runProject!.used();
    await run.runProject!.release();
    expect(calls).toEqual(['allow cdn.example', 'used', 'release']);
  });

  it('watchGitlabSource carries every option field', async () => {
    await watchGitlabSource(watchCommand({ source: 'gitlab', project: 'g/p' }), undefined, ctx, signal);
    const deps = vi.mocked(watchGitlab).mock.calls[0]![0].deps;
    expect(deps).toMatchObject(RUN_OPTIONS);
  });
});

describe('loop-v1 sources pass --spec-only to the loop', () => {
  const linearLoop = { source: 'linear', skillsDir: '/skills', specState: 'triage', specStateName: 'Spec', needsInfoState: 'Needs Info' } as const;
  const githubLoop = { source: 'github', specLabel: 'ready for spec', agentLabel: 'ready for agent', needsInfoLabel: 'needs info' } as const;
  const gitlabLoop = { ...githubLoop, source: 'gitlab', project: 'g/p' } as const;

  it.each([
    ['linear', linearLoop, watchLinearSource, watchLinearLoopV1],
    ['github', githubLoop, watchGithubSource, watchGithubLoopV1],
    ['gitlab', gitlabLoop, watchGitlabSource, watchGitlabLoopV1],
  ] as const)('%s: specOnly reaches the loop, and is absent without the flag', async (_name, loop, source, runner) => {
    vi.stubEnv('LINEAR_API_KEY', 'key');
    await source(watchCommand({ ...loop, specOnly: true }), undefined, ctx, signal);
    await source(watchCommand(loop), undefined, ctx, signal);

    const calls = vi.mocked(runner).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]![0]).toMatchObject({ once: true, specOnly: true });
    expect('specOnly' in calls[1]![0]).toBe(false);
  });

  it.each([
    ['linear', { source: 'linear', skillsDir: '/skills' }, watchLinearSource, '--spec-state is required with --spec-only for linear loop-v1'],
    ['github', { source: 'github' }, watchGithubSource, '--spec-label is required with --spec-only for github loop-v1'],
    ['gitlab', { source: 'gitlab', project: 'g/p' }, watchGitlabSource, '--spec-label is required with --spec-only for gitlab loop-v1'],
    ['project', { source: 'project', projectNumber: 7 }, watchGithubProjectSource, '--spec-only is not supported with --source project'],
  ] as const)('%s: specOnly without the spec trigger throws instead of running the single-pass watch', async (_name, single, source, message) => {
    vi.stubEnv('LINEAR_API_KEY', 'key');
    await expect(source(watchCommand({ ...single, specOnly: true }), undefined, ctx, signal)).rejects.toThrow(message);

    expect(watchLinear).not.toHaveBeenCalled();
    expect(watchGithub).not.toHaveBeenCalled();
    expect(watchGitlab).not.toHaveBeenCalled();
    expect(watchGithubProject).not.toHaveBeenCalled();
  });
});

describe('withConfiguredSpecLabel', () => {
  const parsed = (argv: string[]): WatchCommand => {
    const command = parseCli(['watch', '--source', 'github', '--github-repo', 'o/r', ...argv], '/repo');
    if (command.kind !== 'watch') throw new Error(`expected a watch command, got ${command.kind}`);
    return command;
  };

  it('uses the configured spec label (app.json specLabel, shared with stats) when --spec-label is not given', async () => {
    vi.mocked(readAppConfig).mockResolvedValueOnce({ specLabel: ' go-spec ' });
    expect((await withConfiguredSpecLabel(parsed([]))).specLabel).toBe('go-spec');
  });

  it('keeps the --spec-label flag over the configured label, even when the flag names the default', async () => {
    vi.mocked(readAppConfig).mockResolvedValue({ specLabel: 'go-spec' });
    expect((await withConfiguredSpecLabel(parsed(['--spec-label', 's']))).specLabel).toBe('s');
    expect((await withConfiguredSpecLabel(parsed(['--spec-label', 'ready for spec']))).specLabel).toBe('ready for spec');
    vi.mocked(readAppConfig).mockResolvedValue({});
  });

  it.each([null, {}, { specLabel: 42 }, { specLabel: ' ' }])('keeps the default when app.json is %j', async (config) => {
    vi.mocked(readAppConfig).mockResolvedValueOnce(config as never);
    expect((await withConfiguredSpecLabel(parsed([]))).specLabel).toBe('ready for spec');
  });

  it('refuses a configured spec label equal to the --spec-only agent label', async () => {
    vi.mocked(readAppConfig).mockResolvedValueOnce({ specLabel: 'review me' });
    await expect(withConfiguredSpecLabel(parsed(['--spec-only', '--agent-label', 'review me']))).rejects.toThrow('cannot advance specced issues');
  });
});

describe('specOnlyReviewNote', () => {
  it.each([
    ['github', { source: 'github', agentLabel: 'spec review', specOnly: true }, 'spec review'],
    ['gitlab', { source: 'gitlab', agentLabel: 'spec review', specOnly: true }, 'spec review'],
  ] as const)('%s: names the label specced issues get and that the build job must not trigger on it', (_name, overrides, label) => {
    expect(specOnlyReviewNote(watchCommand(overrides))).toBe(
      `watch: --spec-only moves specced issues to label "${label}". For a review window the build job must not trigger on it. Taskcell only checks that it is not the default build label "ready for agent"; it cannot see a build job on another label. The build job's --label must be the approval label a human applies, not the loop-v1 ownership --label, which stays on every issue.`,
    );
  });

  it('linear: names the state in effect and both state-type rules', () => {
    const note = specOnlyReviewNote(watchCommand({ source: 'linear', agentState: 'Spec Review', specOnly: true }));
    expect(note).toContain('moves specced issues to state "Spec Review"');
    expect(note).toContain('must differ from the --spec-state type, or the spec pass specs them again on every poll');
    expect(note).toContain("the build job's trigger type (unstarted by default), or there is no review window");
  });

  it('linear: falls back to the default Todo state', () => {
    expect(specOnlyReviewNote(watchCommand({ source: 'linear', specOnly: true }))).toContain('moves specced issues to state "Todo"');
  });

  it('stays quiet without --spec-only', () => {
    expect(specOnlyReviewNote(watchCommand({ source: 'github', agentLabel: 'ready for agent' }))).toBeUndefined();
  });
});

describe('watchCommand', () => {
  it('stamps its run records as watch-started before it dispatches to the source', async () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'token');
    // Outside CI: in a CI job `taskcell watch` leaves the trigger unset.
    vi.stubEnv('GITHUB_ACTIONS', '');
    vi.stubEnv('GITLAB_CI', '');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const once = vi.spyOn(process, 'once').mockImplementation(() => process);
    try {
      await runWatchCommand(watchCommand({ source: 'github', repoSlug: 'acme/widgets' }));
      expect(setRunTrigger).toHaveBeenCalledWith('watch');
      expect(vi.mocked(setRunTrigger).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(watchGithub).mock.invocationCallOrder[0]!);
    } finally {
      log.mockRestore();
      once.mockRestore();
    }
  });

  it('hands the sandbox context it opened, with its per-run egress hooks, to the watch runner', async () => {
    const calls: string[] = [];
    const sandbox = {
      proxyMode: false,
      proxyUrl: 'http://vg-proxy:3128',
      egressRefusals: async () => [],
      egressAllowRun: async (_run: unknown, hosts: readonly string[]) => { calls.push(`allow ${hosts.join(',')}`); },
      egressUsedHosts: async () => { calls.push('used'); return []; },
      egressReleaseRun: async () => { calls.push('release'); },
    };
    vi.mocked(openRunEnvironment).mockResolvedValueOnce({ sandbox, close: async () => {} } as never);
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'token');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const once = vi.spyOn(process, 'once').mockImplementation(() => process);
    try {
      await runWatchCommand(watchCommand({ source: 'github', repoSlug: 'acme/widgets' }));
      const deps = vi.mocked(watchGithub).mock.calls[0]![0].deps;
      // What each run does with it (runSourcedIssue): scope it to a run credential and use the hooks.
      const run = scopeToRun(deps.sandboxContext!);
      await run.runProject!.allow(['cdn.example']);
      await run.runProject!.used();
      await run.runProject!.release();
      expect(calls).toEqual(['allow cdn.example', 'used', 'release']);
    } finally {
      log.mockRestore();
      once.mockRestore();
    }
  });

  it('does not stamp a run inside CI (the GitHub Actions factory) as a self-hosted worker', async () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'token');
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    vi.stubEnv('GITHUB_SERVER_URL', 'https://github.com');
    vi.stubEnv('GITHUB_REPOSITORY', 'acme/widgets');
    vi.stubEnv('GITHUB_RUN_ID', '42');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const once = vi.spyOn(process, 'once').mockImplementation(() => process);
    try {
      await runWatchCommand(watchCommand({ source: 'github', repoSlug: 'acme/widgets', once: true }));
      expect(setRunTrigger).toHaveBeenCalledWith(undefined);
    } finally {
      log.mockRestore();
      once.mockRestore();
    }
  });

  it('prints the spec-only review note before it dispatches to the source', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'key');
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'token');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // watchCommand registers SIGINT/SIGTERM handlers it never removes; keep them off the test worker.
    const once = vi.spyOn(process, 'once').mockImplementation(() => process);
    try {
      await runWatchCommand(
        watchCommand({
          source: 'linear',
          skillsDir: '/skills',
          specState: 'triage',
          specStateName: 'Spec',
          needsInfoState: 'Needs Info',
          agentState: 'Spec Review',
          specOnly: true,
        }),
      );

      const note = log.mock.calls.findIndex(([line]) => String(line).startsWith('watch: --spec-only moves specced issues to state "Spec Review"'));
      expect(note).toBeGreaterThanOrEqual(0);
      expect(log.mock.invocationCallOrder[note]).toBeLessThan(vi.mocked(watchLinearLoopV1).mock.invocationCallOrder[0]!);
      expect(once).toHaveBeenCalledWith('SIGINT', expect.any(Function));
    } finally {
      log.mockRestore();
      once.mockRestore();
    }
  });
});

describe('loop-v1 spec deps carry --base', () => {
  const loopV1 = { specLabel: 'ready for spec', agentLabel: 'ready for agent', needsInfoLabel: 'needs info' };

  it('watchLinearSource', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'key');
    const cmd = watchCommand({ source: 'linear', skillsDir: '/skills', specState: 'triage', specStateName: 'Spec', needsInfoState: 'Needs Info' });
    await watchLinearSource(cmd, undefined, ctx, signal);
    expect(vi.mocked(watchLinearLoopV1).mock.calls[0]![0].spec.deps.baseBranch).toBe(RUN_OPTIONS.baseBranch);
  });

  it('watchGithubSource', async () => {
    await watchGithubSource(watchCommand({ repoSlug: 'o/r', ...loopV1 }), undefined, ctx, signal);
    expect(vi.mocked(watchGithubLoopV1).mock.calls[0]![0].spec.deps.baseBranch).toBe(RUN_OPTIONS.baseBranch);
  });

  it('watchGitlabSource', async () => {
    await watchGitlabSource(watchCommand({ source: 'gitlab', project: 'g/p', ...loopV1 }), undefined, ctx, signal);
    expect(vi.mocked(watchGitlabLoopV1).mock.calls[0]![0].spec.deps.baseBranch).toBe(RUN_OPTIONS.baseBranch);
  });
});
