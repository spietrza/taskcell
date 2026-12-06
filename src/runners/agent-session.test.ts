import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as taskcell from '../core/taskcell.js';
import { CodexProvider } from '../agents/codex.js';
import { openAgentSession, buildSessionSandbox, runCredentialContext } from './agent-session.js';
import { UsageCapError, recordUtilization, resetUtilization } from '../core/usage-cap.js';
import * as registry from '../agents/registry.js';
import { forgetInjectedSecretValue, injectedSecretValues, registerInjectedSecretValue } from '../core/secret-scan.js';
import { buildTrace } from '../core/run-trace.js';
import type { DockerSandboxProvider } from '../sandbox/docker.js';
import type { IsolatedSandboxProvider } from '../sandbox/provider.js';
import type { AgentProvider } from '../agents/provider.js';

const agent = { name: 'claude' } as unknown as AgentProvider;
const injected = { agent, secrets: {}, proxySecrets: {}, injectAnthropicAuth: true };
const fakeSandbox = {} as IsolatedSandboxProvider;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetUtilization();
});

describe('usage cap', () => {
  it('refuses to open a session when the provider is at the cap', async () => {
    vi.stubEnv('TASKCELL_USAGE_CAP_PCT', '80');
    recordUtilization('claude', { pct: 95, resetsAt: new Date(Date.now() + 3_600_000) } as never);
    await expect(openAgentSession({ choice: {}, repoPath: '/x', agents: injected, sandbox: fakeSandbox })).rejects.toBeInstanceOf(UsageCapError);
  });

  it("usageCap 'stages' leaves the check to runStages (a fallback can take over)", async () => {
    vi.stubEnv('TASKCELL_USAGE_CAP_PCT', '80');
    recordUtilization('claude', { pct: 95, resetsAt: new Date(Date.now() + 3_600_000) } as never);
    const s = await openAgentSession({ choice: {}, repoPath: '/x', agents: injected, sandbox: fakeSandbox, usageCap: 'stages' });
    await s.close();
  });

  it('opens when no cap is set', async () => {
    const s = await openAgentSession({ choice: {}, repoPath: '/x', agents: injected, sandbox: fakeSandbox });
    expect(s.agents.agent).toBe(agent);
    await s.close();
  });
});

describe('explicit auth masking', () => {
  // A runner-supplied credential that is never in process.env, with a prefix the OpenAI-key pattern matches.
  const token = 'sk-Zq3xT9pLm2Vb7NcR4hKd8WfY:opaqueSuffix9xQ';
  const traceOf = (): string => {
    const use = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r', name: 'Read', input: { file_path: `/repo/${token}/a.ts` } }] } });
    const done = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r' }] } });
    return JSON.stringify(buildTrace([{ ts: 10, line: use }, { ts: 20, line: done }], 0, injectedSecretValues()));
  };

  it('masks an explicit AgentAuth value in trace labels while the session is open, and releases it on close', async () => {
    const a = await openAgentSession({ choice: {}, repoPath: '/x', agents: injected, sandbox: fakeSandbox, auth: { mode: 'api', apiKey: token } });
    const b = await openAgentSession({ choice: {}, repoPath: '/x', agents: injected, sandbox: fakeSandbox, auth: { mode: 'api', apiKey: token } });
    expect(injectedSecretValues()).toContain(token);
    const trace = traceOf();
    expect(trace).not.toContain('opaqueSuffix9xQ');
    expect(trace).not.toContain('Zq3xT9pLm2');
    await a.close();
    expect(injectedSecretValues()).toContain(token); // b still holds it
    await b.close();
    expect(injectedSecretValues()).not.toContain(token);
  });
});

describe('explicit auth beside an outer registration', () => {
  it('a session closing does not unmask a value another owner registered, nor the reverse', async () => {
    const token = 'sk-Pw8Lq2Zt6Rk4Nm9Xv3Bc7Hd5:outerOwnerValue';
    registerInjectedSecretValue(token); // e.g. the sidecar's run-long registration
    const s = await openAgentSession({ choice: {}, repoPath: '/x', agents: injected, sandbox: fakeSandbox, auth: { mode: 'api', apiKey: token } });
    await s.close();
    expect(injectedSecretValues()).toContain(token);
    const s2 = await openAgentSession({ choice: {}, repoPath: '/x', agents: injected, sandbox: fakeSandbox, auth: { mode: 'api', apiKey: token } });
    forgetInjectedSecretValue(token); // the outer owner releases first
    expect(injectedSecretValues()).toContain(token);
    await s2.close();
    expect(injectedSecretValues()).not.toContain(token);
  });
});

describe('credential source', () => {
  it('selects agents from the run credential env, not process.env', async () => {
    const providerEnv = { ANTHROPIC_API_KEY: 'run-key' };
    const spy = vi.spyOn(registry, 'selectAgents').mockReturnValue(injected);
    const s = await openAgentSession({ choice: { providerEnv, credentialSource: 'instance' }, repoPath: '/x', sandbox: fakeSandbox });
    expect(spy).toHaveBeenLastCalledWith(expect.anything(), providerEnv, { proxyMode: false });
    expect(s.credentials.env).toBe(providerEnv);
    expect(s.credentials.source).toBe('instance');
    await s.close();
  });

  it('defaults to process.env and passes proxyMode through', async () => {
    const spy = vi.spyOn(registry, 'selectAgents').mockReturnValue(injected);
    const s = await openAgentSession({ choice: {}, repoPath: '/x', sandbox: fakeSandbox, sandboxContext: { proxyMode: true } });
    expect(spy).toHaveBeenLastCalledWith(expect.anything(), process.env, { proxyMode: true });
    await s.close();
  });

  it('masks both the run env and the host env', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'host-secret-key-value');
    const ctx = runCredentialContext({ providerEnv: { ANTHROPIC_API_KEY: 'run-secret-key-value' } });
    expect(ctx.secretValues()).toEqual(expect.arrayContaining(['host-secret-key-value', 'run-secret-key-value']));
  });
});

describe('teardown', () => {
  const ctxFor = (destroy: () => Promise<void>): never => ({ sandbox: { destroy }, log: { warn: vi.fn() }, wm: { isDirty: async () => true }, worktreePath: '/w' }) as never;

  it('close disposes the prepared context once and is idempotent', async () => {
    const destroy = vi.fn(async () => {});
    const core = await import('../core/taskcell.js');
    vi.spyOn(core, 'prepareContext').mockResolvedValue(ctxFor(destroy));
    const s = await openAgentSession({ choice: {}, repoPath: '/x', agents: injected, sandbox: fakeSandbox });
    await s.prepare({ taskId: 't', localRepoPath: '/x', baseBranch: 'main', start: 'base' });
    await s.close();
    expect(destroy).toHaveBeenCalledTimes(1);
    await s.close();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('prepare is single-use: a second call throws instead of leaking the first context', async () => {
    const core = await import('../core/taskcell.js');
    vi.spyOn(core, 'prepareContext').mockResolvedValue(ctxFor(vi.fn(async () => {})));
    const s = await openAgentSession({ choice: {}, repoPath: '/x', agents: injected, sandbox: fakeSandbox });
    const input = { taskId: 't', localRepoPath: '/x', baseBranch: 'main', start: 'base' } as const;
    await s.prepare(input);
    await expect(s.prepare(input)).rejects.toThrow();
    await s.close();
  });

  it('close without a prepared context does not throw', async () => {
    const s = await openAgentSession({ choice: {}, repoPath: '/x', agents: injected, sandbox: fakeSandbox });
    await expect(s.close()).resolves.toBeUndefined();
  });
});

describe('sandbox', () => {
  beforeEach(() => {
    vi.stubEnv('TASKCELL_SANDBOX_READONLY', undefined);
    vi.stubEnv('TASKCELL_SANDBOX_MEMORY_MB', undefined);
    vi.stubEnv('TASKCELL_PNPM_STORE', undefined);
  });
  const runArgs = (opts: Partial<Parameters<typeof buildSessionSandbox>[0]>): string[] =>
    (buildSessionSandbox({ repoPath: '/nowhere', ...opts }, {}, {}, false) as DockerSandboxProvider).buildRunArgs();

  it('read-only rootfs stays opt-in with an enclave network', () => {
    expect(runArgs({ sandboxContext: { network: 'vg-egr-1', proxyMode: false } })).not.toContain('--read-only');
    vi.stubEnv('TASKCELL_SANDBOX_READONLY', '1');
    expect(runArgs({ sandboxContext: { network: 'vg-egr-1', proxyMode: false } })).toContain('--read-only');
  });

  it('mounts the pnpm store only when asked', () => {
    expect(runArgs({}).join(' ')).not.toMatch(/pnpm/i);
    expect(runArgs({ pnpmStore: true }).join(' ')).toMatch(/pnpm/i);
  });
});

describe('direct-mode Codex write-back', () => {
  const codexAgents = { ...injected, secrets: { CODEX_AUTH_JSON: '{}' } };
  const homes = new WeakMap<object, string>();
  // The fake sandbox runs the write-back read through a real `sh` the way docker.ts runs a `loginShell: false` exec:
  // $HOME swapped for a gate directory (which here holds a stale decoy auth.json), while Codex ran in the login
  // $HOME, whose .codex/auth.json holds `file`. A Codex launch (the `codex exec` command) exits `codexExit` with no parseable output.
  const sandboxWith = (file: string, codexExit = 0, env: NodeJS.ProcessEnv = {}): IsolatedSandboxProvider => {
    const root = mkdtempSync(join(tmpdir(), 'codex-wb-'));
    const [home, gate] = [join(root, 'home agent'), join(root, 'gate')];
    mkdirSync(join(home, '.codex'), { recursive: true });
    mkdirSync(join(gate, '.codex'), { recursive: true });
    if (file !== '') writeFileSync(join(home, '.codex', 'auth.json'), file);
    writeFileSync(join(gate, '.codex', 'auth.json'), '{"stale":1}');
    const sandbox = {
      exec: vi.fn(async (cmd: string, opts?: { loginShell?: boolean }) => {
        if (cmd.startsWith('codex ')) return { exitCode: codexExit, stdout: '', stderr: 'boom' };
        if (opts?.loginShell !== false) return { exitCode: 0, stdout: '', stderr: '' };
        const res = spawnSync('sh', ['-c', cmd], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: gate, ...env } });
        return { exitCode: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
      }),
    } as unknown as IsolatedSandboxProvider;
    homes.set(sandbox, home);
    return sandbox;
  };
  const launchCodex = async (sandbox: IsolatedSandboxProvider): Promise<void> => {
    await new CodexProvider().run({ prompt: 'p', sandbox, workdir: '/w', home: '/h' }).next().catch(() => undefined);
  };
  const run = async (opts: { sandbox: IsolatedSandboxProvider; agents?: typeof injected; prepare?: boolean; launch?: boolean }): Promise<ReturnType<typeof vi.fn>> => {
    vi.spyOn(taskcell, 'prepareContext').mockResolvedValue({ home: homes.get(opts.sandbox) } as never);
    vi.spyOn(taskcell, 'disposeContext').mockResolvedValue(undefined as never);
    const writeBack = vi.fn(async () => {});
    const s = await openAgentSession({ choice: { codexWriteBack: writeBack }, repoPath: '/x', agents: opts.agents ?? codexAgents, sandbox: opts.sandbox, usageCap: 'stages' });
    if (opts.prepare !== false) await s.prepare({} as never);
    if (opts.launch !== false) await launchCodex(opts.sandbox);
    await s.close();
    return writeBack;
  };

  it('hands the run auth.json to the write-back on close', async () => {
    expect(await run({ sandbox: sandboxWith('{"a":1}') })).toHaveBeenCalledWith('{"a":1}');
  });
  it('honours an explicit CODEX_HOME over the login home', async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'codex-home-'));
    writeFileSync(join(codexHome, 'auth.json'), '{"b":2}');
    expect(await run({ sandbox: sandboxWith('{"a":1}', 0, { CODEX_HOME: codexHome }) })).toHaveBeenCalledWith('{"b":2}');
  });
  it('still hands it back when the Codex run itself failed', async () => {
    const sandbox = sandboxWith('{"a":1}', 1);
    await expect(new CodexProvider().run({ prompt: 'p', sandbox, workdir: '/w', home: '/h' }).next()).rejects.toThrow(/Agent/);
    expect(await run({ sandbox: sandboxWith('{"a":1}', 1) })).toHaveBeenCalledWith('{"a":1}');
  });
  it('does nothing when Codex was never launched, even if an auth file exists', async () => {
    const sandbox = sandboxWith('{"a":1}');
    expect(await run({ sandbox, launch: false })).not.toHaveBeenCalled();
  });
  it('does nothing when the session never prepared', async () => {
    expect(await run({ sandbox: sandboxWith('{"a":1}'), prepare: false })).not.toHaveBeenCalled();
  });
  it('does nothing without an auth file, and says so in one secret-free line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await run({ sandbox: sandboxWith('') })).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('taskcell: Codex login not written back: the run left no readable auth.json.');
  });
  it('a second Codex stage keeps the auth.json the first one refreshed, and close hands that file back', async () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-2stage-'));
    const file = join(home, '.codex', 'auth.json');
    const setups: string[] = [];
    // Login-shell commands (CODEX_SETUP) run in a real `sh` with the run's original credential in the env; the
    // first `codex exec` refreshes the file the way Codex does, the second leaves it alone.
    let launches = 0;
    const sandbox = {
      exec: vi.fn(async (cmd: string, opts?: { loginShell?: boolean }) => {
        if (cmd.startsWith('codex ')) {
          if (launches++ === 0) writeFileSync(file, '{"refreshed":1}');
          return { exitCode: 1, stdout: '', stderr: 'boom' };
        }
        if (opts?.loginShell !== false && !cmd.includes('CODEX_AUTH_JSON')) return { exitCode: 0, stdout: '', stderr: '' };
        if (opts?.loginShell !== false) setups.push(cmd);
        const env = { PATH: process.env.PATH, HOME: home, ...(opts?.loginShell !== false ? { CODEX_AUTH_JSON: '{"orig":1}' } : {}) };
        const res = spawnSync('sh', ['-c', cmd], { encoding: 'utf8', env });
        return { exitCode: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
      }),
    } as unknown as IsolatedSandboxProvider;
    homes.set(sandbox, home);
    vi.spyOn(taskcell, 'prepareContext').mockResolvedValue({ home } as never);
    vi.spyOn(taskcell, 'disposeContext').mockResolvedValue(undefined as never);
    const writeBack = vi.fn(async () => {});
    const s = await openAgentSession({ choice: { codexWriteBack: writeBack }, repoPath: '/x', agents: codexAgents, sandbox, usageCap: 'stages' });
    await s.prepare({} as never);
    await launchCodex(sandbox);
    expect(readFileSync(file, 'utf8')).toBe('{"refreshed":1}');
    await launchCodex(sandbox);
    await s.close();
    expect(setups).toHaveLength(2);
    expect(setups[1]).not.toBe(setups[0]);
    expect(readFileSync(file, 'utf8')).toBe('{"refreshed":1}');
    expect(writeBack).toHaveBeenCalledWith('{"refreshed":1}');
  });
  it('pins the Codex home the first login shell resolved: seed, launch and the close read share it whatever the profile does later', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codex-profile-'));
    const [home, gate] = [join(root, 'home'), join(root, 'gate')];
    const profileHome = (n: number): string => join(root, `profile codex ${n}`);
    for (const d of [join(home, '.codex'), join(gate, '.codex')]) mkdirSync(d, { recursive: true });
    writeFileSync(join(home, '.codex', 'auth.json'), '{"default":1}');
    writeFileSync(join(gate, '.codex', 'auth.json'), '{"stale":1}');
    let logins = 0;
    const sandbox = {
      exec: vi.fn(async (cmd: string, opts?: { loginShell?: boolean }) => {
        // A login shell runs the profile, which exports a DIFFERENT CODEX_HOME on every invocation and prints a startup
        // banner (including a decoy framed line); a non-login exec gets the gate $HOME and no CODEX_HOME.
        const login = opts?.loginShell !== false;
        const env = login ? { PATH: process.env.PATH, HOME: home, CODEX_HOME: profileHome(logins++), CODEX_AUTH_JSON: '{"orig":1}' } : { PATH: process.env.PATH, HOME: gate };
        // `codex exec` refreshes auth.json in whatever $CODEX_HOME it runs with.
        const script = cmd.replace(/codex '.*$/s, 'printf %s \'{"launched":1}\' > "$CODEX_HOME/auth.json"; exit 1');
        const profile = "echo 'Welcome to the sandbox /tmp'; printf '__TASKCELL_CODEX_HOME__/decoy'; ";
        const res = spawnSync('sh', ['-c', login ? profile + script : script], { encoding: 'utf8', env });
        return { exitCode: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
      }),
    } as unknown as IsolatedSandboxProvider;
    homes.set(sandbox, home);
    expect(await run({ sandbox })).toHaveBeenCalledWith('{"launched":1}');
    expect(readFileSync(join(profileHome(0), 'auth.json'), 'utf8')).toBe('{"launched":1}');
    expect(logins).toBeGreaterThan(2);
    for (let n = 1; n < logins; n++) expect(() => readFileSync(join(profileHome(n), 'auth.json'))).toThrow();
  });
  it('a relative, profile-only CODEX_HOME is resolved against the stage workdir and read from there at close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codex-rel-'));
    const [home, gate, workdir] = [join(root, 'home'), join(root, 'gate'), join(root, 'work dir')];
    for (const d of [join(home, '.codex'), join(gate, '.codex'), workdir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(gate, '.codex', 'auth.json'), '{"stale":1}');
    const sandbox = {
      exec: vi.fn(async (cmd: string, opts?: { loginShell?: boolean }) => {
        // Login shells run in the stage workdir with a profile exporting a relative CODEX_HOME; the close-time read
        // runs elsewhere (the gate) with no CODEX_HOME.
        const login = opts?.loginShell !== false;
        const env = login ? { PATH: process.env.PATH, HOME: home, CODEX_AUTH_JSON: '{"orig":1}' } : { PATH: process.env.PATH, HOME: gate };
        const script = cmd.replace(/codex '.*$/s, 'printf %s \'{"launched":1}\' > "$CODEX_HOME/auth.json"; exit 1');
        const res = spawnSync('sh', ['-c', login ? `CODEX_HOME='rel codex'; export CODEX_HOME; ${script}` : script], { encoding: 'utf8', env, cwd: login ? workdir : gate });
        return { exitCode: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
      }),
    } as unknown as IsolatedSandboxProvider;
    homes.set(sandbox, home);
    expect(await run({ sandbox })).toHaveBeenCalledWith('{"launched":1}');
    expect(readFileSync(join(workdir, 'rel codex', 'auth.json'), 'utf8')).toBe('{"launched":1}');
  });
  it('a read that times out is one fixed line, and the context is still disposed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sandbox = sandboxWith('{"a":1}');
    const exec = vi.mocked(sandbox.exec);
    const real = exec.getMockImplementation()!;
    exec.mockImplementation(async (cmd: string, opts?: { loginShell?: boolean; timeoutMs?: number }) => {
      if (opts?.loginShell === false) {
        expect(opts.timeoutMs).toBe(10_000);
        throw new Error('timed out after 10000ms: secret-looking subprocess output');
      }
      return real(cmd, opts);
    });
    vi.spyOn(taskcell, 'prepareContext').mockResolvedValue({ home: homes.get(sandbox) } as never);
    const dispose = vi.spyOn(taskcell, 'disposeContext').mockResolvedValue(undefined as never);
    const writeBack = vi.fn(async () => {});
    const s = await openAgentSession({ choice: { codexWriteBack: writeBack }, repoPath: '/x', agents: codexAgents, sandbox, usageCap: 'stages' });
    await s.prepare({} as never);
    await launchCodex(sandbox);
    await s.close();
    expect(writeBack).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('taskcell: Codex login not written back: the run left no readable auth.json.');
    expect(warn.mock.calls.flat().join('\n')).not.toContain('subprocess output');
  });
  it('does nothing in sidecar mode (no real CODEX_AUTH_JSON in the sandbox)', async () => {
    expect(await run({ sandbox: sandboxWith('{"a":1}'), agents: injected })).not.toHaveBeenCalled();
  });
});
