import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_EGRESS_ALLOWLIST } from './egress-allow.mjs';
import { llmProxyEgressAllowlist, LLM_PROXY_SIDECAR_HOSTS } from './egress-proxy.js';

const enclaveDestroy = vi.fn(async (): Promise<void> => {});
const startEgressEnclave = vi.fn(async (_opts?: { allowlist?: readonly string[] }) => ({
  proxyUrl: 'http://vg-proxy:3128',
  network: 'vg-egr-test',
  destroy: enclaveDestroy,
}));
vi.mock('./egress-network.js', () => ({
  startEgressEnclave: (opts?: { allowlist?: readonly string[] }): Promise<unknown> => startEgressEnclave(opts),
}));
const startLlmProxy = vi.fn(async (_opts?: { upstream?: string }) => ({ url: 'http://vg-llm:8088', nonce: 'n', host: 'vg-llm', destroy: async (): Promise<void> => {} }));
vi.mock('./llm-proxy.js', () => ({
  startLlmProxy: (opts?: { upstream?: string }): Promise<unknown> => startLlmProxy(opts),
}));

const { startSandboxContext } = await import('./sandbox-context.js');
const { CliUsageError } = await import('../core/errors.js');

describe('startSandboxContext forwards the enclave\'s per-run egress hooks', () => {
  const hooks = { refusals: vi.fn(), allowRun: vi.fn(), usedRunHosts: vi.fn(), releaseRun: vi.fn() };
  it.each([
    ['no llm-proxy', { egress: true, llmProxy: false }],
    ['llm-proxy without auth (per-provider sidecars)', { egress: true, llmProxy: true, skipPrimarySidecar: true }],
    ['llm-proxy with auth', { egress: true, llmProxy: true, auth: { mode: 'subscription', token: 't' } }],
  ] as const)('%s', async (_name, opts) => {
    startEgressEnclave.mockResolvedValueOnce({ proxyUrl: 'http://vg-proxy:3128', network: 'vg-egr-test', destroy: enclaveDestroy, ...hooks } as never);
    const ctx = await startSandboxContext(opts as never);
    expect(ctx).toMatchObject({ egressRefusals: hooks.refusals, egressAllowRun: hooks.allowRun, egressUsedHosts: hooks.usedRunHosts, egressReleaseRun: hooks.releaseRun });
  });
});

describe('startSandboxContext extraEgressHosts (S6)', () => {
  beforeEach(() => startEgressEnclave.mockClear());

  it('plain --egress with no extras keeps the default allowlist (no opts — enclave defaults apply)', async () => {
    await startSandboxContext({ egress: true, llmProxy: false });
    expect(startEgressEnclave).toHaveBeenCalledWith({});
  });

  it('plain --egress + extras materializes DEFAULT_EGRESS_ALLOWLIST + the custom hosts, trusted for LAN/non-443', async () => {
    await startSandboxContext({ egress: true, llmProxy: false, extraEgressHosts: ['llm.example.com'] });
    expect(startEgressEnclave).toHaveBeenCalledWith({
      allowlist: [...DEFAULT_EGRESS_ALLOWLIST, 'llm.example.com'],
      trusted: ['llm.example.com'],
    });
  });

  it('llm-proxy mode appends extras to the sidecar-stripped allowlist', async () => {
    await startSandboxContext({
      egress: true,
      llmProxy: true,
      auth: { mode: 'subscription', token: 't' },
      extraEgressHosts: ['llm.example.com'],
    });
    expect(startEgressEnclave).toHaveBeenCalledWith({
      allowlist: [...llmProxyEgressAllowlist(), 'llm.example.com'],
      trusted: ['llm.example.com'],
      reserved: LLM_PROXY_SIDECAR_HOSTS,
    });
  });

  it('neither flag: no enclave at all', async () => {
    const ctx = await startSandboxContext({ egress: false, llmProxy: false, extraEgressHosts: ['llm.example.com'] });
    expect(startEgressEnclave).not.toHaveBeenCalled();
    expect(ctx.proxyMode).toBe(false);
  });

  it('records proxyMode from the llm-proxy flag only', async () => {
    expect((await startSandboxContext({ egress: true, llmProxy: false })).proxyMode).toBe(false);
    expect((await startSandboxContext({ egress: true, llmProxy: true, auth: { mode: 'subscription', token: 't' } })).proxyMode).toBe(true);
  });
});

describe('startSandboxContext tears the enclave down when the LLM proxy fails to start', () => {
  it('destroys the enclave (network + egress proxy) and rethrows', async () => {
    enclaveDestroy.mockClear();
    startLlmProxy.mockRejectedValueOnce(new Error('docker cp failed'));
    await expect(startSandboxContext({ egress: true, llmProxy: true, auth: { mode: 'subscription', token: 't' } })).rejects.toThrow(/docker cp failed/);
    expect(enclaveDestroy).toHaveBeenCalledTimes(1);
  });
});

describe('startSandboxContext llm-proxy upstream follows the provider table', () => {
  beforeEach(() => startLlmProxy.mockClear());
  const auth = { mode: 'subscription' as const, token: 't' };

  it('zai and openrouter hand the sidecar their own upstream', async () => {
    for (const provider of ['zai', 'openrouter']) {
      await startSandboxContext({ egress: true, llmProxy: true, auth, provider });
      expect(startLlmProxy).toHaveBeenLastCalledWith(expect.objectContaining({ upstream: provider }));
    }
  });

  it('claude, meridian and an unknown custom name leave the sidecar on api.anthropic.com', async () => {
    for (const provider of ['claude', 'meridian', 'custom:acme-gateway', undefined]) {
      await startSandboxContext({ egress: true, llmProxy: true, auth, ...(provider !== undefined ? { provider } : {}) });
      expect(startLlmProxy).toHaveBeenLastCalledWith(expect.not.objectContaining({ upstream: expect.anything() }));
    }
  });
});

describe('startSandboxContext reports the hardened read-only rootfs decision', () => {
  beforeEach(() => vi.stubEnv('TASKCELL_SANDBOX_READONLY', undefined));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('logs the opt-in note on console.log when TASKCELL_SANDBOX_READONLY is unset', async () => {
    vi.stubEnv('TASKCELL_SANDBOX_MEMORY_MB', undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await startSandboxContext({ egress: true, llmProxy: false });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('read-only rootfs off (opt-in: TASKCELL_SANDBOX_READONLY=1'));
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs the opted-in rootfs on console.log', async () => {
    vi.stubEnv('TASKCELL_SANDBOX_READONLY', '1');
    vi.stubEnv('TASKCELL_SANDBOX_MEMORY_MB', undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await startSandboxContext({ egress: true, llmProxy: false });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('read-only rootfs on (TASKCELL_SANDBOX_READONLY=1)'));
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns on console.warn when forced on with no memory limit', async () => {
    vi.stubEnv('TASKCELL_SANDBOX_READONLY', '1');
    vi.stubEnv('TASKCELL_SANDBOX_MEMORY_MB', '0');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await startSandboxContext({ egress: true, llmProxy: false });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('TASKCELL_SANDBOX_MEMORY_MB=0'));
  });

  it('logs the opted-in rootfs decision even with neither --egress nor --llm-proxy', async () => {
    vi.stubEnv('TASKCELL_SANDBOX_READONLY', '1');
    vi.stubEnv('TASKCELL_SANDBOX_MEMORY_MB', undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await startSandboxContext({ egress: false, llmProxy: false });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('read-only rootfs on (TASKCELL_SANDBOX_READONLY=1)'));
  });

  it('stays silent with neither --egress nor --llm-proxy when the rootfs is not opted in', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await startSandboxContext({ egress: false, llmProxy: false });
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('startSandboxContext --llm-proxy without a primary-sidecar credential', () => {
  beforeEach(() => {
    startLlmProxy.mockClear();
    startEgressEnclave.mockClear();
  });

  it('skipPrimarySidecar starts the enclave (sidecar-owned hosts dropped) but no primary sidecar', async () => {
    const ctx = await startSandboxContext({ egress: true, llmProxy: true, provider: 'codex', skipPrimarySidecar: true });
    expect(startLlmProxy).not.toHaveBeenCalled();
    expect(ctx.llmProxy).toBeUndefined();
    // The proxy mode is the requested flag, not whether a primary sidecar exists.
    expect(ctx.proxyMode).toBe(true);
    expect(ctx.network).toBe('vg-egr-test');
    const allowlist = startEgressEnclave.mock.calls[0]?.[0]?.allowlist ?? [];
    for (const host of ['api.anthropic.com', 'api.openai.com', 'chatgpt.com']) expect(allowlist).not.toContain(host);
  });

  it('names the provider that needs a credential, as a CliUsageError', async () => {
    for (const provider of ['claude', 'zai']) {
      const err = await startSandboxContext({ egress: true, llmProxy: true, provider }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CliUsageError);
      expect((err as Error).message).toContain(`provider "${provider}"`);
    }
    expect(startEgressEnclave).not.toHaveBeenCalled();
  });

  it('refuses without the skip (cursor, unfrontable codex), naming the provider and not asking for a Claude key', async () => {
    const err = await startSandboxContext({ egress: true, llmProxy: true, provider: 'cursor' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliUsageError);
    expect((err as Error).message).toMatch(/provider "cursor".*without --llm-proxy/);
    expect(startEgressEnclave).not.toHaveBeenCalled();
  });
});
