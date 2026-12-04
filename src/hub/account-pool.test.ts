import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { accountPool } from './account-pool.js';
import { ScopedCredentialStore } from './credentials.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function setup(): Promise<{ pool: ReturnType<typeof accountPool>; ids: string[]; file: string }> {
  const d = await mkdtemp(join(tmpdir(), 'vanguard-pool-'));
  dirs.push(d);
  const store = new ScopedCredentialStore(d, undefined);
  const ids = [
    await store.putAccount('instance', { name: 'A', type: 'api-key', value: 'ka' }),
    await store.putAccount('instance', { name: 'B', type: 'api-key', value: 'kb' }),
    await store.putAccount('instance', { name: 'G', type: 'auth-token', value: 'kg' }),
  ];
  const file = join(d, 'credential-cooldowns.json');
  return { pool: accountPool(store, 'instance', 'instance', file), ids, file };
}

describe('accountPool', () => {
  it('picks the first free enabled account, skipping auth-token and `skip`', async () => {
    const { pool, ids } = await setup();
    const first = await pool.pick();
    expect(first.credential?.accountId).toBe(ids[0]);
    expect(first.enabled).toBe(2);
    expect((await pool.pick(new Set([ids[0]!]))).credential?.accountId).toBe(ids[1]);
    expect((await pool.pick(new Set([ids[0]!, ids[1]!]))).credential).toBeUndefined();
  });

  it('cooled accounts are skipped; all cooling reports the soonest reset', async () => {
    const { pool, ids } = await setup();
    const later = new Date(Date.now() + 120_000);
    const sooner = new Date(Date.now() + 60_000);
    await pool.cool(ids[0]!, later);
    expect((await pool.pick()).credential?.accountId).toBe(ids[1]);
    await pool.cool(ids[1]!, sooner);
    const none = await pool.pick();
    expect(none.credential).toBeUndefined();
    expect(none.resets?.getTime()).toBe(sooner.getTime());
    expect(none.soonest?.accountId).toBe(ids[1]);
    expect((await pool.views()).filter((v) => v.coolingUntil !== undefined)).toHaveLength(2);
  });

  it('concurrent cooling writes are all kept, under the unchanged key format', async () => {
    const { pool, ids, file } = await setup();
    const until = new Date(Date.now() + 60_000);
    await Promise.all(ids.map((id) => pool.cool(id, until)));
    const raw = await readFile(file, 'utf8');
    for (const id of ids) expect(raw).toContain(`credential:instance:${id}`);
  });

  it('rotation moves to the next account carrying the chain env', async () => {
    const { pool, ids } = await setup();
    const first = (await pool.pick()).credential!;
    const rotation = pool.rotation({ ...first, env: { ...first.env, OPENAI_API_KEY: 'x' } }, { OPENAI_API_KEY: 'x' });
    expect(await rotation.hasNext()).toBe(true);
    const next = await rotation.limited(ids[0]!, new Date(Date.now() + 60_000));
    expect(next?.accountId).toBe(ids[1]);
    expect(next?.env).toEqual({ OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'kb' });
    expect(await rotation.limited(ids[1]!, new Date(Date.now() + 60_000))).toBeUndefined();
  });
});
