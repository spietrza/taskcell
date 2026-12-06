import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { runPreflight, formatPreflightReport } from './preflight.js';
import { GITHUB_CLAIMED_LABEL, GITHUB_REVIEW_LABEL, GITHUB_SPEC_CLAIMED_LABEL } from '../github-labels.js';
import type { Command } from './args.js';
import type { PreflightRunner } from './preflight.js';

type DoctorCommand = Extract<Command, { kind: 'doctor' }>;
type DoctorPrsCommand = Extract<Command, { kind: 'doctor-prs' }>;
type WatchCommand = Extract<Command, { kind: 'watch' }>;

function githubDoctor(overrides: Partial<DoctorCommand> = {}): DoctorCommand {
  return {
    kind: 'doctor',
    source: 'github',
    repoPath: '/repo',
    repoSlug: 'owner/repo',
    specLabel: 'ready for spec',
    agentLabel: 'ready for agent',
    needsInfoLabel: 'needs info',
    ...overrides,
  };
}

function makeRunner(
  labels: string[] = ['ready for spec', 'ready for agent', 'needs info', GITHUB_SPEC_CLAIMED_LABEL, GITHUB_CLAIMED_LABEL, GITHUB_REVIEW_LABEL],
  cliVersion = '2.1.335',
): PreflightRunner {
  return async (cmd, args) => {
    if (cmd === 'git' && args.join(' ') === 'rev-parse --show-toplevel') return { stdout: '/repo' };
    if (cmd === 'git' && args.join(' ') === 'remote get-url origin') return { stdout: 'https://github.com/owner/repo.git' };
    if (cmd === 'docker' && args[0] === 'info') return { stdout: '' };
    if (cmd === 'docker' && args[0] === 'image') return { stdout: '' };
    if (cmd === 'docker' && args[0] === 'run') return { stdout: `${cliVersion} (Claude Code)` };
    if (cmd === 'gh' && args[0] === 'auth') return { stdout: '' };
    if (cmd === 'gh' && args[0] === 'label') return { stdout: JSON.stringify(labels.map((name) => ({ name }))) };
    throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`);
  };
}

function doctorPrs(overrides: Partial<DoctorPrsCommand> = {}): DoctorPrsCommand {
  return {
    kind: 'doctor-prs',
    repoPath: '/repo',
    repoSlug: 'owner/repo',
    label: 'ready for taskcell review',
    reviewingLabel: 'taskcell:reviewing',
    reviewedLabel: 'taskcell:reviewed',
    ...overrides,
  };
}

describe('runPreflight', () => {
  it('fails before claim when LLM auth is missing', async () => {
    const report = await runPreflight(githubDoctor(), {
      env: { GH_TOKEN: 'gh' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });

    expect(report.ok).toBe(false);
    expect(formatPreflightReport(report)).toContain('preflight: llm auth missing -> stop before claim');
  });

  it('checks each token of a multi-line CLAUDE_CODE_OAUTH_TOKEN', async () => {
    const checks = async (token: string): Promise<string[]> =>
      (await runPreflight(githubDoctor(), { env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: token }, nodeVersion: '24.11.1', run: makeRunner() })).checks
        .filter((c) => c.name.startsWith('llm auth tokens'))
        .map((c) => `${c.name}|${c.ok}|${c.reason ?? ''}`);
    expect(await checks('tok-a\ntok-b')).toEqual(['llm auth tokens (2)|true|']);
    expect(await checks('tok-a\ntok b')).toEqual(['llm auth tokens|false|token 2 contains whitespace (one token per line)']);
    // A repeat is deduped by auth, so preflight agrees: one distinct token.
    expect(await checks('tok-a\ntok-a')).toEqual(['llm auth tokens (1)|true|']);
    // Malformed separators inside one line, single-line values included.
    expect(await checks('tok-a tok-b')).toEqual(['llm auth tokens|false|token 1 contains whitespace (one token per line)']);
    expect(await checks('tok-a\rtok-b')).toEqual(['llm auth tokens|false|token 1 contains whitespace (one token per line)']);
    expect(await checks('tok-a\u2028tok-b')).toEqual(['llm auth tokens|false|token 1 contains whitespace (one token per line)']);
    expect(await checks('tok-a')).toEqual([]);
  });

  it('fails when a GitHub loop label is missing', async () => {
    const report = await runPreflight(githubDoctor(), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
      nodeVersion: '24.11.1',
      run: makeRunner(['ready for spec', 'ready for agent', 'needs info', GITHUB_SPEC_CLAIMED_LABEL, GITHUB_CLAIMED_LABEL]),
    });

    expect(report.ok).toBe(false);
    expect(formatPreflightReport(report)).toContain('preflight: github labels missing taskcell:needs-human-review -> stop before claim');
  });

  it('reports unreadable GitHub labels instead of throwing on malformed gh output', async () => {
    const report = await runPreflight(githubDoctor(), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
      nodeVersion: '24.11.1',
      run: async (cmd, args) => {
        if (cmd === 'git' && args[0] === 'rev-parse') return { stdout: '/repo' };
        if (cmd === 'git' && args[0] === 'remote') return { stdout: 'https://github.com/owner/repo.git' };
        if (cmd === 'docker') return { stdout: '' };
        if (cmd === 'gh' && args[0] === 'label') return { stdout: 'not-json' };
        return { stdout: '' };
      },
    });

    expect(report.ok).toBe(false);
    expect(formatPreflightReport(report)).toContain('preflight: github labels unreadable -> stop before claim');
  });

  it('prints compact ok lines when all GitHub checks pass', async () => {
    const report = await runPreflight(githubDoctor(), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });

    expect(report.ok).toBe(true);
    expect(formatPreflightReport(report)).toEqual([
      'preflight: node 24 ok',
      'preflight: llm auth ok',
      'preflight: provider combo ok',
      'preflight: repo remote ok',
      'preflight: docker daemon ok',
      'preflight: sandbox image ok',
      'preflight: sandbox claude cli ok',
      'preflight: github auth ok',
      'preflight: github labels ok',
    ]);
  });

  it('fails when the sandbox image carries a claude CLI older than the repo pin', async () => {
    const report = await runPreflight(githubDoctor(), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
      nodeVersion: '24.11.1',
      run: makeRunner(undefined, '2.1.165'),
    });

    expect(report.ok).toBe(false);
    const cli = report.checks.find((c) => c.name === 'sandbox claude cli');
    expect(cli?.ok).toBe(false);
    expect(cli?.reason).toContain('image has 2.1.165');
    expect(cli?.reason).toContain('./docker/build.sh');
  });

  it('accepts a sandbox image whose claude CLI is newer than the pin', async () => {
    const report = await runPreflight(githubDoctor(), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
      nodeVersion: '24.11.1',
      run: makeRunner(undefined, '2.2.0'),
    });

    expect(report.checks.find((c) => c.name === 'sandbox claude cli')?.ok).toBe(true);
  });

  it('inspects TASKCELL_SANDBOX_IMAGE, not the mutable tag, when the override is set', async () => {
    const inspected: string[] = [];
    const run: PreflightRunner = async (cmd, args) => {
      if (cmd === 'git' && args.join(' ') === 'rev-parse --show-toplevel') return { stdout: '/repo' };
      if (cmd === 'git' && args.join(' ') === 'remote get-url origin') return { stdout: 'https://github.com/owner/repo.git' };
      if (cmd === 'docker' && args[0] === 'info') return { stdout: '' };
      if (cmd === 'docker' && args[0] === 'image') {
        inspected.push(args[2]!);
        return { stdout: '' };
      }
      if (cmd === 'docker' && args[0] === 'run') {
        inspected.push(args[2]!);
        return { stdout: '2.1.335 (Claude Code)' };
      }
      if (cmd === 'gh' && args[0] === 'auth') return { stdout: '' };
      if (cmd === 'gh' && args[0] === 'label') return { stdout: JSON.stringify([]) };
      throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`);
    };

    const report = await runPreflight(githubDoctor(), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', TASKCELL_SANDBOX_IMAGE: 'sha256:deadbeef' },
      nodeVersion: '24.11.1',
      run,
    });

    expect(inspected).toEqual(['sha256:deadbeef', 'sha256:deadbeef']);
    expect(report.checks.find((c) => c.name === 'sandbox image')?.ok).toBe(true);
    expect(report.checks.find((c) => c.name === 'sandbox claude cli')?.ok).toBe(true);
  });

  it('checks PR review loop labels before watch-prs can claim a PR', async () => {
    const report = await runPreflight(doctorPrs(), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
      nodeVersion: '24.11.1',
      run: makeRunner(['ready for taskcell review', 'taskcell:reviewing']),
    });

    expect(report.ok).toBe(false);
    expect(formatPreflightReport(report)).toContain('preflight: github labels missing taskcell:reviewed -> stop before claim');
  });

  it.each([
    ['only the pre-rename labels', ['ready for spec', 'ready for agent', 'needs info', 'vanguard:speccing', 'vanguard:running', 'vanguard:needs-human-review'], ['ready for vanguard review', 'vanguard:reviewing', 'vanguard:reviewed']],
    ['only the new labels', ['ready for spec', 'ready for agent', 'needs info', 'taskcell:speccing', 'taskcell:running', 'taskcell:needs-human-review'], ['ready for taskcell review', 'taskcell:reviewing', 'taskcell:reviewed']],
  ])('passes the GitHub label check on a repo with %s, whichever spelling the command names', async (_name, loopLabels, reviewLabels) => {
    const opts = { env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' }, nodeVersion: '24.11.1' };
    const labelsOk = (report: Awaited<ReturnType<typeof runPreflight>>): boolean | undefined => report.checks.find((c) => c.name === 'github labels')?.ok;

    expect(labelsOk(await runPreflight(githubDoctor(), { ...opts, run: makeRunner(loopLabels) }))).toBe(true);
    expect(labelsOk(await runPreflight(doctorPrs(), { ...opts, run: makeRunner(reviewLabels) }))).toBe(true);
    // The shipped pr-review workflow still passes the old names on the command line.
    const legacyNames = doctorPrs({ label: 'ready for vanguard review', reviewingLabel: 'vanguard:reviewing', reviewedLabel: 'vanguard:reviewed' });
    expect(labelsOk(await runPreflight(legacyNames, { ...opts, run: makeRunner(reviewLabels) }))).toBe(true);
  });

  it('checks Linear API and skills before a Linear loop can run', async () => {
    const report = await runPreflight(
      {
        kind: 'doctor',
        source: 'linear',
        repoPath: '/repo',
        label: 'vanguard',
        specState: 'triage',
        specStateName: 'Spec',
        needsInfoState: 'Needs Info',
      },
      {
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'token' },
        nodeVersion: '24.11.1',
        run: makeRunner(),
      },
    );

    expect(report.ok).toBe(false);
    expect(formatPreflightReport(report)).toContain('preflight: linear api missing -> stop before claim');
    expect(formatPreflightReport(report)).toContain('preflight: linear skills missing -> stop before claim');
  });

  describe('Linear review-surface auth', () => {
    const linearDoctor: DoctorCommand = { kind: 'doctor', source: 'linear', repoPath: '/repo', label: 'vanguard', skillsDir: '/skills' };
    const env = { CLAUDE_CODE_OAUTH_TOKEN: 'token', LINEAR_API_KEY: 'lin' };

    function linearRunner(origin: string, glabAuthOk = true): { run: PreflightRunner; calls: string[] } {
      const calls: string[] = [];
      const run: PreflightRunner = async (cmd, args) => {
        calls.push(`${cmd} ${args.join(' ')}`);
        if (cmd === 'git' && args[0] === 'remote') return { stdout: origin };
        if (cmd === 'glab' && (args[0] === 'auth' || args[0] === 'api')) {
          if (!glabAuthOk) throw new Error('not logged in');
          return { stdout: '' };
        }
        if (cmd === 'docker' && args[0] === 'run') return { stdout: '2.1.335 (Claude Code)' };
        return { stdout: '' };
      };
      return { run, calls };
    }

    it('checks glab auth when origin is a GitLab remote', async () => {
      const { run, calls } = linearRunner('git@gitlab.com:group/project.git');
      const report = await runPreflight(linearDoctor, { env, nodeVersion: '24.11.1', run });

      expect(report.ok).toBe(true);
      expect(formatPreflightReport(report)).toContain('preflight: gitlab auth ok');
      expect(report.checks.some((c) => c.name === 'github auth')).toBe(false);
      expect(calls).toContain('glab auth status');
      expect(calls).not.toContain('gh auth status');
    });

    it('fails before claim when glab is not authenticated for a GitLab remote', async () => {
      const { run } = linearRunner('git@gitlab.com:group/project.git', false);
      const report = await runPreflight(linearDoctor, { env, nodeVersion: '24.11.1', run });

      expect(report.ok).toBe(false);
      expect(formatPreflightReport(report)).toContain('preflight: gitlab auth missing -> stop before claim');
    });

    it('fails before claim when a GitLab origin names no project', async () => {
      const { run } = linearRunner('https://gitlab.com/');
      const report = await runPreflight(linearDoctor, { env, nodeVersion: '24.11.1', run });

      expect(report.ok).toBe(false);
      expect(formatPreflightReport(report)).toContain(
        'preflight: gitlab project origin https://gitlab.com/ names no group/project -> stop before claim',
      );
    });

    it.each([
      ['a GitHub remote', 'https://github.com/owner/repo.git'],
      ['a GitHub Enterprise remote', 'git@github.corp.com:o/r.git'],
      ['a self-hosted remote without GITLAB_HOST', 'git@git.example.com:group/project.git'],
    ])('checks gh auth when origin is %s', async (_label, origin) => {
      const { run, calls } = linearRunner(origin, false);
      const report = await runPreflight(linearDoctor, { env, nodeVersion: '24.11.1', run });

      expect(formatPreflightReport(report)).toContain('preflight: github auth ok');
      expect(report.checks.some((c) => c.name === 'gitlab auth')).toBe(false);
      expect(calls).toContain('gh auth status');
      expect(calls).not.toContain('glab auth status');
    });

    it('fails before claim when glab is logged in to the origin host but GITLAB_HOST does not name it', async () => {
      const { run: base, calls } = linearRunner('git@git.example.com:group/project.git');
      const probeEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
      const probeTimeouts: Array<number | undefined> = [];
      const run: PreflightRunner = async (cmd, args, opts) => {
        if (cmd === 'glab' && args[0] === 'api') {
          probeEnvs.push(opts.env);
          probeTimeouts.push(opts.timeoutMs);
        }
        return await base(cmd, args, opts);
      };
      const tokens = { GITLAB_TOKEN: 'glpat', GITLAB_ACCESS_TOKEN: 'glpat2', OAUTH_TOKEN: 'oauth', CI_JOB_TOKEN: 'job', GH_TOKEN: 'gh' };
      const report = await runPreflight(linearDoctor, { env: { ...env, ...tokens }, nodeVersion: '24.11.1', run });

      expect(report.ok).toBe(false);
      expect(calls).toContain('glab api --hostname git.example.com user');
      expect(formatPreflightReport(report)).toContain(
        'preflight: gitlab host glab is logged in to git.example.com; set GITLAB_HOST=git.example.com to publish there through glab -> stop before claim',
      );
      // The host may be another forge: no GitLab token may reach it.
      expect(probeEnvs).toHaveLength(1);
      expect(Object.keys(probeEnvs[0] ?? {}).filter((key) => key in tokens && key !== 'GH_TOKEN')).toEqual([]);
      expect(probeEnvs[0]?.LINEAR_API_KEY).toBe('lin');
      expect(probeTimeouts).toEqual([10_000]);
    });

    it('names GITLAB_HOST when gh auth is missing for an origin that is not github.com', async () => {
      const { run: base } = linearRunner('git@git.example.com:group/project.git', false);
      const run: PreflightRunner = async (cmd, args, opts) => {
        if (cmd === 'gh' && args[0] === 'auth') throw new Error('not logged in');
        return await base(cmd, args, opts);
      };
      const report = await runPreflight(linearDoctor, { env, nodeVersion: '24.11.1', run });

      expect(formatPreflightReport(report)).toContain(
        'preflight: github auth missing for origin host git.example.com; for a self-hosted GitLab set GITLAB_HOST=git.example.com -> stop before claim',
      );
    });

    it('does not ask glab about a github.com origin', async () => {
      const { run, calls } = linearRunner('https://github.com/owner/repo.git');
      await runPreflight(linearDoctor, { env, nodeVersion: '24.11.1', run });

      expect(calls.some((c) => c.startsWith('glab'))).toBe(false);
    });

    it('checks glab auth for a self-hosted remote that matches GITLAB_HOST', async () => {
      const { run, calls } = linearRunner('git@git.example.com:group/project.git');
      const report = await runPreflight(linearDoctor, { env: { ...env, GITLAB_HOST: 'https://git.example.com:8443' }, nodeVersion: '24.11.1', run });

      expect(formatPreflightReport(report)).toContain('preflight: gitlab auth ok');
      expect(calls).toContain('glab auth status');
      expect(calls).not.toContain('gh auth status');
    });
  });

  it('reports an invalid TASKCELL_SANDBOX_IMAGE as a failed check and runs no docker command with it', async () => {
    const calls: string[] = [];
    const base = makeRunner();
    const run: PreflightRunner = async (cmd, args, opts) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      return await base(cmd, args, opts);
    };
    const report = await runPreflight(githubDoctor(), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', TASKCELL_SANDBOX_IMAGE: '--privileged' },
      nodeVersion: '24.11.1',
      run,
    });

    expect(report.ok).toBe(false);
    expect(formatPreflightReport(report)).toContain(
      'preflight: sandbox image TASKCELL_SANDBOX_IMAGE is not an image reference: "--privileged" -> stop before claim',
    );
    expect(calls.some((c) => c.includes('--privileged'))).toBe(false);
  });

  it('fails provider auth when doctor uses codex but CODEX_API_KEY/OPENAI_API_KEY are absent', async () => {
    const report = await runPreflight(githubDoctor({ provider: 'codex' }), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });

    expect(report.ok).toBe(false);
    expect(formatPreflightReport(report)).toContain(
      'preflight: provider auth Provider "codex" needs CODEX_API_KEY or OPENAI_API_KEY in the environment. -> stop before claim',
    );
  });

  it('passes provider auth when doctor uses codex and CODEX_API_KEY is set', async () => {
    const report = await runPreflight(githubDoctor({ provider: 'codex' }), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', CODEX_API_KEY: 'sk-test' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });

    const providerCheck = report.checks.find((c) => c.name === 'provider auth');
    expect(providerCheck).toBeDefined();
    expect(providerCheck?.ok).toBe(true);
    expect(formatPreflightReport(report)).toContain('preflight: provider auth ok');
  });

  it('fails provider auth when reviewProvider is cursor but CURSOR_API_KEY is absent', async () => {
    const report = await runPreflight(githubDoctor({ reviewProvider: 'cursor' }), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });

    expect(report.ok).toBe(false);
    const providerCheck = report.checks.find((c) => c.name === 'provider auth');
    expect(providerCheck?.ok).toBe(false);
    expect(formatPreflightReport(report)).toContain(
      'preflight: provider auth Provider "cursor" needs CURSOR_API_KEY in the environment. -> stop before claim',
    );
  });

  it('fails when cursor is selected but the sandbox image has no `agent` binary', async () => {
    const base = makeRunner();
    const report = await runPreflight(githubDoctor({ provider: 'cursor' }), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', CURSOR_API_KEY: 'key' },
      nodeVersion: '24.11.1',
      run: async (cmd, args, opts) => {
        if (cmd === 'docker' && args.includes('agent')) throw new Error('exec: "agent": executable file not found in $PATH');
        return base(cmd, args, opts);
      },
    });

    expect(report.ok).toBe(false);
    const cli = report.checks.find((c) => c.name === 'sandbox cursor cli');
    expect(cli?.ok).toBe(false);
    expect(cli?.reason).toContain('CURSOR_CLI_VERSION=');
  });

  it('passes the cursor cli check when the image carries `agent`, and skips it for other providers', async () => {
    const base = makeRunner();
    const run: PreflightRunner = async (cmd, args, opts) =>
      cmd === 'docker' && args.includes('agent') ? { stdout: '2026.10.16-e3cb207' } : base(cmd, args, opts);
    const env = { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', CURSOR_API_KEY: 'key' };
    const cursor = await runPreflight(githubDoctor({ provider: 'cursor' }), { env, nodeVersion: '24.11.1', run });
    expect(cursor.checks.find((c) => c.name === 'sandbox cursor cli')?.ok).toBe(true);

    const claude = await runPreflight(githubDoctor(), { env, nodeVersion: '24.11.1', run });
    expect(claude.checks.find((c) => c.name === 'sandbox cursor cli')).toBeUndefined();
  });

  it('fails a linear run when the sandbox image has no `linear`, and skips the check for github', async () => {
    const linearDoctor: DoctorCommand = { kind: 'doctor', source: 'linear', repoPath: '/repo', label: 'vanguard', skillsDir: '/skills' };
    const base = makeRunner();
    const run: PreflightRunner = async (cmd, args, opts) => {
      if (cmd === 'docker' && args.includes('linear')) throw new Error('exec: "linear": executable file not found in $PATH');
      if (cmd === 'gh' && args[0] === 'auth') return { stdout: '' };
      return base(cmd, args, opts);
    };
    const report = await runPreflight(linearDoctor, { env: { CLAUDE_CODE_OAUTH_TOKEN: 'token', LINEAR_API_KEY: 'lin', GH_TOKEN: 'gh' }, nodeVersion: '24.11.1', run });
    const cli = report.checks.find((c) => c.name === 'sandbox linear cli');
    expect(cli?.ok).toBe(false);
    expect(cli?.reason).toContain('./docker/build.sh');

    const github = await runPreflight(githubDoctor(), { env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' }, nodeVersion: '24.11.1', run });
    expect(github.checks.find((c) => c.name === 'sandbox linear cli')).toBeUndefined();
  });

  it('fails provider auth for doctor-prs with codex and llmProxy true when OpenAI key is absent', async () => {
    const report = await runPreflight(doctorPrs({ provider: 'codex', llmProxy: true }), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
      nodeVersion: '24.11.1',
      run: makeRunner(['ready for taskcell review', 'taskcell:reviewing', 'taskcell:reviewed']),
    });

    expect(report.ok).toBe(false);
    const providerCheck = report.checks.find((c) => c.name === 'provider auth');
    expect(providerCheck?.ok).toBe(false);
  });

  it('passes llm auth for a codex-only review with no Anthropic token in direct mode (#391)', async () => {
    const report = await runPreflight(doctorPrs({ provider: 'codex' }), {
      env: { GH_TOKEN: 'gh', CODEX_API_KEY: 'sk-test' },
      nodeVersion: '24.11.1',
      run: makeRunner(['ready for taskcell review', 'taskcell:reviewing', 'taskcell:reviewed']),
    });

    expect(report.checks.find((c) => c.name === 'llm auth')?.ok).toBe(true);
    expect(report.ok).toBe(true);
  });

  it('passes llm auth for a codex-only review under llmProxy: review-pr starts no primary sidecar', async () => {
    const report = await runPreflight(doctorPrs({ provider: 'codex', llmProxy: true }), {
      env: { GH_TOKEN: 'gh', OPENAI_API_KEY: 'sk-test' },
      nodeVersion: '24.11.1',
      run: makeRunner(['ready for taskcell review', 'taskcell:reviewing', 'taskcell:reviewed']),
    });

    expect(report.checks.find((c) => c.name === 'llm auth')?.ok).toBe(true);
  });

  it('still fails llm auth for a cursor review under llmProxy with no Anthropic token (its key has no sidecar)', async () => {
    const report = await runPreflight(doctorPrs({ provider: 'cursor', llmProxy: true }), {
      env: { GH_TOKEN: 'gh', CURSOR_API_KEY: 'k' },
      nodeVersion: '24.11.1',
      run: makeRunner(['ready for taskcell review', 'taskcell:reviewing', 'taskcell:reviewed']),
    });

    expect(formatPreflightReport(report)).toContain('preflight: llm auth missing -> stop before claim');
  });

  it('still requires an Anthropic token when codex implements and claude reviews', async () => {
    const report = await runPreflight(githubDoctor({ provider: 'codex', reviewProvider: 'claude' }), {
      env: { GH_TOKEN: 'gh', CODEX_API_KEY: 'sk-test' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });

    expect(formatPreflightReport(report)).toContain('preflight: llm auth missing -> stop before claim');
  });

  it('regression: no-provider doctor report contains no provider auth check', async () => {
    const report = await runPreflight(githubDoctor(), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });

    const providerCheck = report.checks.find((c) => c.name === 'provider auth');
    expect(providerCheck).toBeUndefined();
    expect(formatPreflightReport(report)).not.toContain('provider auth');
  });
});

describe('runPreflight gitlab source', () => {
  const baseCmd = {
    kind: 'doctor' as const,
    source: 'gitlab' as const,
    project: 'g/p',
    repoPath: '/repo',
    label: 'vanguard',
  };

  it('checks glab auth when GITLAB_TOKEN is absent', async () => {
    let glabAuthCalled = false;
    const run: PreflightRunner = async (cmd, args) => {
      if (cmd === 'glab' && args[0] === 'auth') { glabAuthCalled = true; return { stdout: 'ok' }; }
      if (cmd === 'git') return { stdout: 'https://gitlab.com/g/p.git' };
      if (cmd === 'docker') return { stdout: '{}' };
      if (cmd === 'glab' && args[0] === 'label') return { stdout: '[]' };
      return { stdout: '' };
    };
    await runPreflight(baseCmd, { env: {}, nodeVersion: '24.0.0', run });
    expect(glabAuthCalled).toBe(true);
  });

  it('fails doctor-mrs when the token cannot read the GitLab user the review dedupe needs', async () => {
    const run: PreflightRunner = async (cmd, args) => {
      if (cmd === 'glab' && args[0] === 'api' && args[1] === 'user') throw new Error('403 Forbidden');
      if (cmd === 'git') return { stdout: 'https://gitlab.com/g/p.git' };
      if (cmd === 'docker' && args[0] === 'run') return { stdout: '2.1.335 (Claude Code)' };
      if (cmd === 'glab' && args[0] === 'label') return { stdout: '[]' };
      return { stdout: '' };
    };
    const report = await runPreflight(
      { kind: 'doctor-mrs', project: 'g/p', repoPath: '/repo', label: 'r', reviewingLabel: 'a', reviewedLabel: 'b' },
      { env: { GITLAB_TOKEN: 'token', CLAUDE_CODE_OAUTH_TOKEN: 'token' }, nodeVersion: '24.11.1', run },
    );
    expect(formatPreflightReport(report)).toContain(
      'preflight: gitlab user unreadable (token cannot read GET /user) -> stop before claim',
    );
  });

  it('skips glab auth check when GITLAB_TOKEN is set', async () => {
    let glabAuthCalled = false;
    const run: PreflightRunner = async (cmd, args) => {
      if (cmd === 'glab' && args[0] === 'auth') { glabAuthCalled = true; return { stdout: '' }; }
      if (cmd === 'git') return { stdout: 'https://gitlab.com/g/p.git' };
      if (cmd === 'docker') return { stdout: '{}' };
      if (cmd === 'glab' && args[0] === 'label') return { stdout: '[]' };
      return { stdout: '' };
    };
    await runPreflight(baseCmd, { env: { GITLAB_TOKEN: 'token', ANTHROPIC_API_KEY: 'key' }, nodeVersion: '24.0.0', run });
    expect(glabAuthCalled).toBe(false);
  });

  it('spec-only gitlab loop-v1 still checks glab auth and the spec routing labels', async () => {
    const run: PreflightRunner = async (cmd, args) => {
      if (cmd === 'glab' && args[0] === 'auth') throw new Error('not logged in');
      if (cmd === 'git') return { stdout: 'https://gitlab.com/g/p.git' };
      if (cmd === 'docker' && args[0] === 'run') return { stdout: '2.1.335 (Claude Code)' };
      if (cmd === 'glab' && args[0] === 'label') return { stdout: JSON.stringify([{ name: 'vanguard' }, { name: 'ready for spec' }]) };
      return { stdout: '' };
    };
    const report = await runPreflight(
      { ...baseCmd, specLabel: 'ready for spec', agentLabel: 'ready for agent', needsInfoLabel: 'needs info', specOnly: true },
      { env: { CLAUDE_CODE_OAUTH_TOKEN: 'token' }, nodeVersion: '24.11.1', run },
    );
    expect(report.ok).toBe(false);
    expect(formatPreflightReport(report)).toContain('preflight: gitlab auth missing -> stop before claim');
    expect(formatPreflightReport(report)).toContain('preflight: gitlab labels missing ready for agent, needs info -> stop before claim');
  });
});

function githubWatch(overrides: Partial<WatchCommand> = {}): WatchCommand {
  return {
    kind: 'watch',
    source: 'github',
    repoPath: '/repo',
    repoSlug: 'owner/repo',
    label: 'vanguard',
    concurrency: 1,
    intervalMs: 60000,
    once: false,
    egress: false,
    ...overrides,
  };
}

describe('runPreflight provider combo check', () => {
  it('fails provider combo when claude implements and zai reviews (shared claude-cli transport)', async () => {
    const report = await runPreflight(
      githubWatch({ provider: 'claude', reviewProvider: 'zai' }),
      {
        env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', ZAI_API_KEY: 'z-key' },
        nodeVersion: '24.11.1',
        run: makeRunner(),
      },
    );

    expect(report.ok).toBe(false);
    const comboCheck = report.checks.find((c) => c.name === 'provider combo');
    expect(comboCheck).toBeDefined();
    expect(comboCheck?.ok).toBe(false);
    expect(comboCheck?.reason).toMatch(/cannot mix "claude" and "zai"/);
  });

  it('--fallback-provider is preflighted like the reviewer: credential, auth shape and transport pairing', async () => {
    const base = { nodeVersion: '24.11.1', run: makeRunner() };
    // codex implementer with a claude fallback: the Anthropic token IS required (the fallback consumes it).
    const noToken = await runPreflight(githubWatch({ provider: 'codex', fallbackProvider: 'claude' }), { ...base, env: { GH_TOKEN: 'gh', CODEX_API_KEY: 'c-key' } });
    expect(noToken.checks.find((c) => c.name === 'llm auth')).toMatchObject({ ok: false });
    // claude implementer with a codex fallback and no codex credential: provider auth fails before the run.
    const noCodex = await runPreflight(githubWatch({ provider: 'claude', fallbackProvider: 'codex' }), { ...base, env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' } });
    expect(noCodex.checks.find((c) => c.name === 'provider auth')).toMatchObject({ ok: false });
    // claude + openrouter share the claude CLI transport: rejected here, not per task inside the loop.
    const collide = await runPreflight(githubWatch({ provider: 'claude', fallbackProvider: 'openrouter' }), { ...base, env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', OPENROUTER_API_KEY: 'o' } });
    expect(collide.checks.find((c) => c.name === 'provider combo')).toMatchObject({ ok: false, reason: expect.stringContaining('Implementer fallback cannot mix') });
    const ok = await runPreflight(githubWatch({ provider: 'claude', fallbackProvider: 'codex' }), { ...base, env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', CODEX_API_KEY: 'c-key' } });
    expect(ok.checks.filter((c) => ['llm auth', 'provider auth', 'provider combo'].includes(c.name)).every((c) => c.ok)).toBe(true);
  });

  it('a --fallback-provider list (codex,cursor) is preflighted entry by entry, so watch starts with it', async () => {
    const base = { nodeVersion: '24.11.1', run: makeRunner() };
    const watch = githubWatch({ provider: 'claude', fallbackProvider: 'codex,cursor' as 'codex' });
    const ok = await runPreflight(watch, { ...base, env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', CODEX_API_KEY: 'c-key', CURSOR_API_KEY: 'cur' } });
    expect(ok.checks.filter((c) => ['llm auth', 'provider auth', 'provider combo'].includes(c.name)).every((c) => c.ok)).toBe(true);
    // Each entry needs its own credential: the missing cursor key fails provider auth, not "unknown provider".
    const noCursor = await runPreflight(watch, { ...base, env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', CODEX_API_KEY: 'c-key' } });
    expect(noCursor.checks.find((c) => c.name === 'provider auth')).toMatchObject({ ok: false, reason: expect.stringContaining('CURSOR_API_KEY') });
  });

  it('passes provider combo when codex implements and zai reviews (different transports)', async () => {
    const report = await runPreflight(
      githubWatch({ provider: 'codex', reviewProvider: 'zai' }),
      {
        env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', CODEX_API_KEY: 'c-key', ZAI_API_KEY: 'z-key' },
        nodeVersion: '24.11.1',
        run: makeRunner(),
      },
    );

    const comboCheck = report.checks.find((c) => c.name === 'provider combo');
    expect(comboCheck).toBeDefined();
    expect(comboCheck?.ok).toBe(true);
  });

  it('fails provider combo when zai is reviewer-only under --llm-proxy', async () => {
    const report = await runPreflight(
      githubWatch({ provider: 'codex', reviewProvider: 'zai', llmProxy: true }),
      {
        env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', CODEX_API_KEY: 'c-key', ZAI_API_KEY: 'z-key' },
        nodeVersion: '24.11.1',
        run: makeRunner(),
      },
    );

    expect(report.ok).toBe(false);
    const comboCheck = report.checks.find((c) => c.name === 'provider combo');
    expect(comboCheck).toBeDefined();
    expect(comboCheck?.ok).toBe(false);
    expect(comboCheck?.reason).toMatch(/needs "zai" as the implementer/);
  });

  it('passes codex auth on a well-formed CODEX_AUTH_JSON when codex is selected', async () => {
    const report = await runPreflight(githubDoctor({ reviewProvider: 'codex' }), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', CODEX_AUTH_JSON: JSON.stringify({ auth_mode: 'chatgpt', tokens: { refresh_token: 'rt' } }) },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });
    expect(report.checks.find((c) => c.name === 'codex auth')?.ok).toBe(true);
  });

  it('fails codex auth on a CODEX_AUTH_JSON missing tokens.refresh_token', async () => {
    const report = await runPreflight(githubDoctor({ reviewProvider: 'codex' }), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', CODEX_AUTH_JSON: '{"auth_mode":"chatgpt"}' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name === 'codex auth')?.ok).toBe(false);
  });

  it('skips codex auth when CODEX_AUTH_JSON is unset (API-key mode)', async () => {
    const report = await runPreflight(githubDoctor({ reviewProvider: 'codex' }), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', CODEX_API_KEY: 'c-key' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });
    expect(report.checks.find((c) => c.name === 'codex auth')).toBeUndefined();
  });

  it('fails pr-create setting when disabled, passes when enabled, skips when unreadable', async () => {
    const withApi = (canApprove: boolean): PreflightRunner => async (cmd, args, opts) =>
      cmd === 'gh' && args[0] === 'api'
        ? { stdout: JSON.stringify({ can_approve_pull_request_reviews: canApprove }) }
        : makeRunner()(cmd, args, opts);
    const env = { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' };

    const disabled = await runPreflight(githubDoctor(), { env, nodeVersion: '24.11.1', run: withApi(false) });
    expect(disabled.ok).toBe(false);
    expect(disabled.checks.find((c) => c.name === 'pr-create setting')?.ok).toBe(false);

    const enabled = await runPreflight(githubDoctor(), { env, nodeVersion: '24.11.1', run: withApi(true) });
    expect(enabled.checks.find((c) => c.name === 'pr-create setting')?.ok).toBe(true);

    // makeRunner throws on `gh api` -> runOk catches -> unreadable -> best-effort skip (no check pushed)
    const unreadable = await runPreflight(githubDoctor(), { env, nodeVersion: '24.11.1', run: makeRunner() });
    expect(unreadable.checks.find((c) => c.name === 'pr-create setting')).toBeUndefined();
  });

  describe('actions policy (pull_request_target on public repos)', () => {
    const env = { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' };
    const policy = (over: object = {}): object => ({
      state: 'active',
      workflow_paths: ['.github/workflows/taskcell-pr-review.yml', 'pr-review.yml', 'taskcell-revise.yml', 'revise.yml', 'taskcell-lessons.yml'],
      allowed_events: ['pull_request_target', 'workflow_dispatch', 'workflow_call'],
      ...over,
    });
    const go = async (isPrivate: boolean, policies: unknown, calls: string[] = [], repoPath = '/repo', extraEnv: Record<string, string> = {}) => {
      const base = makeRunner();
      const run: PreflightRunner = async (cmd, args, opts) => {
        if (cmd === 'gh' && args[0] === 'api') {
          calls.push(String(args[1]));
          if (args[1] === 'repos/owner/repo') return { stdout: JSON.stringify({ private: isPrivate }) };
          if (args[1] === 'user') return { stdout: 'maintainer\n' };
          if (args.includes('repos/owner/repo/actions/policies')) {
            if (policies === 'unreadable') throw new Error('HTTP 403');
            return { stdout: JSON.stringify(policies) };
          }
          throw new Error('unreadable');
        }
        return base(cmd, args, opts);
      };
      const report = await runPreflight(githubDoctor({ repoPath }), { env: { ...env, ...extraEnv }, nodeVersion: '24.11.1', run });
      return { check: report.checks.find((c) => c.name === 'actions policy'), report };
    };
    const warned = (c?: { ok: boolean; warn?: string }): boolean => c?.ok === true && c.warn?.includes('actions/policies') === true;

    it('passes on a public repo with an active policy', async () => {
      expect((await go(false, { policies: [policy()] })).check).toEqual({ name: 'actions policy', ok: true });
    });
    it('accepts a bare-array response and a policy covering only some callers', async () => {
      expect((await go(false, [policy({ workflow_paths: ['revise.yml'] })])).check).toEqual({ name: 'actions policy', ok: true });
    });
    it('treats a policy without workflow_paths as covering every workflow, and honours the enabled fallback', async () => {
      expect((await go(false, [{ enabled: true, allowed_events: ['pull_request_target'] }])).check?.reason).toBeUndefined();
      expect(warned((await go(false, [{ enabled: false, allowed_events: ['pull_request_target'] }])).check)).toBe(true);
    });
    it('warns (does not fail doctor) on a public repo without a covering policy', async () => {
      for (const policies of [
        [],
        [policy({ state: 'disabled' })],
        [policy({ allowed_events: ['workflow_dispatch'] })],
        [policy({ workflow_paths: ['taskcell-lessons.yml', 'other.yml'] })],
      ]) {
        const { check: c, report } = await go(false, { policies });
        expect(warned(c)).toBe(true);
        expect(report.ok).toBe(true);
      }
    });
    const withCallers = async (): Promise<string> => {
      const repo = await mkdtemp(join(tmpdir(), 'vg-policy-'));
      await mkdir(join(repo, '.github', 'workflows'), { recursive: true });
      for (const f of ['taskcell-pr-review.yml', 'taskcell-revise.yml']) await writeFile(join(repo, '.github', 'workflows', f), 'on: x\n');
      return repo;
    };
    it('warns when a policy covers only the reusable workflows, not the callers present', async () => {
      const repo = await withCallers();
      const only = policy({ workflow_paths: ['pr-review.yml', 'revise.yml'] });
      expect(warned((await go(false, [only], [], repo)).check)).toBe(true);
      expect(warned((await go(false, [policy()], [], repo)).check)).toBe(false);
    });
    it('matches globs in workflow_path.include', async () => {
      const repo = await withCallers();
      for (const include of [['*.yml'], ['.github/workflows/**'], ['.github/workflows/taskcell-*.yml']]) {
        const c = (await go(false, [policy({ workflow_paths: undefined, workflow_path: { include } })], [], repo)).check;
        expect(c).toEqual({ name: 'actions policy', ok: true });
      }
      expect(warned((await go(false, [policy({ workflow_paths: undefined, workflow_path: { include: ['other-*.yml'] } })], [], repo)).check)).toBe(true);
    });
    it('warns when allowed_actors omits the factory App bot (from TASKCELL_APP_SLUG) or the maintainer', async () => {
      const app = { TASKCELL_APP_SLUG: 'my-app' };
      expect((await go(false, [policy({ allowed_actors: ['maintainer', 'my-app[bot]'] })], [], '/repo', app)).check?.warn).toBeUndefined();
      for (const allowed_actors of [['maintainer', 'someone-app[bot]'], ['my-app[bot]'], ['maintainer', 'taskcell[bot]'], ['Maintainer', 'MY-APP[bot]']]) {
        const c = (await go(false, [policy({ allowed_actors })], [], '/repo', app)).check;
        expect(c?.warn?.includes('allowed_actors') ?? false).toBe(allowed_actors[0] !== 'Maintainer');
      }
      expect((await go(false, [policy({ allowed_actors: ['maintainer', 'someone-app[bot]'] })], [], '/repo', app)).check?.warn).toContain('my-app[bot]');
    });
    it('requires only the maintainer when no valid App slug is configured', async () => {
      for (const extra of [{}, { TASKCELL_APP_SLUG: 'Bad_Slug' }]) {
        expect((await go(false, [policy({ allowed_actors: ['maintainer'] })], [], '/repo', extra)).check?.warn).toBeUndefined();
        expect((await go(false, [policy({ allowed_actors: ['someone'] })], [], '/repo', extra)).check?.warn).toContain('without maintainer:');
      }
    });
    it('treats null optional fields as unset', async () => {
      const c = (await go(false, [policy({ workflow_paths: null, workflow_path: { include: null }, state: null, enabled: true, allowed_actors: null })])).check;
      expect(c).toEqual({ name: 'actions policy', ok: true });
    });
    it('skips as unreadable on an unknown shape or a malformed entry', async () => {
      for (const policies of [{ foo: 1 }, 'x', [null], [policy({ workflow_paths: [3] })], [policy({ allowed_events: 'pull_request_target' })]]) {
        const c = (await go(false, policies)).check;
        expect(c?.reason).toContain('unreadable');
        expect(c?.warn).toBeUndefined();
      }
    });
    it('reads every slurped page and prints the warning as a separate warn: line', async () => {
      expect((await go(false, [{ policies: [] }, { policies: [policy()] }])).check?.warn).toBeUndefined();
      const { report } = await go(false, []);
      const lines = formatPreflightReport(report);
      expect(lines).toContain('preflight: actions policy ok');
      expect(lines.some((l) => l.startsWith('warn: no active Actions policy'))).toBe(true);
    });
    it('skips a private repo without reading policies', async () => {
      const calls: string[] = [];
      const { check: c } = await go(true, [], calls);
      expect(c?.ok).toBe(true);
      expect(c?.reason).toContain('skipped');
      expect(calls).not.toContain('repos/owner/repo/actions/policies');
    });
    it('skips when the policies endpoint is unreadable', async () => {
      const { check: c, report } = await go(false, 'unreadable');
      expect(c?.ok).toBe(true);
      expect(c?.reason).toContain('skipped');
      expect(report.ok).toBe(true);
    });
  });

  it.each([
    ['doctor', githubDoctor({ specOnly: true })],
    ['watch', githubWatch({ specLabel: 'ready for spec', agentLabel: 'ready for agent', needsInfoLabel: 'needs info', specOnly: true })],
  ] as const)('spec-only github loop-v1 %s skips the pr-create setting and the agent-pass labels', async (_kind, command) => {
    const calls: string[] = [];
    const base = makeRunner(['vanguard', 'ready for spec', 'ready for agent', 'needs info', GITHUB_SPEC_CLAIMED_LABEL]);
    const run: PreflightRunner = async (cmd, args, opts) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      return cmd === 'gh' && args[0] === 'api'
        ? { stdout: JSON.stringify({ can_approve_pull_request_reviews: false }) }
        : await base(cmd, args, opts);
    };
    const report = await runPreflight(command, {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
      nodeVersion: '24.11.1',
      run,
    });

    expect(report.ok).toBe(true);
    expect(formatPreflightReport(report)).toContain('preflight: github auth ok');
    expect(formatPreflightReport(report)).toContain('preflight: github labels ok');
    expect(calls.some((c) => c.startsWith('gh api'))).toBe(false);
  });

  const linearLoop = { source: 'linear', repoPath: '/repo', label: 'vanguard', skillsDir: '/skills', specState: 'triage', specStateName: 'Spec', needsInfoState: 'Needs Info', specOnly: true } as const;
  it.each([
    ['doctor', { kind: 'doctor', ...linearLoop }],
    ['watch', { kind: 'watch', ...linearLoop, concurrency: 1, intervalMs: 60000, once: true, egress: false }],
  ] as const)('spec-only linear loop-v1 %s skips the publish auth checks for the origin host', async (_kind, command) => {
    const calls: string[] = [];
    const run: PreflightRunner = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      if (cmd === 'git' && args[0] === 'remote') return { stdout: 'https://gitlab.com/' };
      if (cmd === 'gh' || cmd === 'glab') throw new Error('not logged in');
      if (cmd === 'docker' && args[0] === 'run') return { stdout: '2.1.335 (Claude Code)' };
      return { stdout: '' };
    };
    const report = await runPreflight(command, { env: { CLAUDE_CODE_OAUTH_TOKEN: 'token', LINEAR_API_KEY: 'lin' }, nodeVersion: '24.11.1', run });

    expect(report.ok).toBe(true);
    expect(formatPreflightReport(report)).toContain('preflight: linear api ok');
    expect(formatPreflightReport(report)).toContain('preflight: linear skills ok');
    expect(report.checks.some((c) => c.name === 'github auth' || c.name === 'gitlab auth' || c.name === 'gitlab project')).toBe(false);
    expect(calls.some((c) => c.startsWith('gh') || c.startsWith('glab'))).toBe(false);
  });
});


describe('runPreflight with S6 custom providers', () => {
  async function repoWithCustoms(): Promise<string> {
    const repo = await mkdtemp(join(tmpdir(), 'vg-preflight-'));
    await mkdir(join(repo, '.vanguard'), { recursive: true });
    await writeFile(
      join(repo, '.vanguard', 'app.json'),
      JSON.stringify({ customProviders: [{ name: 'my-proxy', baseUrl: 'https://llm.example.com/api', keyEnv: 'MY_PROXY_API_KEY' }] }),
    );
    return repo;
  }

  it('llm auth follows the custom keyEnv, not the Anthropic credential', async () => {
    const repoPath = await repoWithCustoms();
    const withKey = await runPreflight(githubDoctor({ repoPath, provider: 'my-proxy' }), {
      env: { GH_TOKEN: 'gh', MY_PROXY_API_KEY: 'sk' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });
    expect(withKey.checks.find((c) => c.name === 'llm auth')).toMatchObject({ ok: true });

    // an Anthropic token does NOT satisfy a custom's key requirement
    const wrongKey = await runPreflight(githubDoctor({ repoPath, provider: 'my-proxy' }), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'tok' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });
    expect(wrongKey.checks.find((c) => c.name === 'llm auth')).toMatchObject({ ok: false });
  });

  it('a keyless custom provider needs no llm credential', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'vg-preflight-'));
    await mkdir(join(repo, '.vanguard'), { recursive: true });
    await writeFile(join(repo, '.vanguard', 'app.json'), JSON.stringify({ customProviders: [{ name: 'open-proxy', baseUrl: 'https://llm.example.com/api' }] }));
    const report = await runPreflight(githubDoctor({ repoPath: repo, provider: 'open-proxy' }), {
      env: { GH_TOKEN: 'gh' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });
    expect(report.checks.find((c) => c.name === 'llm auth')).toMatchObject({ ok: true });
  });

  it('generalization fixes the stale zai literal: openrouter llm auth honors OPENROUTER_API_KEY', async () => {
    const report = await runPreflight(githubDoctor({ provider: 'openrouter' }), {
      env: { GH_TOKEN: 'gh', OPENROUTER_API_KEY: 'or-key' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });
    expect(report.checks.find((c) => c.name === 'llm auth')).toMatchObject({ ok: true });
  });

  it('provider combo reports the direct-only failure for a custom under --llm-proxy', async () => {
    const repoPath = await repoWithCustoms();
    const report = await runPreflight(githubDoctor({ repoPath, provider: 'my-proxy', llmProxy: true }), {
      env: { GH_TOKEN: 'gh', MY_PROXY_API_KEY: 'sk' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });
    const combo = report.checks.find((c) => c.name === 'provider combo');
    expect(combo).toMatchObject({ ok: false });
    expect(combo?.reason).toMatch(/direct-mode only/);
  });

  it('an unknown provider name fails checks instead of crashing preflight', async () => {
    const repoPath = await repoWithCustoms();
    const report = await runPreflight(githubDoctor({ repoPath, provider: 'bogus' }), {
      env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'tok' },
      nodeVersion: '24.11.1',
      run: makeRunner(),
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name === 'provider combo')).toMatchObject({ ok: false });
  });
});

describe('runPreflight approver checks', () => {
  it('only doctor runs them, so an unreadable approver policy never stops watch', async () => {
    const repoPath = await mkdtemp(join(tmpdir(), 'vg-pf-approver-'));
    await mkdir(join(repoPath, '.github', 'workflows'), { recursive: true });
    await writeFile(join(repoPath, '.github', 'workflows', 'taskcell-approver.yml'), 'name: x\n');
    const opts = { env: { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' }, nodeVersion: '24.11.1', run: makeRunner() };
    const doctor = await runPreflight(githubDoctor({ repoPath }), opts);
    expect(doctor.checks.find((c) => c.name === 'approver policy')).toMatchObject({ ok: false });
    const watch = await runPreflight(githubWatch({ repoPath }), opts);
    expect(watch.checks.some((c) => c.name.startsWith('approver'))).toBe(false);
  });
});

describe('jira doctor', () => {
  const jiraDoctor = (): DoctorCommand => ({ kind: 'doctor', source: 'jira', repoPath: '/repo', label: 'ready for agent', triggerStateName: 'Ready', claimedState: 'In Progress', reviewState: 'In Review' });
  const env = { GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'tok', JIRA_SITE_URL: 'https://acme.atlassian.net', JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: 'secret-token', JIRA_PROJECT: 'ENG' };
  const jiraRequest = (statuses: string[]) => async (_m: string, path: string): Promise<unknown> =>
    path.endsWith('/statuses') ? [{ statuses: statuses.map((name) => ({ name })) }] : {};

  it('checks site, credentials, project, trigger status and transitions from the CLI flags', async () => {
    const report = await runPreflight(jiraDoctor(), { env, nodeVersion: '24.11.1', run: makeRunner(), jiraRequest: jiraRequest(['Ready', 'In Progress', 'In Review']) as never });
    const names = report.checks.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['jira site url', 'jira credentials', 'jira project access', 'jira trigger status', 'jira trigger label', 'jira transitions']));
    expect(report.checks.filter((c) => c.name.startsWith('jira')).every((c) => c.ok)).toBe(true);
  });

  it('passes without JIRA_PROJECT (optional): no project-scoped check fails and watch is not refused', async () => {
    const { JIRA_PROJECT: _omit, ...noProject } = env;
    const report = await runPreflight(jiraDoctor(), { env: noProject, nodeVersion: '24.11.1', run: makeRunner(), jiraRequest: jiraRequest([]) as never });
    const jira = report.checks.filter((c) => c.name.startsWith('jira'));
    expect(jira.map((c) => c.name)).toEqual(['jira site url', 'jira credentials', 'jira trigger label']);
    expect(jira.every((c) => c.ok)).toBe(true);
  });

  it('checks the trigger label in the form watch stores it (spaces as hyphens)', async () => {
    const jqls: string[] = [];
    const request = async (_m: string, path: string, body?: unknown): Promise<unknown> => {
      if (path === '/rest/api/3/search/jql') jqls.push((body as { jql: string }).jql);
      return path.endsWith('/statuses') ? [{ statuses: ['Ready', 'In Progress', 'In Review'].map((name) => ({ name })) }] : {};
    };
    await runPreflight(jiraDoctor(), { env, nodeVersion: '24.11.1', run: makeRunner(), jiraRequest: request as never });
    expect(jqls).toEqual(['project = "ENG" AND labels = "ready-for-agent"']);
  });

  it('fails when a transition target is not in the workflow', async () => {
    const report = await runPreflight(jiraDoctor(), { env, nodeVersion: '24.11.1', run: makeRunner(), jiraRequest: jiraRequest(['Ready', 'In Progress']) as never });
    expect(report.checks.find((c) => c.name === 'jira transitions')).toMatchObject({ ok: false });
    expect(report.ok).toBe(false);
  });
});
