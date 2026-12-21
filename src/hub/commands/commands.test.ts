import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { readCommandModules } from '../command-codegen.js';
import { COMMAND_NAMES, HUB_AUDITED, HUB_COMMANDS, HUB_POLICY } from './index.js';
import { dispatchRpc, makeCtx, tmpRepo } from '../test-kit.js';
import { UnknownCommandError } from '../command-kit.js';
import { ForbiddenError, createCredentialService } from '../credentials.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const dir = __dirname;
const modules = readCommandModules(dir);

describe('hub command modules', () => {
  test('every feature module is in the generated index (run pnpm gen:wire)', async () => {
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && f !== 'index.ts' && !f.endsWith('.test.ts'));
    expect(modules.map((m) => `${m.file}.ts`)).toEqual(files.sort());
    for (const m of modules) {
      const mod = (await import(join(dir, `${m.file}.ts`))) as { commands: { handlers: object } };
      expect(Object.keys(mod.commands.handlers).sort(), m.file).toEqual([...m.names].sort());
    }
  });

  test('every module command is listed in COMMAND_NAMES and dispatched, with no duplicates', () => {
    const declared = modules.flatMap((m) => m.names).sort();
    expect(new Set(declared).size).toBe(declared.length);
    expect([...COMMAND_NAMES].sort()).toEqual(declared);
    expect(Object.keys(HUB_COMMANDS).sort()).toEqual(declared);
  });

  test('audit specs name only dispatched commands', () => {
    for (const name of Object.keys(HUB_AUDITED)) expect(COMMAND_NAMES).toContain(name);
  });

  test('every command declares a policy, and a write has a gate and an audit spec (or says why not)', () => {
    expect(Object.keys(HUB_POLICY).sort()).toEqual([...COMMAND_NAMES].sort());
    for (const [name, p] of Object.entries(HUB_POLICY)) {
      if (!p.write) {
        expect(p.unaudited, `${name}: a read has nothing to leave unaudited`).toBeUndefined();
        continue;
      }
      const gated = p.repo !== undefined || p.owner !== undefined || p.remote !== undefined || p.gatedBy !== undefined;
      expect(gated, `${name} writes with no gate (repo, owner, remote or gatedBy)`).toBe(true);
      const audited = Object.hasOwn(HUB_AUDITED, name);
      expect(audited || p.unaudited !== undefined, `${name} writes with no audit spec (or unaudited reason)`).toBe(true);
      expect(audited && p.unaudited !== undefined, `${name} is audited, so it needs no unaudited reason`).toBe(false);
    }
  });

  test('a repository argument is a string key, and an audit spec names a write', () => {
    for (const [name, p] of Object.entries(HUB_POLICY)) {
      if (p.repo !== undefined) expect(p.repo, name).toMatch(/^[a-zA-Z]+$/);
      if (Object.hasOwn(HUB_AUDITED, name)) expect(p.write, `${name} is audited but declared read-only`).toBe(true);
    }
  });

  test('every remote write is refused at dispatch on a non-loopback bind, before its handler runs', async () => {
    const repo = await tmpRepo();
    const { ctx } = await makeCtx(repo, { bind: { isLoopback: false, allowAdd: false } });
    const remote = Object.entries(HUB_POLICY).filter(([, p]) => p.remote === true && p.remoteWhen === undefined).map(([name]) => name);
    expect(remote).toEqual(expect.arrayContaining(['api_create_task', 'api_create_tasks', 'start_task', 'write_app_config', 'update_skill_pr']));
    for (const name of remote) await expect(dispatchRpc(ctx, name, { repoPath: repo }), name).rejects.toThrow(/non-loopback bind/);
  });

  test('owner-only commands answer 403 to a member, before the handler runs', async () => {
    const repo = await tmpRepo();
    const { ctx } = await makeCtx(repo);
    const member = { user: { id: 'u2', email: 'u2@x.test', name: 'Member' }, owner: false };
    const owned = Object.entries(HUB_POLICY).filter(([, p]) => p.owner !== undefined).map(([name]) => name);
    expect(owned).toEqual(expect.arrayContaining(['add_skill_pr', 'setup_status', 'add_project']));
    for (const name of owned) await expect(dispatchRpc(ctx, name, { repoPath: repo }, member), name).rejects.toBeInstanceOf(ForbiddenError);
  });

  test('dispatch is a lookup: an inherited property name is an unknown command', async () => {
    const { ctx } = await makeCtx(await tmpRepo());
    await expect(dispatchRpc(ctx, 'constructor', {})).rejects.toBeInstanceOf(UnknownCommandError);
  });

  describe('Claude account RPCs', () => {
    const SENTINEL = 'sk-ant-SENTINEL-do-not-leak-0123';
    const member = { user: { id: 'u2', email: 'u2@x.test', name: 'Member' }, owner: false };
    const setup = async () => {
      const { ctx } = await makeCtx(await tmpRepo());
      ctx.userCredentials = createCredentialService(await mkdtemp(join(tmpdir(), 'acct-cfg-')));
      ctx.checkClaudeCredential = async () => 'accepted';
      ctx.user = member.user;
      return ctx;
    };

    test('instance account RPCs are manager-only (403 to a member)', async () => {
      const ctx = await setup();
      const args = { provider: 'claude', name: 'A', type: 'api-key', value: SENTINEL };
      await expect(dispatchRpc(ctx, 'save_instance_account', args, member)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(dispatchRpc(ctx, 'delete_instance_account', { id: 'x' }, member)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(dispatchRpc(ctx, 'reorder_instance_accounts', { ids: [] }, member)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(dispatchRpc(ctx, 'instance_credentials_status', undefined, member)).rejects.toBeInstanceOf(ForbiddenError);
    });

    test('a new Claude token is checked on save: accepted saves clean, refused saves nothing, unreachable saves with a warning', async () => {
      const ctx = await setup();
      const args = { provider: 'claude', name: 'A', type: 'api-key', value: SENTINEL };
      const accounts = async () => ((await dispatchRpc(ctx, 'instance_credentials_status', undefined)) as { accounts: unknown[] }).accounts;
      ctx.checkClaudeCredential = async () => 'refused';
      await expect(dispatchRpc(ctx, 'save_instance_account', args)).rejects.toThrow(/copied incompletely/);
      expect(await accounts()).toHaveLength(0);
      ctx.checkClaudeCredential = async () => 'accepted';
      expect(await dispatchRpc(ctx, 'save_instance_account', args)).toMatchObject({ accepted: true });
      ctx.checkClaudeCredential = async () => 'unreachable';
      expect(await dispatchRpc(ctx, 'save_instance_account', { ...args, name: 'B' })).toMatchObject({ warning: expect.stringMatching(/did not confirm/) });
      expect(await accounts()).toHaveLength(2);
    });

    test('saves in one scope land in submission order even when the earlier probe is slower', async () => {
      const ctx = await setup();
      const { id } = (await dispatchRpc(ctx, 'save_instance_account', { provider: 'claude', name: 'A', type: 'api-key', value: 'first' })) as { id: string };
      ctx.checkClaudeCredential = async (_t, v) => {
        await new Promise((r) => setTimeout(r, v === 'slow' ? 60 : 0));
        return 'accepted';
      };
      const a = dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'A', type: 'api-key', value: 'slow' });
      const b = dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'A', type: 'api-key', value: 'fast' });
      await Promise.all([a, b]);
      const stored = await (ctx.userCredentials as { store: { accounts(s: string): Promise<{ value: string }[]> } }).store.accounts('instance');
      expect(stored[0]!.value).toBe('fast');
    });

    test('a scope holds at most four pending saves; the queue empties once they settle', async () => {
      const ctx = await setup();
      const { id } = (await dispatchRpc(ctx, 'save_instance_account', { provider: 'claude', name: 'Old', type: 'api-key', value: 'v' })) as { id: string };
      let release = (): void => {};
      const gate = new Promise<void>((r) => (release = r));
      ctx.checkClaudeCredential = async () => (await gate, 'accepted');
      const args = (name: string) => ({ provider: 'claude', name, type: 'api-key', value: 'v' });
      const queued = ['A', 'B', 'C', 'D'].map((n) => dispatchRpc(ctx, 'save_instance_account', args(n)));
      await expect(dispatchRpc(ctx, 'save_instance_account', args('E'))).rejects.toThrow(/Too many account saves/);
      // A disable carries no secret: it is never refused for a full probe queue and completes while the probes are still pending.
      await dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'Old', type: 'api-key', enabled: false });
      const stored = await (ctx.userCredentials as { store: { accounts(s: string): Promise<{ id: string; enabled: boolean }[]> } }).store.accounts('instance');
      expect(stored.find((a) => a.id === id)?.enabled).toBe(false);
      expect(stored).toHaveLength(1);
      release();
      await Promise.all(queued);
      await expect(dispatchRpc(ctx, 'save_instance_account', args('E'))).resolves.toMatchObject({ accepted: true });
    });

    test('a rename or disable made while a replacement token is being checked survives the replacement', async () => {
      const ctx = await setup();
      const { id } = (await dispatchRpc(ctx, 'save_instance_account', { provider: 'claude', name: 'Old', type: 'api-key', value: 'v1' })) as { id: string };
      let release = (): void => {};
      const gate = new Promise<void>((r) => (release = r));
      ctx.checkClaudeCredential = async () => (await gate, 'accepted');
      const replacement = dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'Old', type: 'api-key', value: 'v2', enabled: true });
      await dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'New', type: 'api-key', enabled: false });
      release();
      await replacement;
      const stored = await (ctx.userCredentials as { store: { accounts(s: string): Promise<{ name: string; enabled: boolean; value: string }[]> } }).store.accounts('instance');
      expect(stored).toEqual([expect.objectContaining({ name: 'New', enabled: false, value: 'v2' })]);
    });

    test('a rename queued in the store when the replacement is checked survives it; an older disable does not drop the replacement\'s enabled flag', async () => {
      const ctx = await setup();
      type Input = { value?: string } | (() => { value?: string });
      const store = (ctx.userCredentials as { store: { putAccount(s: string, i: Input): Promise<string>; accounts(s: string): Promise<{ id: string; name: string; enabled: boolean; value: string }[]> } }).store;
      const { id } = (await dispatchRpc(ctx, 'save_instance_account', { provider: 'claude', name: 'Old', type: 'api-key', value: 'v1' })) as { id: string };
      // Signals when a metadata write has entered the store's queue.
      const realPut = store.putAccount.bind(store);
      let metaQueued = (): void => {};
      store.putAccount = (s, i) => {
        const out = realPut(s, i);
        if (typeof i !== 'function' && i.value === undefined) metaQueued();
        return out;
      };
      let release = (): void => {};
      let gate = new Promise<void>((r) => (release = r));
      ctx.checkClaudeCredential = async () => (await gate, 'accepted');
      // Replacement first, rename after it; the probe ends while the rename is queued in the store ahead of the replacement.
      const queued = new Promise<void>((r) => (metaQueued = r));
      const replacement = dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'Old', type: 'api-key', value: 'v2', enabled: true });
      const rename = dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'New', type: 'api-key', enabled: false });
      await queued;
      release();
      await Promise.all([replacement, rename]);
      expect(await store.accounts('instance')).toEqual([expect.objectContaining({ name: 'New', enabled: false, value: 'v2' })]);
      // An earlier replacement keeps the queue open; a disable lands, then a newer replacement asks to enable: the older disable must not drop it.
      gate = new Promise<void>((r) => (release = r));
      const earlier = dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'New', type: 'api-key', value: 'v3', enabled: false });
      await dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'New', type: 'api-key', enabled: false });
      const newer = dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'New', type: 'api-key', value: 'v4', enabled: true });
      release();
      await Promise.all([earlier, newer]);
      expect(await store.accounts('instance')).toEqual([expect.objectContaining({ enabled: true, value: 'v4' })]);
    });

    test('a later edit that fails does not cost the replacement its own name and enabled flag', async () => {
      const ctx = await setup();
      type Input = { value?: string } | (() => { value?: string });
      const store = (ctx.userCredentials as { store: { putAccount(s: string, i: Input): Promise<string>; accounts(s: string): Promise<{ id: string; name: string; enabled: boolean; value: string }[]> } }).store;
      const { id } = (await dispatchRpc(ctx, 'save_instance_account', { provider: 'claude', name: 'Old', type: 'api-key', value: 'v1' })) as { id: string };
      await dispatchRpc(ctx, 'save_instance_account', { provider: 'claude', name: 'Taken', type: 'api-key', value: 'x' });
      // The clashing rename stays pending until after the token check.
      const realPut = store.putAccount.bind(store);
      let letMetaGo = (): void => {};
      const metaGate = new Promise<void>((r) => (letMetaGo = r));
      store.putAccount = async (s, i) => {
        if (typeof i !== 'function' && i.value === undefined) await metaGate;
        return realPut(s, i);
      };
      let release = (): void => {};
      const gate = new Promise<void>((r) => (release = r));
      ctx.checkClaudeCredential = async () => (await gate, 'accepted');
      const replacement = dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'Renamed', type: 'api-key', value: 'v2', enabled: false });
      const clash = dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'Taken', type: 'api-key' });
      release();
      await replacement;
      letMetaGo();
      await expect(clash).rejects.toThrow();
      expect((await store.accounts('instance')).find((a) => a.id === id)).toMatchObject({ name: 'Renamed', enabled: false, value: 'v2' });
    });

    test('a rename-only save during a token check keeps the replacement\'s explicit enable or disable', async () => {
      const ctx = await setup();
      const store = (ctx.userCredentials as { store: { accounts(s: string): Promise<{ id: string; name: string; enabled: boolean; value: string }[]> } }).store;
      const { id } = (await dispatchRpc(ctx, 'save_instance_account', { provider: 'claude', name: 'Old', type: 'api-key', value: 'v1' })) as { id: string };
      let release = (): void => {};
      const gate = new Promise<void>((r) => (release = r));
      ctx.checkClaudeCredential = async () => (await gate, 'accepted');
      const replacement = dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'Old', type: 'api-key', value: 'v2', enabled: false });
      await dispatchRpc(ctx, 'save_instance_account', { id, provider: 'claude', name: 'New', type: 'api-key' });
      release();
      await replacement;
      expect((await store.accounts('instance')).find((a) => a.id === id)).toMatchObject({ name: 'New', enabled: false, value: 'v2' });
    });

    test('user account RPCs are refused while per-user credentials are off', async () => {
      const ctx = await setup();
      await expect(dispatchRpc(ctx, 'save_user_account', { provider: 'claude', name: 'A', type: 'api-key', value: 'v' }, member)).rejects.toThrow(/turned off/);
    });

    test('a user\'s second subscription token needs acknowledgeTerms; their status then carries termsWarning', async () => {
      const ctx = await setup();
      await dispatchRpc(ctx, 'set_credential_policy', { policy: 'user-first' });
      const sub = { provider: 'claude', type: 'subscription', value: 'tok' };
      await dispatchRpc(ctx, 'save_user_account', { ...sub, name: 'One' }, member);
      await expect(dispatchRpc(ctx, 'save_user_account', { ...sub, name: 'Two' }, member)).rejects.toThrow(/acknowledgeTerms/);
      await dispatchRpc(ctx, 'save_user_account', { ...sub, name: 'Two', acknowledgeTerms: true }, member);
      expect(await dispatchRpc(ctx, 'user_credentials_status', undefined, member)).toMatchObject({ termsWarning: expect.stringMatching(/ordinary, individual usage/) });
    });

    test('audit targets name an id or "new", never the name or the value; validation rejects bad input', async () => {
      expect(HUB_AUDITED.save_instance_account!.target({ name: 'Secret name', value: SENTINEL })).toBe('credential-account:new');
      expect(HUB_AUDITED.save_instance_account!.target({ id: 'abc-1', name: 'Secret name' })).toBe('credential-account:abc-1');
      const ctx = await setup();
      await expect(dispatchRpc(ctx, 'save_instance_account', { provider: 'openai', name: 'A', type: 'api-key', value: 'v' })).rejects.toThrow(/provider/);
      await expect(dispatchRpc(ctx, 'save_instance_account', { provider: 'claude', name: 'A', type: 'nope', value: 'v' })).rejects.toThrow(/type/);
      await expect(dispatchRpc(ctx, 'save_instance_account', { provider: 'claude', name: 'A', type: 'api-key' })).rejects.toThrow(/value/);
    });

    test('no credential RPC result contains a stored secret value', async () => {
      const ctx = await setup();
      await dispatchRpc(ctx, 'set_credential_policy', { policy: 'user-first' });
      const results: unknown[] = [];
      results.push(await dispatchRpc(ctx, 'save_instance_account', { provider: 'claude', name: 'Inst', type: 'api-key', value: SENTINEL }));
      results.push(await dispatchRpc(ctx, 'save_instance_credential', { name: 'ZAI_API_KEY', value: SENTINEL }));
      results.push(await dispatchRpc(ctx, 'instance_credentials_status', undefined));
      results.push(await dispatchRpc(ctx, 'save_user_account', { provider: 'claude', name: 'Mine', type: 'api-key', value: SENTINEL }, member));
      results.push(await dispatchRpc(ctx, 'save_user_credential', { name: 'OPENAI_API_KEY', value: SENTINEL }, member));
      results.push(await dispatchRpc(ctx, 'user_credentials_status', undefined, member));
      results.push(await dispatchRpc(ctx, 'get_credential_policy', undefined));
      expect(JSON.stringify(results)).not.toContain(SENTINEL);
      expect(JSON.stringify(results)).toContain('Inst');
    });
  });
});
