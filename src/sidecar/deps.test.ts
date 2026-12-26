import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginRun as beginStoredRun, listRuns, runsRoot, sanitizeTimestamp } from '../core/run-store.js';
import { CredentialLimited } from '../runners/limit-policy.js';
import { ProviderLimitError } from '../core/errors.js';
import { invokeCoreMethod } from './sidecar.js';
import type { RunResult } from '../core/types.js';
import type { RunEvent } from '../pipeline/events.js';
import type { SandboxWiring } from '../sandbox/sandbox-context.js';
import type { CreateRunParams, RunCredential } from '../wire.js';
import type { CredentialService } from '../hub/credentials.js';

// The S6 fail-fast contract: provider resolution is a FIRST statement of the createRun dep —
// before beginRun() (no armed AbortController left behind) and before the sandbox. These mocks
// prove the ordering: if resolution passed, beginRun/startSandboxContext WOULD be called.
const beginRun = vi.fn(() => new AbortController().signal);
const endRun = vi.fn();
vi.mock('./cancel.js', () => ({ beginRun: (): AbortSignal => beginRun(), endRun: (): void => endRun() }));
// Mirrors startSandboxContext's real shape just enough to exercise deps.ts: when the caller asks for
// llmProxy, hand back a nonce-bearing dep (never the real credential) like the trusted sidecar would.
const startSandboxContext = vi.fn(async (opts: { llmProxy?: boolean }) => ({
  proxyMode: opts.llmProxy === true,
  destroy: async (): Promise<void> => {},
  ...(opts.llmProxy === true ? { llmProxy: { url: 'http://proxy.internal', nonce: 'nonce-xyz', host: 'proxy.internal' } } : {}),
}));
vi.mock('../sandbox/sandbox-context.js', () => ({
  startSandboxContext: (opts: unknown): Promise<unknown> => startSandboxContext(opts as { llmProxy?: boolean }),
}));
const githubDepsFromEnv = vi.fn(async () => ({ repoPath: '/r', repoSlug: 'o/r' }));
const runGithubIssue = vi.fn(async (_issueRef: string, _opts: Record<string, unknown>) => ({
  prUrl: 'https://example/pr/1',
}));
const issueHasFlowLabel = vi.fn(async (..._args: unknown[]) => true);
vi.mock('../runners/github.js', () => ({
  issueHasFlowLabel: (...args: unknown[]): Promise<boolean> => issueHasFlowLabel(...args),
  githubDepsFromEnv: (...args: unknown[]): Promise<unknown> => githubDepsFromEnv(...(args as [])),
  runGithubIssue: (...args: unknown[]): Promise<unknown> =>
    runGithubIssue(...(args as [string, Record<string, unknown>])),
}));

// The Local hub's PR jobs: no real reviewer and no real `gh` (the hub identity lookup).
const runPrJob = vi.fn(async (job: { pr: number }) => ({ prUrl: `https://example/pull/${job.pr}` }));
vi.mock('./pr-job.js', () => ({ runPrJob: (job: { pr: number }): Promise<unknown> => runPrJob(job) }));
vi.mock('../hub/hub-gh.js', () => ({ hubGhRunner: () => async (): Promise<string> => '', hubIdentity: async (): Promise<undefined> => undefined }));

const { productionDeps, credentialEnv } = await import('./deps.js');
const { injectedSecretValues } = await import('../core/secret-scan.js');
const { BadRequestError } = await import('./sidecar.js');
const { SandboxError } = await import('../core/errors.js');
const { skillRegistryForRun } = await import('../context/skill-registry.js');

async function repoWith(customProviders: unknown): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'vg-deps-'));
  await mkdir(join(repo, '.vanguard'), { recursive: true });
  await writeFile(join(repo, '.vanguard', 'app.json'), JSON.stringify({ customProviders }));
  return repo;
}

/** A repo with no `.vanguard/app.json` at all — loadCustomProviders resolves to []. */
async function plainRepo(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'vg-deps-'));
}

const ENTRY = { name: 'my-proxy', baseUrl: 'https://llm.example.com/api', keyEnv: 'MY_PROXY_API_KEY' };

/**
 * Apply env vars for one test (`undefined` = unset); the afterEach below restores them. The proxy
 * decision reads credentials off `process.env`, so every case must state the WHOLE picture — an
 * inherited CLAUDE_CODE_OAUTH_TOKEN would silently flip the Codex-subscription case.
 */
function setEnv(vars: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value);
}

beforeEach(() => {
  beginRun.mockClear();
  endRun.mockClear();
  startSandboxContext.mockClear();
  githubDepsFromEnv.mockClear();
  runGithubIssue.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe('createRun provider fail-fast (S6)', () => {
  it('unknown provider → BadRequestError BEFORE beginRun and the sandbox (no run record, no cost)', async () => {
    const repoPath = await repoWith([ENTRY]);
    const deps = productionDeps(process.env);
    await expect(
      deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'bogus' }, () => {}),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(beginRun).not.toHaveBeenCalled();
    expect(startSandboxContext).not.toHaveBeenCalled();
  });

  it('broken customs entry → BadRequestError quoting its recorded error', async () => {
    const repoPath = await repoWith([{ name: 'bad', baseUrl: 'nope', keyEnv: 'K' }]);
    const deps = productionDeps(process.env);
    await expect(deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'bad' }, () => {})).rejects.toThrow(
      /customProviders\[0\].*baseUrl/,
    );
    expect(beginRun).not.toHaveBeenCalled();
  });

  it('http custom → BadRequestError (createRun is always-egress; CLI-only endpoint)', async () => {
    const repoPath = await repoWith([{ ...ENTRY, baseUrl: 'http://nas.local:3456' }]);
    const deps = productionDeps(process.env);
    await expect(deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'my-proxy' }, () => {})).rejects.toThrow(
      /http:\/\/ endpoint/,
    );
    expect(beginRun).not.toHaveBeenCalled();
  });

  it('a healthy custom resolves: run proceeds with the custom host on the enclave allowlist', async () => {
    const repoPath = await repoWith([ENTRY]);
    const deps = productionDeps(process.env);
    setEnv({ MY_PROXY_API_KEY: 'sk-test' });
    const result = await deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'my-proxy' }, () => {});
    expect(result).toEqual({ prUrl: 'https://example/pr/1' });
    expect(beginRun).toHaveBeenCalledOnce();
    expect(startSandboxContext).toHaveBeenCalledWith(
      expect.objectContaining({ egress: true, extraEgressHosts: ['llm.example.com'] }),
    );
  });

  it('a healthy custom with the key MISSING still fails before beginRun (dispatch fail-fast, key named)', async () => {
    const repoPath = await repoWith([ENTRY]);
    const deps = productionDeps(process.env);
    await expect(deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'my-proxy' }, () => {})).rejects.toBeInstanceOf(
      BadRequestError, // caller-correctable → bad-request kind, uniform with unknown/broken/http (review #340 obs 3)
    );
    await expect(deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'my-proxy' }, () => {})).rejects.toThrow(
      /MY_PROXY_API_KEY/,
    );
    expect(beginRun).not.toHaveBeenCalled(); // auth resolves before beginRun — no armed controller left
    expect(startSandboxContext).not.toHaveBeenCalled();
  });
});

describe('createRun hand-picked skills: the hub lists and runs from one skills dir', () => {
  async function skillsDirWith(id: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'vg-skills-'));
    await mkdir(join(dir, id));
    await writeFile(join(dir, id, 'SKILL.md'), `---\nname: ${id}\n---\n`);
    return dir;
  }

  it('with SKILLS_DIR set, a bundled skill the hub listed starts a GitHub run that loads from that dir', async () => {
    const repoPath = await plainRepo();
    const skillsDir = await skillsDirWith('code-review');
    setEnv({ SKILLS_DIR: skillsDir, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined });
    const { commands } = await import('../hub/commands/tasks.js');
    const listed = (await commands.handlers.list_skills({ args: { repoPath }, allow: async (p: string) => p } as never)) as { skills: string[] };
    expect(listed.skills).toEqual(['code-review']);
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, skills: listed.skills }, () => {});
    expect(runGithubIssue.mock.calls[0]?.[1]).toMatchObject({ skillsDir, namedSkills: ['code-review'], namedSkillsOnly: true });
  });

  it('an unknown skill is refused before beginRun and the sandbox context, naming the installed ones', async () => {
    const repoPath = await plainRepo();
    setEnv({ SKILLS_DIR: await skillsDirWith('code-review'), CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined });
    const run = productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, skills: ['nope'] }, () => {});
    await expect(run).rejects.toBeInstanceOf(BadRequestError);
    await expect(run).rejects.toThrow('Unknown skill: nope. Installed skills: code-review.');
    expect(beginRun).not.toHaveBeenCalled();
    expect(startSandboxContext).not.toHaveBeenCalled();
  });

  it('a configured flow reaches a GitHub run as the repo default, so the issue label can beat it', async () => {
    const repoPath = await plainRepo();
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined });
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, flow: 'plan', flowIsDefault: true }, () => {});
    const opts = runGithubIssue.mock.calls[0]?.[1] ?? {};
    expect(opts).not.toHaveProperty('flow');
    await expect((opts.repoDefaultFlow as () => Promise<{ flow: string }>)()).resolves.toEqual({ flow: 'plan' });
  });

  it('an unresolvable configured flow does not block a GitHub run, so the issue label can override it', async () => {
    const repoPath = await plainRepo();
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined });
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, flow: 'gone', flowIsDefault: true }, () => {});
    expect(runGithubIssue).toHaveBeenCalledTimes(1);
    await expect(productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, flow: 'gone' }, () => {})).rejects.toThrow('unknown flow "gone"');
    issueHasFlowLabel.mockResolvedValueOnce(false);
    startSandboxContext.mockClear();
    await expect(productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, flow: 'gone', flowIsDefault: true }, () => {})).rejects.toThrow('unknown flow "gone"');
    expect(startSandboxContext).not.toHaveBeenCalled();
  });

  it('Stop during the label lookup cancels the run, and reaches the gh calls', async () => {
    const repoPath = await plainRepo();
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined });
    const controller = new AbortController();
    beginRun.mockReturnValueOnce(controller.signal);
    issueHasFlowLabel.mockImplementationOnce(async () => {
      controller.abort();
      return true;
    });
    await expect(productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, flow: 'gone', flowIsDefault: true }, () => {})).rejects.toThrow('run cancelled');
    expect(endRun).toHaveBeenCalledOnce();
    expect(startSandboxContext).not.toHaveBeenCalled();
    const gh = issueHasFlowLabel.mock.lastCall?.[2] as (args: string[]) => Promise<string>;
    await expect(gh(['--version'])).rejects.toMatchObject({ isCanceled: true });
  });

  it('a failed label lookup rethrows the flow error, with the lookup failure as its cause', async () => {
    const repoPath = await plainRepo();
    const lookup = new Error('gh: 502');
    issueHasFlowLabel.mockRejectedValueOnce(lookup);
    const error = await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, flow: 'gone', flowIsDefault: true }, () => {}).then(() => undefined, (e: unknown) => e as Error);
    expect(error?.message).toContain('unknown flow "gone"');
    expect(error?.cause).toBe(lookup);
  });

  it('records a hub run that fails before runSourcedIssue, so its answered question does not come back', async () => {
    const repoPath = await plainRepo();
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined });
    await mkdir(join(repoPath, '.taskcell', 'gates'), { recursive: true });
    await writeFile(join(repoPath, '.taskcell', 'gates', 'hub-1.json'), JSON.stringify({ record: { flow: 'f', stage: 'planner', kind: 'approve', hash: 'h', outcomes: [], diff: '', answers: [] }, replies: ['approve'] }));
    startSandboxContext.mockRejectedValueOnce(new SandboxError('no docker'));
    const params = { issueRef: 'hub-1', repoPath, transport: 'hub', hubTask: { id: 'hub-1', title: 't', body: 'b' } } as unknown as CreateRunParams;
    await expect(productionDeps(process.env).createRun(params, () => {})).rejects.toThrow('no docker');
    const [run] = await listRuns(runsRoot(repoPath));
    expect(run).toMatchObject({ taskId: 'hub-1', anyFailed: true });
  });

  it('without a hub list the run keeps the body line: no namedSkills are passed', async () => {
    const repoPath = await plainRepo();
    setEnv({ SKILLS_DIR: undefined, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined });
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath }, () => {});
    const opts = runGithubIssue.mock.calls[0]?.[1] ?? {};
    expect(opts).not.toHaveProperty('namedSkills');
    expect(opts).not.toHaveProperty('namedSkillsOnly');
    expect(opts).not.toHaveProperty('skillsDir');
  });
});

/**
 * The hub always runs with the LLM proxy: there is no switch, so the only question per run is whether
 * the chosen provider CAN be proxied — and when it cannot, that the exposure is announced instead of
 * silent. See docs/hub.md ("Runs always use the LLM proxy").
 */
describe('createRun always runs with the LLM proxy (#584)', () => {
  const NO_CLAUDE = { CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_API_KEY: undefined };
  const CODEX_SUB = { CODEX_AUTH_JSON: '{"tokens":{"access_token":"t"}}' };

  it('checkRun refuses a run with no model credential as a bad request, and passes once one is set', async () => {
    const repoPath = await plainRepo();
    const deps = productionDeps(process.env);
    setEnv({ ...NO_CLAUDE });
    await expect(deps.checkRun!({ issueRef: 'o/r#1', repoPath, provider: 'claude' })).rejects.toMatchObject({ name: 'BadRequestError', message: expect.stringContaining('before running') });
    setEnv({ ...NO_CLAUDE, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' });
    await expect(deps.checkRun!({ issueRef: 'o/r#1', repoPath, provider: 'claude' })).resolves.toBeUndefined();
  });

  it('a Local hub PR review on Codex alone (API key) is read-only: the proxy holds the key, with no primary sidecar', async () => {
    const repoPath = await plainRepo();
    const deps = productionDeps(process.env);
    setEnv({ ...NO_CLAUDE, CODEX_AUTH_JSON: undefined, CODEX_API_KEY: 'ck-REAL' });
    const params: CreateRunParams = { issueRef: '5', repoPath, provider: 'codex', transport: 'github', prJob: { kind: 'review', pr: 5, repoSlug: 'o/r' } };
    await expect(deps.checkRun!(params)).resolves.toBeUndefined();
    await expect(deps.createRun(params, () => {})).resolves.toEqual({ prUrl: 'https://example/pull/5' });
    expect(startSandboxContext).toHaveBeenCalledWith(expect.objectContaining({ egress: true, llmProxy: true, skipPrimarySidecar: true }));
    // An implement run on the same credential is unchanged: direct, no proxy.
    startSandboxContext.mockClear();
    await deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'codex' }, () => {});
    expect(startSandboxContext).toHaveBeenCalledWith(expect.objectContaining({ llmProxy: false }));
  });

  it('a Claude subscription run is proxied: the runner gets the nonce dep, never the token', async () => {
    const repoPath = await plainRepo();
    const deps = productionDeps(process.env);
    const events: RunEvent[] = [];
    setEnv({ ...NO_CLAUDE, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-REAL-TOKEN' });
    await expect(
      deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'claude' }, (e) => events.push(e)),
    ).resolves.toEqual({ prUrl: 'https://example/pr/1' });
    expect(events.filter((e) => e.type === 'warning')).toEqual([]);
    expect(startSandboxContext).toHaveBeenCalledWith(expect.objectContaining({ egress: true, llmProxy: true }));
    const [, opts] = runGithubIssue.mock.calls[0] ?? [];
    expect((opts?.sandboxContext as SandboxWiring | undefined)?.llmProxy).toEqual({ url: 'http://proxy.internal', nonce: 'nonce-xyz', host: 'proxy.internal' });
    // The real credential reaches the trusted sidecar only: nothing the runner (hence the sandbox) sees.
    expect(JSON.stringify(runGithubIssue.mock.calls)).not.toContain('sk-ant-oat01-REAL-TOKEN');
  });

  it('a Codex-subscription run starts WITHOUT the proxy and warns once (the proxy cannot cover it)', async () => {
    const repoPath = await plainRepo();
    const deps = productionDeps(process.env);
    const events: RunEvent[] = [];
    setEnv({ ...NO_CLAUDE, ...CODEX_SUB });
    await expect(
      deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'codex' }, (e) => events.push(e)),
    ).resolves.toEqual({ prUrl: 'https://example/pr/1' });
    // No Claude credential is set, so demanding one for a proxy that protects nothing here would only
    // block the run (startSandboxContext throws without auth under llmProxy).
    expect(startSandboxContext).toHaveBeenCalledWith(expect.objectContaining({ llmProxy: false }));
    // Exactly one, and it must be the SUBSCRIPTION advisory: a bare length check would also pass on the
    // direct-mode branch, which would be the wrong reason for codex (it is proxyable, just not on a sub).
    expect(events.filter((e) => e.type === 'warning')).toEqual([
      { type: 'warning', message: expect.stringContaining("codex's subscription credential") },
    ]);
  });

  it('a Codex-subscription run stays off the proxy even with an Anthropic key exported (nothing uses it)', async () => {
    const repoPath = await plainRepo();
    const deps = productionDeps(process.env);
    const events: RunEvent[] = [];
    setEnv({ ...NO_CLAUDE, ...CODEX_SUB, ANTHROPIC_API_KEY: 'sk-ant-REAL' });
    await expect(
      deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'codex' }, (e) => events.push(e)),
    ).resolves.toEqual({ prUrl: 'https://example/pr/1' });
    // A codex-only run consumes no Anthropic credential (needsAnthropicAuth is false), so an exported one
    // changes nothing: there is still nothing for a primary sidecar to hold, and turning the proxy on
    // would drop api.openai.com from the sandbox allowlist while the OpenAI sidecar has no API key to
    // forward with — it would break the run, not protect it.
    expect(startSandboxContext).toHaveBeenCalledWith(expect.objectContaining({ llmProxy: false }));
    expect(events.filter((e) => e.type === 'warning')).toEqual([
      { type: 'warning', message: expect.stringContaining("codex's subscription credential") },
    ]);
    expect(JSON.stringify(runGithubIssue.mock.calls)).not.toContain('sk-ant-REAL');
  });

  it('a provider the proxy cannot run at all (repo custom) runs direct, with the same warning', async () => {
    const repoPath = await repoWith([ENTRY]);
    const deps = productionDeps(process.env);
    const events: RunEvent[] = [];
    setEnv({ ...NO_CLAUDE, MY_PROXY_API_KEY: 'sk-test' });
    await expect(
      deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'my-proxy' }, (e) => events.push(e)),
    ).resolves.toEqual({ prUrl: 'https://example/pr/1' });
    expect(startSandboxContext).toHaveBeenCalledWith(expect.objectContaining({ llmProxy: false }));
    expect(events.filter((e) => e.type === 'warning')).toEqual([
      { type: 'warning', message: expect.stringContaining('my-proxy') },
    ]);
  });

  // The regression the always-on rule has to avoid: codex/cursor on an API key consume no
  // Anthropic-family credential (needsAnthropicAuth is false → `auth` undefined), and the proxy's
  // primary sidecar refuses to start without one. Forcing the proxy on would make these runs
  // unstartable, so they run direct, with the advisory naming the provider.
  for (const [provider, env] of [
    ['codex', { CODEX_API_KEY: 'sk-codex' }],
    ['codex', { OPENAI_API_KEY: 'sk-openai' }],
    ['cursor', { CURSOR_API_KEY: 'sk-cursor' }],
  ] as const) {
    it(`${provider} on ${Object.keys(env)[0]} starts (direct) and warns, instead of failing for want of a sidecar credential`, async () => {
      const repoPath = await plainRepo();
      const deps = productionDeps(process.env);
      const events: RunEvent[] = [];
      setEnv({ ...NO_CLAUDE, CODEX_AUTH_JSON: undefined, ...env });
      await expect(
        deps.createRun({ issueRef: 'o/r#1', repoPath, provider }, (e) => events.push(e)),
      ).resolves.toEqual({ prUrl: 'https://example/pr/1' });
      expect(startSandboxContext).toHaveBeenCalledWith(expect.objectContaining({ egress: true, llmProxy: false }));
      // The API-key branch, not the subscription or direct-mode one: those would name the wrong reason.
      expect(events.filter((e) => e.type === 'warning')).toEqual([
        { type: 'warning', message: expect.stringContaining(`${provider} authenticates with its own API key`) },
      ]);
    });
  }

  it("a zai run is proxied on zai's own key: the primary sidecar holds it, no Claude credential needed", async () => {
    const repoPath = await plainRepo();
    const deps = productionDeps(process.env);
    const events: RunEvent[] = [];
    setEnv({ ...NO_CLAUDE, ZAI_API_KEY: 'zai-REAL-KEY' });
    await expect(
      deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'zai' }, (e) => events.push(e)),
    ).resolves.toEqual({ prUrl: 'https://example/pr/1' });
    expect(startSandboxContext).toHaveBeenCalledWith(expect.objectContaining({ llmProxy: true, provider: 'zai' }));
    expect(events.filter((e) => e.type === 'warning')).toEqual([]); // nothing exposed → nothing to warn about
    expect(JSON.stringify(runGithubIssue.mock.calls)).not.toContain('zai-REAL-KEY');
  });

  it('a failed dispatch disarms the cancel controller and surfaces the fault unchanged', async () => {
    const repoPath = await plainRepo();
    const deps = productionDeps(process.env);
    setEnv({ ...NO_CLAUDE, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01' });
    // Every docker/enclave fault startSandboxContext raises is a SandboxError, which classifyCoreError
    // already reports bad-request: passed through, not re-wrapped (re-wrapping would relabel a genuine
    // internal fault as a caller mistake).
    startSandboxContext.mockRejectedValueOnce(new SandboxError('Failed to start egress enclave'));
    await expect(deps.createRun({ issueRef: 'o/r#1', repoPath }, () => {})).rejects.toBeInstanceOf(SandboxError);
    // The controller is armed by then and the run's `finally` never runs, so the catch must disarm it:
    // no stale armed controller outlives the failed run.
    expect(beginRun).toHaveBeenCalledOnce();
    expect(endRun).toHaveBeenCalledOnce();
    expect(runGithubIssue).not.toHaveBeenCalled();
  });
});

/**
 * The assertions above only prove `deps.ts` itself never writes the raw secret into the args it hands
 * `runGithubIssue` — but `runGithubIssue` is a whole-module mock there, so they say nothing about the
 * actual safety boundary: source-adapter.ts's own guard (`deps.llmProxy`), which decides whether a used
 * provider's real credential ever reaches the Docker sandbox's `secrets`. Exercising that guard means
 * running the REAL runGithubIssue → githubAdapter → runSourcedIssue chain (only its I/O — `gh`, skills —
 * swapped out), down to the single line that constructs DockerSandboxProvider, where this block captures
 * `secrets` and short-circuits before the sandbox would actually start.
 */
describe('createRun: the real credential never reaches Docker secrets (source-adapter.ts guard)', () => {
  const TASK = { id: 'o/r#1', title: 't', description: '', labels: [], children: [], comments: [] };
  const STOP = 'test boundary: stop right after the sandbox secrets are built';

  /**
   * Re-import `./deps.js` with `../runners/github.js` wired to the real `runGithubIssue` (only
   * `githubDepsFromEnv` replaced, mirroring production's shape — an `auth` carrying the real
   * credential, same as `githubDepsFromEnv` itself computes), and `../sandbox/docker.js` swapped for a
   * capture that throws right after recording `secrets`.
   */
  async function freshCreateRunCapturingDockerSecrets(
    auth: unknown,
  ): Promise<{ createRun: ReturnType<typeof productionDeps>['createRun']; capturedSecrets: Array<Record<string, string>> }> {
    vi.resetModules();
    vi.doMock('../runners/github.js', async (importActual) => {
      const actual = await importActual<typeof import('../runners/github.js')>();
      return { ...actual, githubDepsFromEnv: async (repoPath: string) => ({ auth, repoPath, repoSlug: 'o/r' }) };
    });
    vi.doMock('../tasks/github.js', () => ({
      GitHubTaskFetcher: class {
        async fetch(): Promise<typeof TASK> {
          return TASK;
        }
      },
      defaultGhRunner: vi.fn(),
      linkPullRequest: vi.fn(),
      addPrFailureLabel: vi.fn(),
      editGithubLabels: vi.fn(),
      commentGithubIssue: vi.fn(),
    }));
    vi.doMock('../context/skill-registry.js', () => ({ hubSkillsDir: (): undefined => undefined, skillRegistryForRun: vi.fn(async () => ({ ids: () => [] })) }));
    const capturedSecrets: Array<Record<string, string>> = [];
    vi.doMock('../sandbox/docker.js', () => ({
      sandboxImage: (): string => 'vanguard-sandbox:latest',
      DockerSandboxProvider: class {
        constructor(opts: { secrets?: Record<string, string> }) {
          capturedSecrets.push(opts.secrets ?? {});
          throw new Error(STOP);
        }
      },
    }));
    const fresh = await import('./deps.js');
    return { createRun: fresh.productionDeps(process.env).createRun, capturedSecrets };
  }

  afterEach(() => {
    vi.doUnmock('../runners/github.js');
    vi.doUnmock('../tasks/github.js');
    vi.doUnmock('../context/skill-registry.js');
    vi.doUnmock('../sandbox/docker.js');
    vi.resetModules();
  });

  for (const { label, guard, env, auth, provider, secret } of [
    {
      label: 'a Claude subscription token',
      guard: 'llmProxy',
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-REAL-TOKEN', ANTHROPIC_API_KEY: undefined },
      auth: { mode: 'subscription', token: 'sk-ant-oat01-REAL-TOKEN' },
      provider: 'claude',
      secret: 'sk-ant-oat01-REAL-TOKEN',
    },
    {
      label: 'a zai key',
      guard: 'proxyMode',
      env: { CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_API_KEY: undefined, ZAI_API_KEY: 'zai-REAL-KEY' },
      auth: undefined,
      provider: 'zai',
      secret: 'zai-REAL-KEY',
    },
  ] as const) {
    it(`${label} is withheld from Docker secrets under the proxy — leaks if the ${guard} guard is removed`, async () => {
      setEnv(env);
      const { createRun, capturedSecrets } = await freshCreateRunCapturingDockerSecrets(auth);
      const repoPath = await plainRepo();
      await expect(createRun({ issueRef: 'o/r#1', repoPath, provider }, () => {})).rejects.toThrow(STOP);
      expect(capturedSecrets).toHaveLength(1);
      expect(JSON.stringify(capturedSecrets)).not.toContain(secret);
    });
  }
});

describe('production run-store forwards', () => {
  const timestamp = '2026-06-06T10:00:00.000Z';
  const result: RunResult = {
    taskId: 't', completed: true, exitReason: 'completed', turns: 1,
    worktreePath: '/wt', worktreePreserved: false, finalText: 'done', diff: '', costUsd: 0.1,
  };
  const proof = { command: 'test', exitCode: 0, passed: true, sha256: 'abc', outputTail: 'ok' };
  const repos: string[] = [];
  async function repo(): Promise<string> {
    const path = await plainRepo();
    repos.push(path);
    return path;
  }
  afterEach(async () => {
    await Promise.all(repos.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it('groups stages once, sorts newest first, and omits absent optional fields', async () => {
    const repoPath = await repo();
    await beginStoredRun(repoPath, 't', timestamp).writeStages([
      { name: 'implement', result }, { name: 'review', result: { ...result, completed: false } },
    ]);
    const newer = '2026-06-06T11:00:00.000Z';
    await beginStoredRun(repoPath, 't', newer).writeStages([{ name: 'implement', result }]);
    const runs = await productionDeps(process.env).listRuns({ repoPath });
    expect(runs).toHaveLength(2);
    expect(runs.map((run) => run.timestamp)).toEqual([newer, timestamp]);
    expect(runs[1]).toMatchObject({ taskId: 't', stages: ['implement', 'review'], totalCostUsd: 0.2, anyFailed: true });
    expect(runs[0]!.anyFailed).toBe(false);
    expect(runs[1]).not.toHaveProperty('prUrl');
  });

  it.each([
    ['2026-06-06T09:59:57.000Z', true],
    ['2026-06-06T10:00:03.000Z', false],
    ['2026-06-06T09:49:59.000Z', false],
  ] as const)('proof fallback for %s is %s through core dispatch', async (proofTs, found) => {
    const repoPath = await repo();
    await beginStoredRun(repoPath, 't', timestamp).writeStages([{ name: 'implement', result }]);
    await beginStoredRun(repoPath, 't', proofTs).writeProof(proof);
    const detail = await invokeCoreMethod(productionDeps(process.env), 'readRun', { repoPath, taskId: 't', timestamp });
    expect(detail).toMatchObject({ taskId: 't', timestamp });
    expect((detail as { proof?: unknown }).proof !== undefined).toBe(found);
    expect((await productionDeps(process.env).readRun({ repoPath, taskId: 't', timestamp })).proof !== undefined).toBe(found);
  });

  it('skips an unreadable record and keeps the good run through core dispatch', async () => {
    const repoPath = await repo();
    await beginStoredRun(repoPath, 't', timestamp).writeStages([{ name: 'review', result }]);
    await mkdir(join(runsRoot(repoPath), 't', sanitizeTimestamp(timestamp) + '-implement.json'));
    const runs = await invokeCoreMethod(productionDeps(process.env), 'listRuns', { repoPath });
    expect(runs).toMatchObject([{ taskId: 't', timestamp, stages: ['review'] }]);
    expect(await productionDeps(process.env).listRuns({ repoPath })).toHaveLength(1);
  });

  it('retains task-id defence and reports the missing task path', async () => {
    const repoPath = await repo();
    await expect(productionDeps(process.env).readRun({ repoPath, taskId: '../escape', timestamp })).rejects.toBeInstanceOf(BadRequestError);
    await expect(productionDeps(process.env).readRun({ repoPath, taskId: 'missing', timestamp })).rejects.toThrow(join(runsRoot(repoPath), 'missing'));
  });
});

describe('createRun with a hub run credential', () => {
  it('a `user` credential replaces the host provider credentials everywhere the run reads them', async () => {
    const repoPath = await plainRepo();
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-HOST-TOKEN', ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: 'sk-host-openai' });
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, provider: 'claude' }, () => {}, {
      source: 'user',
      env: { ANTHROPIC_API_KEY: 'sk-ant-api03-USER-KEY' },
    });
    expect(startSandboxContext).toHaveBeenCalledWith(expect.objectContaining({ auth: { mode: 'api', apiKey: 'sk-ant-api03-USER-KEY' } }));
    const env = (githubDepsFromEnv.mock.calls[0] as unknown[] | undefined)?.[3] as NodeJS.ProcessEnv;
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-api03-USER-KEY');
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    const [, opts] = runGithubIssue.mock.calls[0] ?? [];
    expect(opts).toMatchObject({ credentialSource: 'user', providerEnv: env });
  });

  it('an `instance` credential overlays the host env', async () => {
    const repoPath = await plainRepo();
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: 'sk-host-openai' });
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, provider: 'claude' }, () => {}, {
      source: 'instance',
      env: { ANTHROPIC_API_KEY: 'sk-ant-api03-INSTANCE' },
    });
    const env = (githubDepsFromEnv.mock.calls[0] as unknown[] | undefined)?.[3] as NodeJS.ProcessEnv;
    expect(env).toMatchObject({ ANTHROPIC_API_KEY: 'sk-ant-api03-INSTANCE', OPENAI_API_KEY: 'sk-host-openai' });
  });
});

describe('createRun with a `user` credential: no instance key fallback (user-only bypass)', () => {
  it('a repo custom provider is refused (its keyEnv is not storable), before the sandbox', async () => {
    const repoPath = await repoWith([ENTRY]);
    setEnv({ MY_PROXY_API_KEY: 'sk-host-proxy-key-123456' });
    await expect(
      productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, provider: 'my-proxy' }, () => {}, {
        source: 'user',
        env: { ANTHROPIC_API_KEY: 'sk-ant-api03-USER-KEY' },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(beginRun).not.toHaveBeenCalled();
    expect(startSandboxContext).not.toHaveBeenCalled();
  });

  it('a keyless custom provider is refused: it would use the instance\'s proxy', async () => {
    const repoPath = await repoWith([{ name: 'open-proxy', baseUrl: 'https://llm.example.com/api' }]);
    await expect(
      productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, provider: 'open-proxy' }, () => {}, {
        source: 'user',
        env: { ANTHROPIC_API_KEY: 'sk-ant-api03-USER-KEY' },
      }),
    ).rejects.toThrow(/no keyEnv/);
    expect(startSandboxContext).not.toHaveBeenCalled();
  });

  it('meridian is refused: its host MERIDIAN_BASE_URL is the instance\'s', async () => {
    const repoPath = await plainRepo();
    setEnv({ MERIDIAN_BASE_URL: 'http://meridian.host:3456' });
    await expect(
      productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, provider: 'meridian' }, () => {}, {
        source: 'user',
        env: { MERIDIAN_API_KEY: 'user-meridian-key-123456' },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(startSandboxContext).not.toHaveBeenCalled();
  });

  it('an instance credential may still use the host key of a custom provider', async () => {
    setEnv({ MY_PROXY_API_KEY: 'sk-host-proxy-key-123456' });
    const choice = { provider: 'my-proxy', customProviders: [{ ...ENTRY, index: 0 }] };
    expect(credentialEnv({ source: 'instance', env: {} }, choice).MY_PROXY_API_KEY).toBe('sk-host-proxy-key-123456');
  });

  it('a picked stored account wins over a host Anthropic credential', () => {
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'host-oauth-token-123456', ANTHROPIC_AUTH_TOKEN: 'host-gateway-123456' });
    const env = credentialEnv({ source: 'instance', env: { ANTHROPIC_API_KEY: 'sk-ant-picked-123456' }, accountId: 'b', accountName: 'Key B' }, { provider: 'claude' });
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-picked-123456');
    // a credential that is not a stored account still overlays the host env, as before
    expect(credentialEnv({ source: 'instance', env: {} }, { provider: 'claude' }).CLAUDE_CODE_OAUTH_TOKEN).toBe('host-oauth-token-123456');
  });
});

describe('createRun registers a stored CODEX_AUTH_JSON\'s inner tokens for the secret gate', () => {
  it('the inner tokens are injected secret values for the run, and forgotten after it', async () => {
    const tokens = { access_token: 'eyJhbGciOi.Xk92mQ7vLp3Rt8.Zw4Nb6', refresh_token: 'rt_9fK2xQm7LpZ3vB8nW4cJ', id_token: 'eyJpZCI6.Hq5Tn2Wk8Rm.Pz7Lc3' };
    const json = JSON.stringify({ OPENAI_API_KEY: 'sk-proj-Ab3Xy9Qm2Kp7Lz4Vw8', tokens });
    const repoPath = await plainRepo();
    setEnv({ CODEX_AUTH_JSON: undefined, OPENAI_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_API_KEY: undefined });
    let during: string[] = [];
    runGithubIssue.mockImplementationOnce(async () => {
      during = injectedSecretValues({});
      return { prUrl: 'https://example/pr/1' };
    });
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, provider: 'codex' }, () => {}, { source: 'user', env: { CODEX_AUTH_JSON: json } });
    expect(during).toEqual(expect.arrayContaining(['sk-proj-Ab3Xy9Qm2Kp7Lz4Vw8', ...Object.values(tokens)]));
    const after = injectedSecretValues({});
    for (const v of Object.values(tokens)) expect(after).not.toContain(v);
  });
});

describe('createRun credential rotation', () => {
  const credA = { source: 'instance' as const, env: { ANTHROPIC_API_KEY: 'sk-ant-AAAA-secret' }, accountId: 'a', accountName: 'Key A' };
  const credB = { source: 'instance' as const, env: { ANTHROPIC_API_KEY: 'sk-ant-BBBB-secret' }, accountId: 'b', accountName: 'Key B' };
  const mkRotation = (next: typeof credB | undefined): { provider: string; hasNext: () => Promise<boolean>; limited: ReturnType<typeof vi.fn>; cool: () => Promise<void>; refresh: (c: typeof credA) => Promise<typeof credA> } => ({
    provider: 'claude',
    hasNext: async () => next !== undefined,
    limited: vi.fn(async () => next),
    cool: async () => {},
    refresh: async (c) => c,
  });
  const destroy = vi.fn(async () => {});

  it('does not look up the flow label again on the next account when the configured default is broken', async () => {
    const repoPath = await plainRepo();
    startSandboxContext.mockImplementation(async (opts: { llmProxy?: boolean }) => ({ proxyMode: false, destroy: async () => {}, ...opts }) as never);
    issueHasFlowLabel.mockClear();
    runGithubIssue.mockImplementationOnce(async (_ref, opts) => {
      (opts.labelMemo as { choice?: Promise<unknown> }).choice = Promise.resolve({ flow: 'plan' });
      throw new CredentialLimited(new ProviderLimitError('limit'), new Date(Date.now() + 3600_000));
    });
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, flow: 'gone', flowIsDefault: true }, () => {}, credA, mkRotation(credB) as never);
    expect(runGithubIssue).toHaveBeenCalledTimes(2);
    expect(issueHasFlowLabel).toHaveBeenCalledTimes(1);
    // The stage gate's memo is shared the same way, so a restart reason survives the account rotation.
    const [first, second] = runGithubIssue.mock.calls.slice(-2).map(([, opts]) => (opts as { gateMemo?: object }).gateMemo);
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  it('continues on the next account in a fresh sandbox holding only that secret, and keeps both redacted until the end', async () => {
    const repoPath = await plainRepo();
    const limit = new ProviderLimitError('limit');
    const until = new Date(Date.now() + 3600_000);
    startSandboxContext.mockImplementation(async (opts: { llmProxy?: boolean }) => ({ proxyMode: false, destroy, ...opts }) as never);
    const seenDuring: string[][] = [];
    runGithubIssue.mockImplementationOnce(async () => {
      throw new CredentialLimited(limit, until);
    });
    runGithubIssue.mockImplementationOnce(async () => {
      seenDuring.push(injectedSecretValues({}));
      return { prUrl: 'https://example/pr/2' };
    });
    const events: RunEvent[] = [];
    const rotation = mkRotation(credB);
    const result = await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath }, (e) => events.push(e), credA, rotation as never);
    expect(result).toEqual({ prUrl: 'https://example/pr/2' });
    expect(rotation.limited).toHaveBeenCalledWith('a', until);
    // each attempt: its own sandbox context holding only its credential
    expect(startSandboxContext).toHaveBeenCalledTimes(2);
    const [first, second] = startSandboxContext.mock.calls.map((c) => JSON.stringify(c[0]));
    expect(first).toContain('sk-ant-AAAA-secret');
    expect(first).not.toContain('sk-ant-BBBB-secret');
    expect(second).toContain('sk-ant-BBBB-secret');
    expect(second).not.toContain('sk-ant-AAAA-secret');
    expect(destroy).toHaveBeenCalledTimes(2);
    // both registered while the run lasts, forgotten after
    expect(seenDuring[0]).toEqual(expect.arrayContaining(['sk-ant-AAAA-secret', 'sk-ant-BBBB-secret']));
    expect(injectedSecretValues({})).not.toContain('sk-ant-AAAA-secret');
    const warning = events.find((e) => e.type === 'warning') as { message: string } | undefined;
    expect(warning?.message).toContain('Key A');
    expect(warning?.message).toContain('Key B');
    expect(warning?.message).not.toContain('sk-ant');
    // the second attempt's run options name the account that funds it
    expect(runGithubIssue.mock.calls.at(-1)![1]).toMatchObject({ credentialName: 'Key B' });
  });

  it.each([
    ['subscription → API key', { source: 'instance' as const, env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-SUB-secret' }, accountId: 'a', accountName: 'Plan' }, credB, 'Key B'],
    ['API key → API key', credA, credB, undefined],
  ])('paid-usage mark, %s', async (_n, first, next, mark) => {
    const repoPath = await plainRepo();
    const until = new Date(Date.now() + 3600_000);
    startSandboxContext.mockImplementation(async (opts: { llmProxy?: boolean }) => ({ proxyMode: false, destroy, ...opts }) as never);
    runGithubIssue.mockImplementationOnce(async () => {
      throw new CredentialLimited(new ProviderLimitError('limit'), until);
    });
    runGithubIssue.mockImplementationOnce(async () => ({ prUrl: 'https://example/pr/3' }));
    const events: RunEvent[] = [];
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath }, (e) => events.push(e), first, mkRotation(next) as never);
    const warnings = events.filter((e) => e.type === 'warning').map((e) => (e as { message: string }).message);
    const opts = runGithubIssue.mock.calls.at(-1)![1] as Record<string, unknown>;
    if (mark === undefined) {
      expect(opts.paidFallback).toBeUndefined();
      expect(warnings.some((m) => m.includes('moved to paid usage'))).toBe(false);
    } else {
      expect(opts.paidFallback).toBe(mark);
      expect(warnings).toContain('moved to paid usage: Key B, subscription accounts were cooling');
    }
  });

  it('one account rescued in-run by a [codex] chain: the next run still starts and carries the chain', async () => {
    const { createCredentialService } = await import('../hub/credentials.js');
    const svc = createCredentialService(await plainRepo());
    await svc.store.putAccount('instance', { name: 'Only', type: 'api-key', value: 'sk-ant-only' });
    await svc.store.put('instance', 'CODEX_API_KEY', 'ck');
    const repoPath = await plainRepo();
    const params = { issueRef: 'o/r#1', repoPath, provider: 'claude', fallbackProvider: 'codex' };
    // Run 1: the engine's fallback rescued the Claude limit, so the run cools its account (no other account to rotate to).
    const first = await svc.resolveForRun(undefined, 'claude', ['codex']);
    runGithubIssue.mockImplementationOnce(async (_ref: unknown, opts: { onCredentialCooled?: (until: Date) => Promise<void> }) => {
      await opts.onCredentialCooled?.(new Date(Date.now() + 3600_000));
      return { prUrl: 'https://example/pr/1' };
    });
    await productionDeps(process.env).createRun(params, () => {}, first, svc.rotationFor(undefined, 'claude', first));
    expect((await svc.accountViews('instance'))[0]?.coolingUntil).toBeDefined();
    // Run 2: not refused; it starts with the chain so the engine moves to codex.
    const second = await svc.resolveForRun(undefined, 'claude', ['codex']);
    await expect(productionDeps(process.env).createRun(params, () => {}, second, svc.rotationFor(undefined, 'claude', second))).resolves.toEqual({ prUrl: 'https://example/pr/1' });
    expect(runGithubIssue.mock.calls.at(-1)![1]).toMatchObject({ fallbackProvider: 'codex' });
  });

  it('chain warnings are emitted once per run, not again on the next account', async () => {
    // A host (CI runner, factory sandbox) may hold Codex/Cursor keys, which would fund the entries.
    for (const name of ['CODEX_AUTH_JSON', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'CURSOR_API_KEY']) vi.stubEnv(name, '');
    const repoPath = await plainRepo();
    runGithubIssue.mockImplementationOnce(async () => {
      throw new CredentialLimited(new ProviderLimitError('limit'), new Date(Date.now() + 3600_000));
    });
    const events: RunEvent[] = [];
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, provider: 'claude', fallbackProvider: 'cursor,codex' }, (e) => events.push(e), credA, mkRotation(credB) as never);
    const chain = events.flatMap((e) => (e.type === 'warning' && e.message.startsWith('fallback entry') ? [e.message] : []));
    // credA funds neither entry (the run-start re-check drops both): one warning each, from the first attempt only.
    expect(chain).toEqual(['fallback entry cursor skipped: no stored credential for it', 'fallback entry codex skipped: no stored credential for it']);
    expect(runGithubIssue).toHaveBeenCalledTimes(2);
  });

  it('the last free account cooled by another run between hasNext() and limited(): the run retries with the chain taking over', async () => {
    const repoPath = await plainRepo();
    const withCodex = { ...credA, env: { ...credA.env, CODEX_API_KEY: 'ck' } };
    runGithubIssue.mockImplementationOnce(async () => {
      throw new CredentialLimited(new ProviderLimitError('limit'), new Date(Date.now() + 1000));
    });
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, provider: 'claude', fallbackProvider: 'codex' }, () => {}, withCodex, mkRotation(undefined) as never);
    expect(runGithubIssue).toHaveBeenCalledTimes(2);
    const opts = runGithubIssue.mock.calls.at(-1)![1] as { fallbackProvider?: string; credentialRotation: { hasNext: () => Promise<boolean> } };
    expect(opts.fallbackProvider).toBe('codex');
    await expect(opts.credentialRotation.hasNext()).resolves.toBe(false);
  });

  it('with every account out, the original limit error escapes (the run parks)', async () => {
    const repoPath = await plainRepo();
    const limit = new ProviderLimitError('limit');
    runGithubIssue.mockImplementationOnce(async () => {
      throw new CredentialLimited(limit, new Date(Date.now() + 1000));
    });
    await expect(productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath }, () => {}, credA, mkRotation(undefined) as never)).rejects.toBe(limit);
  });
});

describe('createRun with a hub fallback chain', () => {
  it('passes fallbackProvider/fallbackModel into RunOptions and the auth choice; checkRun accepts the same params', async () => {
    const repoPath = await plainRepo();
    const deps = productionDeps(process.env);
    const credential = { source: 'instance' as const, env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', CODEX_API_KEY: 'ck', CURSOR_API_KEY: 'cu' } };
    const params = { issueRef: 'o/r#1', repoPath, provider: 'claude', fallbackProvider: 'codex,cursor', fallbackModel: 'gpt-6-sol,' };
    await expect(deps.checkRun!(params, credential)).resolves.toBeUndefined();
    await expect(deps.createRun(params, () => {}, credential)).resolves.toEqual({ prUrl: 'https://example/pr/1' });
    const [, opts] = runGithubIssue.mock.calls[0] ?? [];
    expect(opts).toMatchObject({ provider: 'claude', fallbackProvider: 'codex,cursor', fallbackModel: 'gpt-6-sol,' });
    expect(githubDepsFromEnv).toHaveBeenCalledWith(repoPath, undefined, expect.objectContaining({ fallbackProvider: 'codex,cursor' }), expect.anything(), expect.any(Object));
  });

  // The Hub plans the run (hub/run-funding.ts) and deps runs the plan: the chain, the warnings and the trimmed credential.
  const planned = async (repoPath: string, chain: { provider: string; model?: string }[], credential: RunCredential, cfg: Record<string, unknown> = {}): Promise<{ params: CreateRunParams; credential: RunCredential | undefined }> => {
    const { fundingParams, planRunFunding } = await import('../hub/run-funding.js');
    const credentials = { resolveForRun: async () => credential, rotationFor: () => undefined } as unknown as CredentialService;
    const funding = await planRunFunding({ configDir: repoPath, repoPath, cfg: { ...cfg, fallbackChain: chain }, user: undefined, provider: 'claude', credentials, hostEnv: { CURSOR_API_KEY: 'host-cursor' } });
    return { params: { issueRef: 'o/r#1', repoPath, provider: 'claude', ...fundingParams(funding) }, credential: funding.credential };
  };

  it('an entry the user credential cannot fund is dropped with a warning, never refusing the run', async () => {
    const repoPath = await plainRepo();
    const deps = productionDeps(process.env);
    const events: RunEvent[] = [];
    const credential = { source: 'user' as const, env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', CODEX_API_KEY: 'ck' } };
    const plan = await planned(repoPath, [{ provider: 'cursor' }, { provider: 'codex' }], credential);
    await expect(deps.createRun(plan.params, (e) => events.push(e), plan.credential)).resolves.toEqual({ prUrl: 'https://example/pr/1' });
    const [, opts] = runGithubIssue.mock.calls[0] ?? [];
    expect(opts).toMatchObject({ fallbackProvider: 'codex' });
    expect(events).toContainEqual({ type: 'warning', message: 'fallback entry cursor skipped: no stored credential for it' });
  });

  it('a skipped Codex write-back notice reaches the run log as a warning', async () => {
    const repoPath = await plainRepo();
    const events: RunEvent[] = [];
    const codexWriteBack = vi.fn(async (): Promise<string | void> => 'Codex login not written back: re-login may be needed');
    const credential = { source: 'instance' as const, env: { CODEX_AUTH_JSON: '{}' }, codexWriteBack };
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, provider: 'codex' }, (e) => events.push(e), credential);
    const [, opts] = runGithubIssue.mock.calls.at(-1) ?? [];
    await (opts as { codexWriteBack: (j: string) => Promise<void> }).codexWriteBack('{"x":1}');
    expect(codexWriteBack).toHaveBeenCalledWith('{"x":1}');
    expect(events).toContainEqual({ type: 'warning', message: 'Codex login not written back: re-login may be needed' });
  });

  it('the run env carries only the keys of the chain entries it keeps', async () => {
    const repoPath = await plainRepo();
    const credential = { source: 'user' as const, env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', CODEX_API_KEY: 'ck', ZAI_API_KEY: 'zk' } };
    const both = await planned(repoPath, [{ provider: 'cursor' }, { provider: 'codex' }], { ...credential, env: { ...credential.env, CURSOR_API_KEY: 'cu' } });
    await productionDeps(process.env).createRun(both.params, () => {}, both.credential);
    const kept = (githubDepsFromEnv.mock.calls.at(-1) as unknown[])[3] as NodeJS.ProcessEnv;
    expect(kept.CURSOR_API_KEY).toBe('cu');
    // A lone zai entry is dropped, and so is its stored key.
    const lone = await planned(repoPath, [{ provider: 'zai' }], credential);
    await productionDeps(process.env).createRun(lone.params, () => {}, lone.credential);
    const env = (githubDepsFromEnv.mock.calls.at(-1) as unknown[])[3] as NodeJS.ProcessEnv;
    expect(env.ZAI_API_KEY).toBeUndefined();
    expect(env.CODEX_API_KEY).toBe('ck');
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-ant-oat01-x');
  });

  it('a dropped chain entry\'s key stays when the repo\'s reviewProvider reads it, and goes otherwise', async () => {
    const repoPath = await plainRepo();
    const credential = { source: 'user' as const, env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ZAI_API_KEY: 'zk' } };
    expect((await planned(repoPath, [{ provider: 'zai' }], credential, { reviewProvider: 'zai' })).credential?.env.ZAI_API_KEY).toBe('zk');
    expect((await planned(repoPath, [{ provider: 'zai' }], credential)).credential?.env.ZAI_API_KEY).toBeUndefined();
  });

  it.each([
    ['a lone same-transport entry [zai]', [{ provider: 'zai' }], { ZAI_API_KEY: 'zk' }, []],
    ['[zai, codex] whose codex entry has no stored key', [{ provider: 'zai' }, { provider: 'codex' }], { ZAI_API_KEY: 'zk' }, ['fallback entry codex skipped: no stored credential for it']],
  ])('Engine claude with %s: checkRun and createRun run without a fallback and warn, never refusing', async (_label, chain, keys, unfunded) => {
    const repoPath = await plainRepo();
    const deps = productionDeps(process.env);
    const events: RunEvent[] = [];
    const plan = await planned(repoPath, chain, { source: 'user' as const, env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ...keys } });
    await expect(deps.checkRun!(plan.params, plan.credential)).resolves.toBeUndefined();
    await expect(deps.createRun(plan.params, (e) => events.push(e), plan.credential)).resolves.toEqual({ prUrl: 'https://example/pr/1' });
    const [, opts] = runGithubIssue.mock.calls[0] ?? [];
    expect(opts).not.toHaveProperty('fallbackProvider');
    expect(events.filter((e) => e.type === 'warning' && e.message.startsWith('fallback entry')).map((e) => (e as { message: string }).message)).toEqual([
      ...unfunded,
      'fallback entry zai skipped: it cannot take over from the Engine alone (same provider or transport); add another entry',
    ]);
  });

  it('[zai, codex] with both funded stays a list: the engine routes it per run', async () => {
    const repoPath = await plainRepo();
    const deps = productionDeps(process.env);
    const credential = { source: 'instance' as const, env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ZAI_API_KEY: 'zk', CODEX_API_KEY: 'ck' } };
    const params = { issueRef: 'o/r#1', repoPath, provider: 'claude', fallbackProvider: 'zai,codex' };
    await expect(deps.checkRun!(params, credential)).resolves.toBeUndefined();
    await deps.createRun(params, () => {}, credential);
    const [, opts] = runGithubIssue.mock.calls[0] ?? [];
    expect(opts).toMatchObject({ fallbackProvider: 'zai,codex' });
  });

  it('a chain on the proxy-ineligible side keeps the run proxied when every entry can sit behind the proxy', async () => {
    const repoPath = await plainRepo();
    const deps = productionDeps(process.env);
    const credential = { source: 'instance' as const, env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', CODEX_API_KEY: 'ck' } };
    await deps.createRun({ issueRef: 'o/r#1', repoPath, provider: 'claude', fallbackProvider: 'codex' }, () => {}, credential);
    expect(startSandboxContext).toHaveBeenCalledWith(expect.objectContaining({ egress: true }));
  });
});

async function repoCfg(dir: '.taskcell' | '.vanguard', cfg: unknown): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'vg-deps-'));
  await mkdir(join(repo, dir), { recursive: true });
  await writeFile(join(repo, dir, 'app.json'), JSON.stringify(cfg));
  return repo;
}

describe('createRun reads verifyCmd / reviewProvider / budgetUsd from app.json', () => {
  const runOpts = async (repoPath: string): Promise<Record<string, unknown>> => {
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: 'sk-x', CODEX_AUTH_JSON: undefined });
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath }, () => {});
    return runGithubIssue.mock.calls[0]?.[1] ?? {};
  };

  for (const dir of ['.taskcell', '.vanguard'] as const) {
    it(`${dir}: set values reach the run`, async () => {
      const opts = await runOpts(await repoCfg(dir, { verifyCmd: 'make check', reviewProvider: 'codex', budgetUsd: 2.5 }));
      expect(opts).toMatchObject({ verifyCmd: 'make check', reviewProvider: 'codex', maxCostUsd: 2.5 });
    });
  }

  it('repair cap, escalate model, plan and spec model reach the run; unset ones do not', async () => {
    const opts = await runOpts(await repoCfg('.taskcell', { maxRepairIterations: 4, escalateModel: 'opus', plan: true, specModel: 'sonnet' }));
    expect(opts).toMatchObject({ maxRepairIterations: 4, escalateModel: 'opus', plan: true });
    expect(opts).not.toHaveProperty('specModel'); // the tech-spec stage runs only under `watch`
    runGithubIssue.mockClear();
    const bare = await runOpts(await repoCfg('.taskcell', { maxRepairIterations: null, escalateModel: null, plan: false, specModel: null }));
    for (const k of ['maxRepairIterations', 'escalateModel', 'plan']) expect(bare).not.toHaveProperty(k);
  });

  it('null or missing keeps the defaults', async () => {
    for (const repo of [await repoCfg('.taskcell', { verifyCmd: null, reviewProvider: null, budgetUsd: null }), await plainRepo()]) {
      runGithubIssue.mockClear();
      const opts = await runOpts(repo);
      expect(opts).not.toHaveProperty('verifyCmd');
      expect(opts).not.toHaveProperty('reviewProvider');
      expect(opts).not.toHaveProperty('maxCostUsd');
    }
  });

  it('an unknown reviewProvider in a legacy repo names .vanguard/app.json', async () => {
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined });
    const repoPath = await repoCfg('.vanguard', { reviewProvider: 'bogus' });
    await expect(productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath }, () => {})).rejects.toThrow(/set in the project's \.vanguard\/app\.json/);
  });

  it('an unknown reviewProvider fails the run as bad-request, naming .taskcell/app.json', async () => {
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined });
    const repoPath = await repoCfg('.taskcell', { reviewProvider: 'bogus' });
    const run = productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath }, () => {});
    await expect(run).rejects.toBeInstanceOf(BadRequestError);
    await expect(run).rejects.toThrow(/reviewProvider "bogus" is set in the project's \.taskcell\/app\.json/);
    expect(beginRun).not.toHaveBeenCalled();
    expect(runGithubIssue).not.toHaveBeenCalled();
  });

  it('a bad primary provider is not blamed on app.json, even when the reviewProvider is valid', async () => {
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined });
    const repoPath = await repoCfg('.taskcell', { reviewProvider: 'claude' });
    const run = productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath, provider: 'bogus' }, () => {});
    await expect(run).rejects.toBeInstanceOf(BadRequestError);
    await expect(run).rejects.not.toThrow(/app\.json/);
  });
});

describe('createRun budgetUsd above the ceiling', () => {
  it('is clamped to the ceiling, never uncapped', async () => {
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined });
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath: await repoCfg('.taskcell', { budgetUsd: 1000 }) }, () => {});
    expect(runGithubIssue.mock.calls[0]?.[1]).toMatchObject({ maxCostUsd: 25 });
  });
});

describe('createRun budgetUsd 0', () => {
  it('falls back to the pipeline default cap (the editor placeholder), not a zero budget', async () => {
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: undefined });
    await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath: await repoCfg('.taskcell', { budgetUsd: 0 }) }, () => {});
    // No maxCostUsd → the pipeline applies its default cap (DEFAULT_RUN_MAX_COST_USD for repairs, see run-execution).
    expect(runGithubIssue).toHaveBeenCalledTimes(1);
    expect(runGithubIssue.mock.calls[0]?.[1]).not.toHaveProperty('maxCostUsd');
  });
});

describe('createRun: a skills registry that cannot load', () => {
  const lock = JSON.stringify({ skills: 'no' });

  it('names no host path on a run with no stage skills, and costs nothing', async () => {
    const repoPath = await plainRepo();
    const dir = join(repoPath, 'no-such-dir');
    setEnv({ SKILLS_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-test' });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const error: unknown = await productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath }, () => {}).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BadRequestError);
      expect((error as Error).message).toBe('Skills cannot be listed: the skills directory cannot be read; see the hub log.');
      expect(log).toHaveBeenCalledWith(expect.stringContaining(dir));
      expect(startSandboxContext).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      await rm(repoPath, { recursive: true, force: true });
    }
  });

  it('maps a load error raised by the run itself (a PR head, or a dir that broke after the check)', async () => {
    const repoPath = await plainRepo();
    setEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-test' });
    await mkdir(join(repoPath, '.github', 'vanguard-skills'), { recursive: true });
    runGithubIssue.mockImplementationOnce(async () => {
      await writeFile(join(repoPath, '.github', 'vanguard-skills', 'skills.lock.json'), lock);
      await skillRegistryForRun(undefined, repoPath);
      return { prUrl: 'unreachable' };
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(productionDeps(process.env).createRun({ issueRef: 'o/r#1', repoPath }, () => {})).rejects.toThrow(
        new BadRequestError('Skills cannot be listed: a skills.lock.json is invalid or does not match its skills; see the hub log.'),
      );
    } finally {
      log.mockRestore();
      await rm(repoPath, { recursive: true, force: true });
    }
  });
});
