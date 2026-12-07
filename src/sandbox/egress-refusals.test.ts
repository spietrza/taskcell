import { test, expect, vi } from 'vitest';
import { execa } from 'execa';
import { request } from 'node:http';
import { connect } from 'node:net';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startEgressProxy } from './egress-proxy.js';
import { startEgressEnclave } from './egress-network.js';
import { REFUSAL_FILE, REFUSAL_FILE_ENV, createRefusalLog, refusedTarget } from './egress-allow.mjs';
import { refusalsSince, runRefusals } from './egress-refusals.js';
import { beginRun, readRun, runsRoot } from '../core/run-store.js';
import type { DockerRunner } from './sidecar.js';
import type { RunResult } from '../core/types.js';

test('refusedTarget keeps host:port only', () => {
  expect(refusedTarget('Evil.Example:8443')).toBe('evil.example:8443');
  expect(refusedTarget('evil.example')).toBe('evil.example:443');
  expect(refusedTarget('[fd00::1]:443')).toBe('[fd00::1]:443');
  expect(refusedTarget('http://user:pw@evil.example/path?q=secret#x', true)).toBe('evil.example:80');
  expect(refusedTarget('http://evil.example:8080/a', true)).toBe('evil.example:8080');
  expect(refusedTarget('/relative', true)).toBeUndefined();
  expect(refusedTarget('bad host:443')).toBeUndefined();
});

test('the refusal log counts and bounds distinct targets', () => {
  const log = createRefusalLog();
  log.record('a.example:443');
  log.record('a.example:443');
  log.record('b.example:443');
  expect(log.snapshot()).toEqual([{ target: 'a.example:443', count: 2 }, { target: 'b.example:443', count: 1 }]);
  for (let i = 0; i < 100; i++) log.record(`h${i}.example:443`);
  expect(log.snapshot().length).toBe(50);
  // A later host still gets a slot (the least recently refused is evicted).
  log.record('late.example:443');
  expect(log.snapshot().map((r) => r.target)).toContain('late.example:443');
  expect(log.snapshot().length).toBe(50);
});

test('the in-process proxy records refused CONNECT and plain HTTP as host:port', async () => {
  const proxy = await startEgressProxy({ allowlist: ['ok.example'] });
  try {
    await new Promise<void>((resolve, reject) => {
      const req = request({ port: proxy.port, method: 'CONNECT', path: 'evil.example:443' });
      req.on('connect', (_res, socket) => { socket.destroy(); resolve(); });
      req.on('error', reject);
      req.end();
    });
    await new Promise<void>((resolve, reject) => {
      const req = request({ port: proxy.port, method: 'GET', path: 'http://user:pw@plain.example/secret/path?token=1', headers: { 'x-secret': 'h' } }, (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', reject);
      req.end();
    });
    expect(proxy.refusals()).toEqual([{ target: 'evil.example:443', count: 1 }, { target: 'plain.example:80', count: 1 }]);
    expect(JSON.stringify(proxy.refusals())).not.toMatch(/secret|token|pw/);
  } finally {
    await proxy.close();
  }
});

async function sidecar(env: Record<string, string>, file: string): Promise<{ port: number; stop: () => Promise<void> }> {
  const server = execa('node', [join(dirname(fileURLToPath(import.meta.url)), 'egress-proxy-server.mjs')], { env: { PORT: '0', [REFUSAL_FILE_ENV]: file, ...env }, reject: false });
  const port = await new Promise<number>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no banner')), 10_000);
    let buf = '';
    server.stdout?.on('data', (c: Buffer) => {
      buf += String(c);
      const m = /egress proxy on (\d+);/.exec(buf);
      if (m?.[1] !== undefined) { clearTimeout(t); resolve(Number(m[1])); }
    });
  });
  return { port, stop: async () => { server.kill(); await server.catch(() => {}); } };
}

test('the sidecar proxy has the refusal snapshot on disk by the time the 403 is read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'egress-snap-'));
  const file = join(dir, 'refused.json');
  const { port, stop } = await sidecar({ ALLOW: 'a.example' }, file);
  try {
    await new Promise<void>((resolve, reject) => {
      const s = connect(port, '127.0.0.1', () => s.write('CONNECT evil.example:443 HTTP/1.1\r\n\r\n'));
      s.on('data', () => { s.destroy(); resolve(); });
      s.on('error', reject);
    });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ pending: 0, refusals: [{ target: 'evil.example:443', count: 1 }] });
  } finally {
    await stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a CONNECT whose DNS check is still running is marked pending, then settles into the snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'egress-snap-'));
  const file = join(dir, 'refused.json');
  // An allowlisted name that cannot resolve: the refusal is only decided after the lookup.
  const { port, stop } = await sidecar({ ALLOW: 'nx.invalid' }, file);
  try {
    const s = connect(port, '127.0.0.1', () => s.write('CONNECT nx.invalid:443 HTTP/1.1\r\n\r\n'));
    s.on('error', () => {});
    // The command "exits" right after sending: the snapshot read below must not claim to be final while the lookup is pending.
    const states: Array<{ pending: number; refusals: unknown[] }> = [];
    for (let i = 0; i < 200; i++) {
      try { states.push(JSON.parse(readFileSync(file, 'utf8'))); } catch { /* not written yet */ }
      if (states.at(-1)?.pending === 0 && states.at(-1)?.refusals.length === 1) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    s.destroy();
    expect(states.at(-1)).toEqual({ pending: 0, refusals: [{ target: 'nx.invalid:443', count: 1 }] });
    // Whenever pending was 0 before the verdict, the list was empty: a reader that waits for pending === 0 never sees a partial list.
    for (const st of states) if (st.pending > 0) expect(st.refusals).toEqual([]);
  } finally {
    await stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the enclave reads the proxy snapshot over docker exec and drops malformed entries', async () => {
  const calls: string[][] = [];
  const docker: DockerRunner = async (args) => {
    calls.push(args);
    if (args[0] === 'exec') return { exitCode: 0, stdout: JSON.stringify({ pending: 0, refusals: [{ target: 'evil.example:443', count: 2 }, { target: 'x/y?z:443', count: 1 }, { target: 'a.example:443', count: 0 }] }), stderr: '' };
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const enclave = await startEgressEnclave({ allowlist: ['a.example'], docker });
  expect(await enclave.refusals()).toEqual([{ target: 'evil.example:443', count: 2 }]);
  expect(calls.find((c) => c[0] === 'exec')?.slice(-2)).toEqual(['cat', REFUSAL_FILE]);
});

test('a run reports only refusals since its start (a watch worker shares one proxy)', async () => {
  const total = [{ target: 'a.example:443', count: 5 }, { target: 'b.example:443', count: 1 }];
  const run1Base = [{ target: 'a.example:443', count: 3 }];
  expect(refusalsSince(total, run1Base)).toEqual([{ target: 'a.example:443', count: 2 }, { target: 'b.example:443', count: 1 }]);
  expect(refusalsSince(total, total)).toEqual([]);
  // Evicted by the proxy and refused again: the lower count is all new.
  expect(refusalsSince([{ target: 'a.example:443', count: 1 }], [{ target: 'a.example:443', count: 3 }])).toEqual([{ target: 'a.example:443', count: 1 }]);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await runRefusals({ refusals: async () => total }, total)).toEqual({});
    expect(await runRefusals({ refusals: async () => total }, run1Base)).toEqual({ egressRefused: [{ target: 'a.example:443', count: 2 }, { target: 'b.example:443', count: 1 }] });
    expect(await runRefusals(undefined, undefined)).toEqual({});
    expect(await runRefusals({ refusals: async () => { throw new Error('gone'); } }, undefined)).toEqual({});
  } finally {
    log.mockRestore();
  }
});

test('refused hosts written with the run come back on the run detail', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'refused-'));
  const result = { taskId: 't1', completed: true, exitReason: 'completed', turns: 1, worktreePath: '/w', worktreePreserved: false, finalText: 'ok' } as RunResult;
  const ts = '2026-12-07T10:00:00.000Z';
  await beginRun(repo, 't1', ts).writeStages([{ name: 'implement', result }], { egressRefused: [{ target: 'evil.example:443', count: 2 }] });
  const detail = await readRun(runsRoot(repo), 't1', ts);
  expect(detail.egressRefused).toEqual([{ target: 'evil.example:443', count: 2 }]);
  expect(detail.stages[0]?.record.egressRefused).toEqual([{ target: 'evil.example:443', count: 2 }]);
});
