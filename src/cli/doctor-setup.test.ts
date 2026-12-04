import { describe, it, expect } from 'vitest';
import { doctorSetupCommand, runSetupChecks } from './doctor-setup.js';
import { doctorCommand } from './doctor.js';
import { parseCli } from './args.js';
import type { PreflightRunner } from './preflight.js';

const ok: PreflightRunner = async () => ({ stdout: '1.0.0\n' });
const failing = (bad: string): PreflightRunner => async (name, args) => {
  if (`${name} ${args.join(' ')}`.includes(bad)) throw new Error('boom');
  return { stdout: '1.0.0' };
};

describe('doctor --setup', () => {
  it('parses without a source or label', () => {
    expect(parseCli(['doctor', '--setup'], '/w')).toEqual({ kind: 'doctor', setup: true, source: 'project', repoPath: '/w' });
    expect(parseCli(['doctor', '--setup', '--source', 'gitlab'], '/w')).toMatchObject({ setup: true, source: 'gitlab' });
  });

  it('prints one line per check and passes when all pass', async () => {
    const lines: string[] = [];
    await doctorSetupCommand('/r', { run: ok, nodeVersion: '24.1.0', log: (l) => lines.push(l) });
    expect(lines).toHaveLength(5);
    expect(lines.every((l) => l.startsWith('setup: ') && l.includes(' ok '))).toBe(true);
  });

  it('fails the tracker check when its CLI is not signed in, and passes when it is', async () => {
    const bad = await runSetupChecks('/r', { run: failing('auth status'), nodeVersion: '24.0.0', source: 'github' });
    expect(bad.find((c) => c.name === 'gh signed in')?.ok).toBe(false);
    const good = await runSetupChecks('/r', { run: ok, nodeVersion: '24.0.0', source: 'github' });
    expect(good.find((c) => c.name === 'gh signed in')?.ok).toBe(true);
  });

  it('accepts LINEAR_API_KEY for linear, else needs a CLI login', async () => {
    const find = (cs: Awaited<ReturnType<typeof runSetupChecks>>) => cs.find((c) => c.name === 'linear signed in')?.ok;
    const base = { run: failing('auth token'), nodeVersion: '24.0.0', source: 'linear' as const };
    expect(find(await runSetupChecks('/r', { ...base, env: { LINEAR_API_KEY: 'k' } }))).toBe(true);
    expect(find(await runSetupChecks('/r', { ...base, env: {} }))).toBe(false);
  });

  it('falls back to the legacy sandbox image tag like preflight', async () => {
    const run: PreflightRunner = async (name, args) => {
      if (args.includes('taskcell-sandbox:latest')) throw new Error('no such image');
      return { stdout: '' };
    };
    const c = (await runSetupChecks('/r', { run, nodeVersion: '24.0.0', env: {} })).find((x) => x.name === 'sandbox image');
    expect(c).toMatchObject({ ok: true, detail: 'vanguard-sandbox:latest' });
  });

  it('probes a hosted hub: dns, sign-in redirect, rpc 401', async () => {
    const calls: { url: string; method?: string }[] = [];
    const mk = (root: number, rpc: number) => async (url: string, init: { method?: string }) => {
      calls.push({ url, ...(init.method !== undefined ? { method: init.method } : {}) });
      return url.endsWith('/rpc/list_projects')
        ? { status: init.method === 'POST' ? rpc : 405, headers: { get: () => null } }
        : { status: root, headers: { get: () => '/sign-in' } };
    };
    const ip = async (): Promise<string[]> => ['203.0.113.7'];
    const hub = (fetch: ReturnType<typeof mk>, lookup: (h: string) => Promise<string[]> = ip, extra: { hubUrl?: string; hubIp?: string } = {}) =>
      runSetupChecks('/r', { run: ok, nodeVersion: '24.0.0', hubUrl: 'https://h.example.com/', fetch, lookup, ...extra });
    const good = (await hub(mk(302, 401), ip, { hubIp: '203.0.113.7' })).filter((c) => c.name.startsWith('hub'));
    expect(good.map((c) => [c.name, c.ok])).toEqual([['hub dns', true], ['hub sign-in redirect', true], ['hub rpc auth', true]]);
    expect(calls.find((c) => c.url.endsWith('/rpc/list_projects'))?.method).toBe('POST');
    const bad = (await hub(mk(200, 200))).filter((c) => c.name.startsWith('hub') && !c.ok);
    expect(bad.map((c) => c.name)).toEqual(['hub sign-in redirect', 'hub rpc auth']);
    const dns = (await hub(mk(302, 401), async () => { throw new Error('ENOTFOUND'); })).filter((c) => c.name.startsWith('hub'));
    expect(dns).toHaveLength(1);
    expect(dns[0]?.ok).toBe(false);
  });

  it('fails the hub dns check when the name resolves elsewhere than --hub-ip', async () => {
    const fetch = async () => ({ status: 302, headers: { get: () => '/sign-in' } });
    const checks = (await runSetupChecks('/r', { run: ok, nodeVersion: '24.0.0', hubUrl: 'https://h.example.com', hubIp: '203.0.113.7', fetch, lookup: async () => ['198.51.100.1'] }))
      .filter((c) => c.name.startsWith('hub'));
    expect(checks).toEqual([{ name: 'hub dns', ok: false, detail: 'h.example.com -> 198.51.100.1, expected 203.0.113.7' }]);
  });

  it('refuses a plain-http hub url', async () => {
    const checks = (await runSetupChecks('/r', { run: ok, nodeVersion: '24.0.0', hubUrl: 'http://h.example.com', lookup: async () => ['203.0.113.7'] }))
      .filter((c) => c.name.startsWith('hub'));
    expect(checks).toEqual([{ name: 'hub url', ok: false, detail: 'not https: http://h.example.com' }]);
  });

  it('fails with one FAIL line per failed check', async () => {
    const lines: string[] = [];
    await expect(
      doctorSetupCommand('/r', { run: failing('image inspect'), nodeVersion: '22.0.0', log: (l) => lines.push(l) }),
    ).rejects.toThrow(/setup checks failed/);
    expect(lines.filter((l) => l.includes('FAIL')).map((l) => l.split(' ')[1])).toEqual(['node', 'sandbox']);
  });

  it('is what doctorCommand runs for --setup', async () => {
    const lines: string[] = [];
    await doctorCommand({ kind: 'doctor', setup: true, source: 'project', repoPath: '/r' }, { run: failing('docker info'), nodeVersion: '24.0.0', log: (l) => lines.push(l) }).then(
      () => expect.unreachable(),
      (e: Error) => expect(e.message).toMatch(/setup checks failed/),
    );
    expect(lines.some((l) => l.includes('docker FAIL'))).toBe(true);
  });
});
