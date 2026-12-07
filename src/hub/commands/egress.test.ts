import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { Caller } from '../teams.js';
import { projectEgressHosts } from '../../core/egress-hosts.js';
import { dispatchRpc, makeCtx, tmpRepo } from '../test-kit.js';

const member: Caller = { user: { id: 'mia', email: 'mia@x.test', name: 'mia', emailVerified: false }, owner: false };

test('only the owner can add or remove a project egress host; a member is refused', async () => {
  const repo = await tmpRepo();
  const { ctx } = await makeCtx(repo);
  await expect(dispatchRpc(ctx, 'allow_egress_host', { repoPath: repo, host: 'mirror.example.com' }, member)).rejects.toThrow(/only the hub owner/);
  expect(await projectEgressHosts(repo)).toEqual([]);
  await dispatchRpc(ctx, 'allow_egress_host', { repoPath: repo, host: 'Mirror.Example.com' });
  expect(await projectEgressHosts(repo)).toEqual(['mirror.example.com']);
  await expect(dispatchRpc(ctx, 'remove_egress_host', { repoPath: repo, host: 'mirror.example.com' }, member)).rejects.toThrow(/only the hub owner/);
  expect(await projectEgressHosts(repo)).toEqual(['mirror.example.com']);
  expect(await dispatchRpc(ctx, 'list_egress_hosts', { repoPath: repo })).toMatchObject({ unusedDays: 30, hosts: [{ host: 'mirror.example.com', unused: false }] });
  await dispatchRpc(ctx, 'remove_egress_host', { repoPath: repo, host: 'mirror.example.com' });
  expect(await projectEgressHosts(repo)).toEqual([]);
});

test('an invalid host is refused before it is stored', async () => {
  const repo = await tmpRepo();
  const { ctx } = await makeCtx(repo);
  for (const host of ['*.example.com', 'u:p@example.com', '10.0.0.1', '169.254.169.254', 'example.com:22']) {
    await expect(dispatchRpc(ctx, 'allow_egress_host', { repoPath: repo, host })).rejects.toThrow();
  }
  await expect(readFile(join(repo, '.taskcell', 'egress-hosts.json'), 'utf8')).rejects.toThrow();
});
