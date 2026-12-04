import { describe, it, expect } from 'vitest';
import { doctorCommand } from './doctor.js';
import { CliUsageError } from '../core/errors.js';
import { GITHUB_CLAIMED_LABEL, GITHUB_REVIEW_LABEL, GITHUB_SPEC_CLAIMED_LABEL } from '../github-labels.js';
import type { Command } from './args.js';
import type { PreflightRunner } from './preflight.js';

type DoctorCommand = Extract<Command, { kind: 'doctor' }>;

const cmd: DoctorCommand = {
  kind: 'doctor',
  source: 'github',
  repoPath: '/repo',
  repoSlug: 'owner/repo',
  specLabel: 'ready for spec',
  agentLabel: 'ready for agent',
  needsInfoLabel: 'needs info',
};

function selfHealingRunner(): { run: PreflightRunner; calls: string[] } {
  const calls: string[] = [];
  let version = '2.1.165';
  const run: PreflightRunner = async (name, args) => {
    calls.push(`${name} ${args.join(' ')}`);
    if (name === 'docker' && args[0] === 'create' && args.includes('sh')) {
      version = '2.1.326';
      return { stdout: '' };
    }
    if (name === 'docker' && args[0] === 'run') return { stdout: `${version} (Claude Code)` };
    if (name === 'docker' && args[0] === 'image' && args.includes('{{.Config.User}}')) return { stdout: 'agent\n' };
    if (name === 'docker' && args[0] === 'image' && args.includes('{{.Config.WorkingDir}}')) return { stdout: '/workspace\n' };
    return runner(name, args, { cwd: '/repo' });
  };
  return { run, calls };
}

const runner: PreflightRunner = async (name, args) => {
  if (name === 'git' && args[0] === 'rev-parse') return { stdout: '/repo' };
  if (name === 'git' && args[0] === 'remote') return { stdout: 'https://github.com/owner/repo.git' };
  if (name === 'docker' && args[0] === 'run') return { stdout: '2.1.326 (Claude Code)' };
  if (name === 'docker') return { stdout: '' };
  if (name === 'gh' && args[0] === 'label') {
    return {
      stdout: JSON.stringify(
        ['ready for spec', 'ready for agent', 'needs info', GITHUB_SPEC_CLAIMED_LABEL, GITHUB_CLAIMED_LABEL, GITHUB_REVIEW_LABEL].map((label) => ({ name: label })),
      ),
    };
  }
  return { stdout: '' };
};

/** Docker stub: image codex/claude versions from the labelled `sh -c` probe, plus preflight's own calls. */
function versionRunner(codex: string, installs: string[], install: 'ok' | 'fail' | 'noop' = 'ok'): PreflightRunner {
  let codexNow = codex;
  return async (name, args, o) => {
    if (name === 'docker' && args[0] === 'run' && args.includes('sh')) return { stdout: `claude 2.1.326\ncodex ${codexNow}\nagent \n` };
    if (name === 'docker' && args[0] === 'create' && args.includes('sh')) {
      installs.push(args.at(-1) ?? '');
      if (install === 'fail') throw new Error('npm down');
      if (install === 'ok') codexNow = '0.169.0';
      return { stdout: '' };
    }
    return runner(name, args, o);
  };
}

describe('doctorCommand cli versions', () => {
  const base = { env: { TASKCELL_CLI_VERSION_CHECK: 'off', GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token', CODEX_API_KEY: 'k' }, nodeVersion: '24.11.1' };
  const fix: DoctorCommand = { ...cmd, fix: true, provider: 'codex' };

  it('prints installed vs latest from the lookup', async () => {
    const logs: string[] = [];
    await doctorCommand(cmd, {
      ...base,
      run: runner,
      log: (l) => logs.push(l),
      cliVersions: async () => ({ enabled: true, clis: [{ name: 'codex', installed: '0.100.0', latest: '0.169.0', changelog: 'https://x', outdated: true, updatable: true }] }),
    });
    expect(logs).toContain('cli versions: codex installed 0.100.0, latest 0.169.0 — newer available (https://x)');
    // The preflight report comes first: the version check must not delay it.
    expect(logs.findIndex((l) => l.startsWith('preflight:'))).toBeLessThan(logs.findIndex((l) => l.startsWith('cli versions:')));
  });

  it('passes the image, runner and env through to the version check', async () => {
    const seen: unknown[] = [];
    await doctorCommand(cmd, { ...base, run: runner, log: () => undefined, cliVersions: async (o) => (seen.push(o), { enabled: false, clis: [] }) });
    expect(seen).toEqual([{ cwd: '/repo', run: runner, env: base.env }]);
  });

  it('--fix rebuilds an old codex, even with the version check off', async () => {
    const installs: string[] = [];
    const logs: string[] = [];
    await doctorCommand(fix, { ...base, run: versionRunner('0.100.0', installs), log: (l) => logs.push(l) });
    expect(installs).toHaveLength(1);
    expect(installs[0]).toContain('npm ci --prefix /opt/cli/codex');
    expect(logs).toContain('doctor --fix: installing codex 0.169.0 into the sandbox image');
  });

  it('--fix leaves a current codex alone', async () => {
    const installs: string[] = [];
    await doctorCommand(fix, { ...base, run: versionRunner('0.169.0', installs), log: () => undefined, cliVersions: async () => ({ enabled: false, clis: [] }) });
    expect(installs).toEqual([]);
  });

  it('--fix leaves codex alone when no stage uses it', async () => {
    const installs: string[] = [];
    await doctorCommand({ ...cmd, fix: true }, { ...base, run: versionRunner('0.100.0', installs), log: () => undefined });
    expect(installs).toEqual([]);
  });

  it('a failed codex install prints the preflight report, then fails', async () => {
    const logs: string[] = [];
    await expect(doctorCommand(fix, { ...base, run: versionRunner('0.100.0', [], 'fail'), log: (l) => logs.push(l) })).rejects.toSatisfy((e: unknown) => e instanceof CliUsageError && e.message.includes('codex install failed'));
    expect(logs.some((l) => l.includes('codex install failed: npm down'))).toBe(true);
    expect(logs).toContain('preflight: llm auth ok');
  });

  it('fails when the image still has the old codex after the install', async () => {
    const logs: string[] = [];
    await expect(doctorCommand(fix, { ...base, run: versionRunner('0.100.0', [], 'noop'), log: (l) => logs.push(l) })).rejects.toThrow('codex install failed');
    expect(logs).toContain('doctor --fix: codex install failed: image still has codex 0.100.0');
  });
});

describe('doctorCommand', () => {
  it('prints preflight lines when checks pass', async () => {
    const logs: string[] = [];

    await doctorCommand(cmd, {
      env: { TASKCELL_CLI_VERSION_CHECK: 'off', GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
      nodeVersion: '24.11.1',
      run: runner,
      log: (line) => logs.push(line),
    });

    expect(logs).toContain('preflight: llm auth ok');
    expect(logs).toContain('preflight: github labels ok');
  });

  it('throws after printing failures when a check fails', async () => {
    const logs: string[] = [];

    await expect(
      doctorCommand(cmd, {
        env: { TASKCELL_CLI_VERSION_CHECK: 'off', GH_TOKEN: 'gh' },
        nodeVersion: '24.11.1',
        run: runner,
        log: (line) => logs.push(line),
      }),
    ).rejects.toSatisfy((e: unknown) => e instanceof CliUsageError && e.message.includes('preflight failed'));

    expect(logs).toContain('preflight: llm auth missing -> stop before claim');
  });

  it('surfaces provider auth failure line when codex key is missing', async () => {
    const logs: string[] = [];
    const codexCmd: DoctorCommand = { ...cmd, provider: 'codex' };

    await expect(
      doctorCommand(codexCmd, {
        env: { TASKCELL_CLI_VERSION_CHECK: 'off', GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
        nodeVersion: '24.11.1',
        run: runner,
        log: (line) => logs.push(line),
      }),
    ).rejects.toThrow('preflight failed');

    expect(logs).toContain(
      'preflight: provider auth Provider "codex" needs CODEX_API_KEY or OPENAI_API_KEY in the environment. -> stop before claim',
    );
  });
});

describe('doctorCommand --fix', () => {
  it('refreshes a stale sandbox CLI, then re-runs the checks and passes', async () => {
    const { run, calls } = selfHealingRunner();
    const lines: string[] = [];

    await doctorCommand(
      { ...cmd, fix: true },
      { env: { TASKCELL_CLI_VERSION_CHECK: 'off', GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' }, nodeVersion: '24.11.1', run, log: (l) => lines.push(l) },
    );

    expect(calls.some((c) => c.includes('npm ci --prefix /opt/cli/claude'))).toBe(true);
    // USER/WorkingDir are restored from the original image, never hardcoded — a commit without them
    // bakes root into the image and the new CLI then refuses to start.
    expect(calls.some((c) => c.startsWith('docker commit') && c.includes('USER '))).toBe(true);
    expect(lines).toContain('preflight: sandbox claude cli ok');
  });

  it('leaves a stale image alone without --fix', async () => {
    const { run, calls } = selfHealingRunner();

    await expect(
      doctorCommand(cmd, {
        env: { TASKCELL_CLI_VERSION_CHECK: 'off', GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' },
        nodeVersion: '24.11.1',
        run,
        log: () => undefined,
      }),
    ).rejects.toThrow('preflight failed');

    expect(calls.some((c) => c.includes('npm ci'))).toBe(false);
  });
});

describe('doctorCommand ruleFiles', () => {
  const base = { env: { TASKCELL_CLI_VERSION_CHECK: 'off', GH_TOKEN: 'gh', CLAUDE_CODE_OAUTH_TOKEN: 'token' }, nodeVersion: '24.11.1' };

  async function logsFor(repoPath: string, config?: string): Promise<string[]> {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = repoPath === '' ? await mkdtemp(join(tmpdir(), 'vg-doctor-')) : repoPath;
    if (config !== undefined) {
      await mkdir(join(dir, '.taskcell'), { recursive: true });
      await writeFile(join(dir, '.taskcell', 'gate-config.json'), config);
    }
    const logs: string[] = [];
    await doctorCommand({ ...cmd, repoPath: dir }, { ...base, run: runner, log: (l) => logs.push(l), cliVersions: async () => ({ enabled: false, clis: [] }) });
    return logs;
  }

  it('warns when ruleFiles is unset', async () => {
    expect((await logsFor('')).some((l) => l.includes('does not set "ruleFiles"'))).toBe(true);
    expect((await logsFor('', '{"extraGlobs":[]}')).some((l) => l.includes('does not set "ruleFiles"'))).toBe(true);
  });

  it('says it checked the local copy and lists every rule path', async () => {
    const warning = (await logsFor('')).find((l) => l.includes('does not set "ruleFiles"')) ?? '';
    expect(warning).toContain('local checkout copy');
    expect(warning).toContain('.github/vanguard-skills/');
    const { readFile } = await import('node:fs/promises');
    expect(await readFile('docs/skills.md', 'utf8')).toContain('.github/vanguard-skills/**');
  });

  it('gives an unparseable or symlinked gate-config.json its own message', async () => {
    const invalid = (await logsFor('', '{ nope')).find((l) => l.includes('gate-config.json')) ?? '';
    expect(invalid).toContain('not valid JSON');
    expect(invalid).not.toContain('does not set');
    const { mkdtemp, mkdir, writeFile, symlink } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'vg-doctor-'));
    await mkdir(join(dir, '.taskcell'), { recursive: true });
    await writeFile(join(dir, 'real.json'), '{"ruleFiles":"drop"}');
    await symlink(join(dir, 'real.json'), join(dir, '.taskcell', 'gate-config.json'));
    const linked = (await logsFor(dir)).find((l) => l.includes('gate-config.json')) ?? '';
    expect(linked).toContain('could not read');
    expect(linked).not.toContain('does not set');
  });

  it('stays quiet when ruleFiles is set', async () => {
    expect((await logsFor('', '{"ruleFiles":"drop"}')).some((l) => l.includes('"ruleFiles"'))).toBe(false);
    expect((await logsFor('', '{"ruleFiles":"disclose"}')).some((l) => l.includes('"ruleFiles"'))).toBe(false);
  });
});
