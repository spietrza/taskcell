import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { tmpRepo } from './test-kit.js';
import { createCredentialService, type CredentialService } from './credentials.js';
import { fundingParams, planRunFunding, recheckFunding } from './run-funding.js';
import { saveTeams } from './teams.js';

const setup = async (customProviders?: unknown[]): Promise<{ configDir: string; repo: string }> => {
  const configDir = await mkdtemp(join(tmpdir(), 'vg-funding-'));
  const repo = await tmpRepo();
  await saveTeams(configDir, [{ id: 'default', name: 'Default', members: [], repositories: [] }]);
  if (customProviders !== undefined) {
    await mkdir(join(repo, '.taskcell'), { recursive: true });
    await writeFile(join(repo, '.taskcell', 'app.json'), JSON.stringify({ customProviders }));
  }
  return { configDir, repo };
};

/** A credential service whose resolveForRun records its arguments and returns `credential`. */
const fake = (credential: { source: 'user' | 'instance'; env: Record<string, string> }): { calls: unknown[][]; credentials: CredentialService } => {
  const calls: unknown[][] = [];
  const credentials = { resolveForRun: async (...args: unknown[]) => (calls.push(args), credential), rotationFor: () => undefined } as unknown as CredentialService;
  return { calls, credentials };
};

describe('planRunFunding', () => {
  test('keeps entries with a key in the credential and drops the rest; a user run never borrows host keys', async () => {
    const { configDir, repo } = await setup();
    const cfg = { fallbackChain: [{ provider: 'codex' }, { provider: 'cursor', model: 'm1' }] };
    const user = await planRunFunding({ configDir, repoPath: repo, cfg, user: undefined, credentials: fake({ source: 'user', env: { CODEX_API_KEY: 'k', CURSOR_API_KEY: 'x' } }).credentials, hostEnv: {} });
    expect(user.chain).toEqual([{ provider: 'codex' }, { provider: 'cursor', model: 'm1' }]);
    const hosted = await planRunFunding({ configDir, repoPath: repo, cfg, user: undefined, credentials: fake({ source: 'user', env: { CODEX_API_KEY: 'k' } }).credentials, hostEnv: { CURSOR_API_KEY: 'host' } });
    expect(hosted.chain).toEqual([{ provider: 'codex' }]);
    expect(hosted.warnings).toEqual(['fallback entry cursor/m1 skipped: no stored credential for it']);
    const instance = await planRunFunding({ configDir, repoPath: repo, cfg, user: undefined, credentials: fake({ source: 'instance', env: { CODEX_API_KEY: 'k' } }).credentials, hostEnv: { CURSOR_API_KEY: 'host' } });
    expect(instance.chain).toHaveLength(2);
    expect(instance.warnings).toEqual([]);
  });

  test('without a credential service the hub env funds the chain', async () => {
    const { configDir, repo } = await setup();
    const cfg = { fallbackChain: [{ provider: 'codex' }, { provider: 'cursor' }] };
    expect((await planRunFunding({ configDir, repoPath: repo, cfg, user: undefined, hostEnv: { CODEX_API_KEY: 'h', CURSOR_API_KEY: 'h' } })).chain).toHaveLength(2);
    expect((await planRunFunding({ configDir, repoPath: repo, cfg, user: undefined, hostEnv: {} })).chain).toEqual([]);
  });

  test('a funded plain-http custom is unreachable through the egress proxy and is dropped with its own warning', async () => {
    const { configDir, repo } = await setup([{ name: 'lan', baseUrl: 'http://10.0.0.5:8080', keyEnv: 'LAN_KEY' }]);
    const cfg = { fallbackChain: [{ provider: 'codex' }, { provider: 'lan' }] };
    const plan = await planRunFunding({ configDir, repoPath: repo, cfg, user: undefined, credentials: fake({ source: 'user', env: { CODEX_API_KEY: 'k', LAN_KEY: 'k' } }).credentials, hostEnv: {} });
    expect(plan.chain).toEqual([{ provider: 'codex' }]);
    expect(plan.credential?.env.LAN_KEY).toBeUndefined();
    expect(plan.warnings[0]).toBe('fallback entry lan skipped: its http:// endpoint cannot traverse the egress proxy');
  });

  test('every account cooling: an unreachable plain-http entry does not admit the run (credential admission and planner agree)', async () => {
    const { configDir, repo } = await setup([{ name: 'lan', baseUrl: 'http://10.0.0.5:8080', keyEnv: 'LAN_KEY' }]);
    // The real service, with an empty injected host env: only stored keys fund anything.
    const svc = createCredentialService(await mkdtemp(join(tmpdir(), 'vg-funding-svc-')), [], undefined, [], {});
    const a = await svc.store.putAccount('instance', { name: 'A', type: 'api-key', value: 'sk-A' });
    await svc.rotationFor(undefined, 'claude', await svc.resolveForRun(undefined, 'claude'))!.cool(a, new Date(Date.now() + 3600_000));
    await svc.store.put('instance', 'ZAI_API_KEY', 'zk');
    await svc.store.put('instance', 'LAN_KEY', 'lk');
    // [zai, lan]: lan is funded but unreachable, so only a lone zai is left, which cannot take over: the run is refused,
    // not admitted on a chain the planner then empties.
    await expect(planRunFunding({ configDir, repoPath: repo, cfg: { fallbackChain: [{ provider: 'zai' }, { provider: 'lan' }] }, user: undefined, provider: 'claude', credentials: svc, hostEnv: svc.hostEnv })).rejects.toThrow(/cooling down/);
    // [zai, codex] with both funded is admitted and keeps both entries.
    await svc.store.put('instance', 'CODEX_API_KEY', 'ck');
    const plan = await planRunFunding({ configDir, repoPath: repo, cfg: { fallbackChain: [{ provider: 'zai' }, { provider: 'codex' }] }, user: undefined, provider: 'claude', credentials: svc, hostEnv: svc.hostEnv });
    expect(plan.credential?.accountId).toBe(a);
    expect(plan.chain).toEqual([{ provider: 'zai' }, { provider: 'codex' }]);
  });

  test('a repo custom is funded by its keyEnv; the resolver gets the customs', async () => {
    const { configDir, repo } = await setup([{ name: 'acme', baseUrl: 'https://llm.acme.test', keyEnv: 'ACME_KEY' }]);
    const cfg = { fallbackChain: [{ provider: 'codex' }, { provider: 'acme' }] };
    const { calls, credentials } = fake({ source: 'user', env: { CODEX_API_KEY: 'k', ACME_KEY: 'k' } });
    expect((await planRunFunding({ configDir, repoPath: repo, cfg, user: undefined, credentials, hostEnv: {} })).chain).toHaveLength(2);
    expect((calls[0]![3] as { name: string }[]).map((c) => c.name)).toEqual(['acme']);
  });

  test('a lone entry on the Engine or its transport slot is dropped with a warning and its key goes; a different transport stays', async () => {
    const { configDir, repo } = await setup();
    const env = { CLAUDE_CODE_OAUTH_TOKEN: 't', ZAI_API_KEY: 'z', CODEX_API_KEY: 'c' };
    const zai = await planRunFunding({ configDir, repoPath: repo, cfg: { fallbackChain: [{ provider: 'zai' }] }, user: undefined, provider: 'claude', credentials: fake({ source: 'user', env }).credentials, hostEnv: {} });
    expect(zai.chain).toEqual([]);
    expect(zai.credential?.env.ZAI_API_KEY).toBeUndefined();
    expect(zai.warnings).toEqual(['fallback entry zai skipped: it cannot take over from the Engine alone (same provider or transport); add another entry']);
    const codex = await planRunFunding({ configDir, repoPath: repo, cfg: { fallbackChain: [{ provider: 'codex' }] }, user: undefined, provider: 'claude', credentials: fake({ source: 'user', env }).credentials, hostEnv: {} });
    expect(codex.chain).toEqual([{ provider: 'codex' }]);
    expect(codex.credential?.env.ZAI_API_KEY).toBe('z');
  });

  test("a dropped entry's key stays when the reviewProvider reads it", async () => {
    const { configDir, repo } = await setup();
    const cfg = { fallbackChain: [{ provider: 'zai' }], reviewProvider: 'zai' };
    const plan = await planRunFunding({ configDir, repoPath: repo, cfg, user: undefined, provider: 'claude', credentials: fake({ source: 'user', env: { ZAI_API_KEY: 'z' } }).credentials, hostEnv: {} });
    expect(plan.chain).toEqual([]);
    expect(plan.credential?.env.ZAI_API_KEY).toBe('z');
  });

  test('a client-picked provider is the Engine: the chain is resolved and credentialed against it', async () => {
    const { configDir, repo } = await setup();
    const cfg = { provider: 'claude', fallbackChain: [{ provider: 'codex' }, { provider: 'cursor' }] };
    const saved = fake({ source: 'instance', env: {} });
    await planRunFunding({ configDir, repoPath: repo, cfg, user: undefined, credentials: saved.credentials, hostEnv: { CODEX_API_KEY: 'h', CURSOR_API_KEY: 'h' } });
    expect(saved.calls[0]!.slice(1, 3)).toEqual([undefined, ['codex', 'cursor']]);
    const picked = fake({ source: 'instance', env: {} });
    const plan = await planRunFunding({ configDir, repoPath: repo, cfg, user: undefined, provider: 'codex', credentials: picked.credentials, hostEnv: { CURSOR_API_KEY: 'h' } });
    expect(picked.calls[0]!.slice(1, 3)).toEqual(['codex', ['cursor']]);
    expect(plan.chain).toEqual([{ provider: 'cursor' }]);
  });
});

describe('recheckFunding', () => {
  test('a queued plan whose custom provider was removed before the run starts drops that entry with a warning, never refusing', async () => {
    const { configDir, repo } = await setup([{ name: 'acme', baseUrl: 'https://llm.acme.test', keyEnv: 'ACME_KEY' }]);
    const cfg = { fallbackChain: [{ provider: 'codex' }, { provider: 'acme' }] };
    const plan = await planRunFunding({ configDir, repoPath: repo, cfg, user: undefined, provider: 'claude', credentials: fake({ source: 'user', env: { CODEX_API_KEY: 'k', ACME_KEY: 'a' } }).credentials, hostEnv: {} });
    const params = { issueRef: 'o/r#1', repoPath: repo, provider: 'claude', ...fundingParams(plan) };
    // Unchanged settings: the plan passes through as is.
    expect(await recheckFunding(params, plan.credential, undefined, {})).toEqual({ params, credential: plan.credential });
    await writeFile(join(repo, '.taskcell', 'app.json'), JSON.stringify({ customProviders: [] }));
    const rechecked = await recheckFunding(params, plan.credential, undefined, {});
    expect(rechecked.params).toEqual({ issueRef: 'o/r#1', repoPath: repo, provider: 'claude', fallbackProvider: 'codex', fundingWarnings: ['fallback entry acme skipped: no stored credential for it'] });
    expect(rechecked.credential?.env.CODEX_API_KEY).toBe('k');
  });
});

describe('fundingParams', () => {
  test('serialises the chain and carries the warnings', () => {
    expect(fundingParams({ credential: undefined, rotation: undefined, chain: [], warnings: [] })).toEqual({});
    expect(fundingParams({ credential: undefined, rotation: undefined, chain: [{ provider: 'codex', model: 'm' }, { provider: 'cursor' }], warnings: ['w'] })).toEqual({ fallbackProvider: 'codex,cursor', fallbackModel: 'm,', fundingWarnings: ['w'] });
  });
});
