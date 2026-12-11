import { test, expect, vi } from 'vitest';
import { createServer } from 'node:net';
import { mkdtemp, readdir, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalizeEgressHost, projectEntryFor, resolveConnectTarget } from './egress-allow.mjs';
import {
  allowProjectHost, applyProjectEgress, listProjectHostNames, listProjectHosts, removeProjectHost,
  finishRunProjectEgress, MAX_PROJECT_HOSTS, stampProjectHostsUsed, stampRunProjectEgress, STALE_AFTER_MS, TooManyProjectHostsError,
} from './project-hosts.js';
import { LLM_PROXY_SIDECAR_HOSTS } from './egress-proxy.js';
import { scopeToRun } from './egress-refusals.js';
import { localEgressEnclave, proxyAuthOf, rawProxyRequest } from './egress-sidecar.fixture.js';

const tmp = (): Promise<string> => mkdtemp(join(tmpdir(), 'taskcell-egress-hosts-'));
const publicDns = async () => [{ address: '93.184.216.34' }];

test('hostnames are validated and normalized before storage', () => {
  expect(normalizeEgressHost('  Cdn.Example.COM ')).toBe('cdn.example.com');
  expect(normalizeEgressHost('93.184.216.34')).toBe('93.184.216.34');
  for (const bad of ['*.example.com', 'user:pw@example.com', 'example.com:8443', 'https://example.com', 'example.com/x', 'localhost', '127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.0.1', '127.1', '0x7f.1', '[::1]', '::1', 'a b.example', 'example.com.', '', 5, undefined]) {
    expect(normalizeEgressHost(bad), String(bad)).toBeUndefined();
  }
});

test('a parent-domain allowance never re-opens a proxy-owned upstream, in any spelling', async () => {
  const reserved = LLM_PROXY_SIDECAR_HOSTS;
  expect(reserved).toEqual(expect.arrayContaining(['api.openai.com', 'chatgpt.com', 'auth.openai.com']));
  for (const host of ['api.openai.com', 'API.OpenAI.com', 'api.openai.com.', 'x.api.openai.com', 'auth.openai.com', 'Auth.OpenAI.com.']) {
    expect(projectEntryFor(host, ['openai.com'], reserved), host).toBeUndefined();
    expect(projectEntryFor(host, ['api.openai.com'], reserved), host).toBeUndefined();
    expect(await resolveConnectTarget(`${host}:443`, ['github.com'], [], publicDns, { projectHosts: ['openai.com'], reserved }), host).toBeUndefined();
  }
  // The same entry still opens an unrelated name under the parent, and the entry is reported for the usage stamp.
  expect(await resolveConnectTarget('files.openai.com:443', ['github.com'], [], publicDns, { projectHosts: ['openai.com'], reserved })).toMatchObject({ host: 'files.openai.com', projectEntry: 'openai.com' });
  // Without a reserved list (no --llm-proxy) the entry opens it.
  expect(await resolveConnectTarget('api.openai.com:443', ['github.com'], [], publicDns, { projectHosts: ['openai.com'] })).toMatchObject({ projectEntry: 'openai.com' });
  // Allowances still go through the port and private-address rules.
  expect(await resolveConnectTarget('cdn.example:8443', [], [], publicDns, { projectHosts: ['cdn.example'] })).toBeUndefined();
  expect(await resolveConnectTarget('cdn.example:443', [], [], async () => [{ address: '10.0.0.5' }], { projectHosts: ['cdn.example'] })).toBeUndefined();
  // A base-allowlisted host carries no project entry (it is not stamped).
  expect((await resolveConnectTarget('github.com:443', ['github.com'], [], publicDns, { projectHosts: ['github.com'] }))?.projectEntry).toBeUndefined();
});

test('permission files and usage stamps are separate: a stamp never resurrects or rewrites a removal', async () => {
  const dir = await tmp();
  await allowProjectHost(dir, '/repo/a', 'cdn.example');
  await allowProjectHost(dir, '/repo/b', 'other.example');
  expect(await listProjectHostNames(dir, '/repo/a')).toEqual(['cdn.example']);
  // A stale worker stamps after the owner removed the host: nothing comes back.
  await removeProjectHost(dir, '/repo/a', 'cdn.example');
  await stampProjectHostsUsed(dir, '/repo/a', ['cdn.example']);
  expect(await listProjectHostNames(dir, '/repo/a')).toEqual([]);
  expect(await listProjectHosts(dir, '/repo/a')).toEqual([]);
  // A stamp for a live host leaves the permission record alone and is read back.
  await stampProjectHostsUsed(dir, '/repo/b', ['other.example'], new Date('2026-01-02T00:00:00Z'));
  expect(await listProjectHosts(dir, '/repo/b', new Date('2026-01-03T00:00:00Z'))).toMatchObject([{ host: 'other.example', lastUsedAt: '2026-01-02T00:00:00.000Z', stale: false }]);
  await expect(allowProjectHost(dir, '/repo/a', '*.example')).rejects.toThrow();
});

test('hosts no run used for a while are flagged, never removed', async () => {
  const dir = await tmp();
  const t0 = new Date('2026-01-01T00:00:00Z');
  await allowProjectHost(dir, '/r', 'old.example', 'owner', t0);
  await allowProjectHost(dir, '/r', 'used.example', 'owner', t0);
  const later = new Date(t0.getTime() + STALE_AFTER_MS + 1000);
  await stampProjectHostsUsed(dir, '/r', ['used.example'], new Date(later.getTime() - 1000));
  const list = await listProjectHosts(dir, '/r', later);
  expect(list.map((h) => [h.host, h.stale])).toEqual([['old.example', true], ['used.example', false]]);
  expect(await listProjectHostNames(dir, '/r')).toHaveLength(2);
});

test('each run reads the current permissions: an approval and a removal apply to the next run', async () => {
  const dir = await tmp();
  const seen: string[][] = [];
  const ctx = { runProject: { allow: async (hosts: readonly string[]) => { seen.push([...hosts]); }, used: async () => [], release: async () => {} } };
  await applyProjectEgress(ctx, '/r', dir);
  await allowProjectHost(dir, '/r', 'cdn.example');
  await applyProjectEgress(ctx, '/r', dir);
  await removeProjectHost(dir, '/r', 'cdn.example');
  await applyProjectEgress(ctx, '/r', dir);
  expect(seen).toEqual([['cdn.example'], []]);
});

test('a run whose project has no grants makes no registration, usage or release call', async () => {
  const calls: string[] = [];
  const ctx = { runProject: { allow: async () => { calls.push('allow'); }, used: async () => { calls.push('used'); return []; }, release: async () => { calls.push('release'); } } };
  const dir = await tmp();
  await applyProjectEgress(ctx, '/r', dir);
  await finishRunProjectEgress(ctx, '/r', dir);
  expect(calls).toEqual([]);
});

test('a non-empty registration that fails is still released', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const calls: string[] = [];
  const ctx = { runProject: { allow: async () => { calls.push('allow'); throw new Error('lost reply'); }, used: async () => { calls.push('used'); return []; }, release: async () => { calls.push('release'); } } };
  const dir = await tmp();
  await allowProjectHost(dir, '/r', 'cdn.example');
  await applyProjectEgress(ctx, '/r', dir);
  await finishRunProjectEgress(ctx, '/r', dir);
  expect(calls).toEqual(['allow', 'used', 'release']);
  warn.mockRestore();
});

test('a failing proxy leaves the run on the base allowlist and the usage stamp best effort', async () => {
  const dir = await tmp();
  await allowProjectHost(dir, '/r', 'cdn.example');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const ctx = { runProject: { allow: async () => { throw new Error('down'); }, used: async () => { throw new Error('down'); }, release: async () => { throw new Error('down'); } } };
  await applyProjectEgress(ctx, '/r', dir);
  await stampRunProjectEgress(ctx, '/r', dir);
  await finishRunProjectEgress(ctx, '/r', dir);
  expect(warn).toHaveBeenCalledTimes(4);
  warn.mockRestore();
  await applyProjectEgress(undefined, '/r', dir);
});

test('the proxy: two consecutive runs on one worker see the permission change between them; usage counts only real connections', async () => {
  const fixture = join(dirname(fileURLToPath(import.meta.url)), 'upstream-redirect.fixture.mjs');
  const upstream = createServer((s) => s.destroy());
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = (upstream.address() as { port: number }).port;
  const nodeOptions = `--import=${pathToFileURL(fixture).href}`;
  const open = await localEgressEnclave({ ALLOW: 'ok.example', RESERVED: 'api.openai.com', NODE_OPTIONS: nodeOptions, UPSTREAM_PORT: String(upstreamPort) });
  const dead = await localEgressEnclave({ ALLOW: 'ok.example', NODE_OPTIONS: nodeOptions, UPSTREAM_PORT: '1' });
  const dir = await tmp();
  try {
    const connect = (port: number, host: string, url: string): Promise<string> => rawProxyRequest(port, `CONNECT ${host}:443`, proxyAuthOf(url));
    // Run 1: nothing approved yet.
    const run1 = scopeToRun(open.wiring);
    await applyProjectEgress(run1, '/r', dir);
    expect(await connect(open.port, 'cdn.example', run1.proxyUrl!)).toMatch(/403/);
    expect(await run1.runProject!.used()).toEqual([]);
    // The owner approves a parent domain (and a proxy-owned upstream's parent) between runs.
    await allowProjectHost(dir, '/r', 'cdn.example');
    await allowProjectHost(dir, '/r', 'openai.com');
    const run2 = scopeToRun(open.wiring);
    await applyProjectEgress(run2, '/r', dir);
    expect(await connect(open.port, 'a.cdn.example', run2.proxyUrl!)).toMatch(/200/);
    expect(await connect(open.port, 'api.openai.com', run2.proxyUrl!)).toMatch(/403/);
    expect(await run2.runProject!.used()).toEqual(['cdn.example']);
    // Run 1 never got the allowance it was refused under; another run's credential is its own.
    expect(await connect(open.port, 'cdn.example', run1.proxyUrl!)).toMatch(/403/);
    await stampRunProjectEgress(run2, '/r', dir);
    expect((await listProjectHosts(dir, '/r')).map((h) => [h.host, h.lastUsedAt !== undefined])).toEqual([['cdn.example', true], ['openai.com', false]]);
    // Run 3 after a removal: refused again.
    await removeProjectHost(dir, '/r', 'cdn.example');
    const run3 = scopeToRun(open.wiring);
    await applyProjectEgress(run3, '/r', dir);
    expect(await connect(open.port, 'cdn.example', run3.proxyUrl!)).toMatch(/403/);
    // An allowed host whose upstream connection fails is not stamped.
    const bad = scopeToRun(dead.wiring);
    await bad.runProject!.allow(['cdn.example']);
    await Promise.race([connect(dead.port, 'cdn.example', bad.proxyUrl!), new Promise((r) => setTimeout(r, 1000))]);
    expect(await bad.runProject!.used()).toEqual([]);
  } finally {
    await open.stop();
    await dead.stop();
    upstream.close();
  }
  expect((await readdir(dir)).length).toBeGreaterThan(0);
});

test('the hub (realpath) and a worker (relative or symlinked --repo) read and stamp the same grants', async () => {
  const dir = await tmp();
  const repo = await realpath(await tmp());
  const link = join(await tmp(), 'link');
  await symlink(repo, link);
  await allowProjectHost(dir, repo, 'cdn.example');
  expect(await listProjectHostNames(dir, relative(process.cwd(), repo))).toEqual(['cdn.example']);
  expect(await listProjectHostNames(dir, link)).toEqual(['cdn.example']);
  await stampProjectHostsUsed(dir, link, ['cdn.example'], new Date('2026-01-02T00:00:00Z'));
  expect((await listProjectHosts(dir, repo))[0]?.lastUsedAt).toBe('2026-01-02T00:00:00.000Z');
});

test('a 253-character hostname is stored, listed, stamped and removed (fixed-length file names)', async () => {
  const dir = await tmp();
  const host = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
  expect(host).toHaveLength(253);
  expect(normalizeEgressHost(host)).toBe(host);
  await allowProjectHost(dir, '/r', host);
  expect(await listProjectHostNames(dir, '/r')).toEqual([host]);
  await stampProjectHostsUsed(dir, '/r', [host]);
  expect((await listProjectHosts(dir, '/r'))[0]).toMatchObject({ host, stale: false });
  await removeProjectHost(dir, '/r', host);
  expect(await listProjectHostNames(dir, '/r')).toEqual([]);
});

test('the proxy keeps a live run\'s grants until it is released, refuses new runs when full, and empty lists take no slot', async () => {
  const fixture = join(dirname(fileURLToPath(import.meta.url)), 'upstream-redirect.fixture.mjs');
  const upstream = createServer((sock) => sock.destroy());
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const open = await localEgressEnclave({ ALLOW: 'ok.example', NODE_OPTIONS: `--import=${pathToFileURL(fixture).href}`, UPSTREAM_PORT: String((upstream.address() as { port: number }).port) });
  try {
    const live = scopeToRun(open.wiring);
    await live.runProject!.allow(['cdn.example']);
    // Many later runs that need no allowance never evict it.
    for (let i = 0; i < 70; i += 1) await scopeToRun(open.wiring).runProject!.allow([]);
    // Fill the remaining slots with runs that do have allowances; the next one is refused, not the live one evicted.
    const fillers = [];
    for (let i = 0; i < 63; i += 1) {
      const r = scopeToRun(open.wiring);
      await r.runProject!.allow(['x.example']);
      fillers.push(r);
    }
    await expect(scopeToRun(open.wiring).runProject!.allow(['y.example'])).rejects.toThrow(/project hosts/);
    expect(await rawProxyRequest(open.port, 'CONNECT cdn.example:443', proxyAuthOf(live.proxyUrl!))).not.toMatch(/403/);
    // Releasing frees a slot and drops that run's grants.
    await live.runProject!.release();
    expect(await rawProxyRequest(open.port, 'CONNECT cdn.example:443', proxyAuthOf(live.proxyUrl!))).toMatch(/403/);
    await scopeToRun(open.wiring).runProject!.allow(['y.example']);
    await Promise.all(fillers.map((r) => r.runProject!.release()));
  } finally {
    await open.stop();
    upstream.close();
  }
}, 60_000);

test('a failed release is retried, and warns only once every attempt failed', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let calls = 0;
  const flaky = { runProject: { allow: async () => {}, used: async () => [], release: async () => { calls += 1; if (calls < 3) throw new Error('busy'); } } };
  const d = await tmp();
  await allowProjectHost(d, '/r', 'cdn.example');
  await applyProjectEgress(flaky, '/r', d);
  await finishRunProjectEgress(flaky, '/r', d);
  expect([calls, warn.mock.calls.length]).toEqual([3, 0]);
  let dead = 0;
  const deadCtx = { runProject: { ...flaky.runProject, release: async () => { dead += 1; throw new Error('down'); } } };
  await applyProjectEgress(deadCtx, '/r', d);
  await finishRunProjectEgress(deadCtx, '/r', d);
  expect([dead, warn.mock.calls.length]).toEqual([3, 1]);
  warn.mockRestore();
});

test('a full proxy reclaims only a registration older than the maximum run age, oldest first', async () => {
  const fixture = join(dirname(fileURLToPath(import.meta.url)), 'upstream-redirect.fixture.mjs');
  const upstream = createServer((sock) => sock.destroy());
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const open = await localEgressEnclave({ ALLOW: 'ok.example', RUN_ALLOW_MAX_AGE_MS: '6000', NODE_OPTIONS: `--import=${pathToFileURL(fixture).href}`, UPSTREAM_PORT: String((upstream.address() as { port: number }).port) });
  try {
    const leaked = scopeToRun(open.wiring);
    await leaked.runProject!.allow(['cdn.example']);
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 63 }, () => scopeToRun(open.wiring).runProject!.allow(['x.example'])));
    expect(Date.now() - t0).toBeLessThan(5000);
    // Young registrations are never reclaimed.
    await expect(scopeToRun(open.wiring).runProject!.allow(['y.example'])).rejects.toThrow(/project hosts/);
    expect(await rawProxyRequest(open.port, 'CONNECT cdn.example:443', proxyAuthOf(leaked.proxyUrl!))).not.toMatch(/403/);
    await new Promise((r) => setTimeout(r, Math.max(0, t0 + 6100 - Date.now())));
    // Past the age, the oldest (the leaked one) gives its slot to the new run.
    const late = scopeToRun(open.wiring);
    await late.runProject!.allow(['y.example']);
    expect(await rawProxyRequest(open.port, 'CONNECT cdn.example:443', proxyAuthOf(leaked.proxyUrl!))).toMatch(/403/);
    expect(await rawProxyRequest(open.port, 'CONNECT y.example:443', proxyAuthOf(late.proxyUrl!))).not.toMatch(/403/);
  } finally {
    await open.stop();
    upstream.close();
  }
}, 60_000);

test('a project holds at most MAX_PROJECT_HOSTS hosts; re-adding one stays a no-op; the full list fits a registration', async () => {
  const dir = await tmp();
  const long = (i: number): string => `${String(i).padStart(3, '0')}${'a'.repeat(60)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
  expect(long(0)).toHaveLength(253);
  for (let i = 0; i < MAX_PROJECT_HOSTS; i += 1) await allowProjectHost(dir, '/r', long(i));
  await allowProjectHost(dir, '/r', long(0));
  await expect(allowProjectHost(dir, '/r', 'one-more.example')).rejects.toThrow(`at most ${MAX_PROJECT_HOSTS} hosts`);
  const hosts = await listProjectHostNames(dir, '/r');
  expect(hosts).toHaveLength(MAX_PROJECT_HOSTS);
  // What the proxy receives for a run: well under its 64 KiB body cap.
  expect(Buffer.byteLength(JSON.stringify({ hosts }))).toBeLessThan(64 * 1024 / 2);
  await removeProjectHost(dir, '/r', long(5));
  await allowProjectHost(dir, '/r', 'one-more.example');
  expect(await listProjectHostNames(dir, '/r')).toContain('one-more.example');
});

test('concurrent distinct additions never pass the cap', async () => {
  const dir = await tmp();
  for (let i = 0; i < MAX_PROJECT_HOSTS - 1; i += 1) await allowProjectHost(dir, '/r', `h${i}.example`);
  const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => allowProjectHost(dir, '/r', `race${i}.example`)));
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  expect(rejected).toHaveLength(4);
  for (const r of rejected) expect(r.reason).toBeInstanceOf(TooManyProjectHostsError);
  expect(await listProjectHostNames(dir, '/r')).toHaveLength(MAX_PROJECT_HOSTS);
});
