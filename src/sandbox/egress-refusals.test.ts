import { test, expect } from 'vitest';
import { request } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startEgressProxy } from './egress-proxy.js';
import { startEgressEnclave } from './egress-network.js';
import { MAX_RUNS, SNAPSHOT_PATH, createRefusalLog, createRunRefusals, proxyRunKey, refusedTarget } from './egress-allow.mjs';
import { runRefusals, scopeToRun } from './egress-refusals.js';
import { localEgressEnclave, noisyHttpUrl, proxyAuthOf, rawProxyRequest } from './egress-sidecar.fixture.js';
import { registerInjectedSecretValue, forgetInjectedSecretValue } from '../core/secret-scan.js';
import { beginRun, readRun, runsRoot } from '../core/run-store.js';
import type { DockerRunner } from './sidecar.js';
import type { RunResult } from '../core/types.js';

test('refusedTarget keeps host:port only', () => {
  expect(refusedTarget('Evil.Example:8443')).toBe('evil.example:8443');
  expect(refusedTarget('evil.example')).toBe('evil.example:443');
  expect(refusedTarget('[fd00::1]:443')).toBe('[fd00::1]:443');
  expect(refusedTarget(noisyHttpUrl('evil.example'), true)).toBe('evil.example:80');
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
  expect(log.truncated()).toBe(true);
  expect(createRefusalLog().truncated()).toBe(false);
  // A refusal that cannot be shown as host:port marks the list incomplete; the valid entries stay.
  const odd = createRefusalLog();
  odd.record('ok.example:443');
  expect(odd.record('example.com:0')).toBe(false);
  expect(odd.truncated()).toBe(true);
  expect(odd.snapshot()).toEqual([{ target: 'ok.example:443', count: 1 }]);
});

test('the snapshot cutoff follows request arrival, not accept order: a socket opened before a CONNECT still waits for it', async () => {
  const slowDns = join(dirname(fileURLToPath(import.meta.url)), 'slow-dns.fixture.mjs');
  const { port, wiring, stop } = await localEgressEnclave({ ALLOW: 'nx.invalid', NODE_OPTIONS: `--import=${pathToFileURL(slowDns).href}` });
  const { connect } = await import('node:net');
  const early = connect(port, '127.0.0.1');
  early.on('error', () => {});
  try {
    const run = scopeToRun(wiring);
    const auth = proxyAuthOf(run.proxyUrl!);
    await new Promise((r) => early.once('connect', r));
    // The cell's CONNECT reaches the proxy (its verdict needs a DNS lookup) after the early socket was accepted.
    const cell = connect(port, '127.0.0.1');
    cell.on('error', () => {});
    await new Promise((r) => cell.once('connect', r));
    await new Promise<void>((r) => cell.write(`CONNECT nx.invalid:443 HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n\r\n`, () => r()));
    await new Promise((r) => setTimeout(r, 100));
    // Only now (the CONNECT's DNS lookup still running) does the early socket send a snapshot request: it must wait for the CONNECT's verdict.
    let reply = '';
    early.on('data', (d: Buffer) => { reply += d.toString(); });
    const done = new Promise((r) => early.once('end', r));
    early.write(`GET ${SNAPSHOT_PATH} HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${auth}\r\nConnection: close\r\n\r\n`);
    await done;
    expect(reply).toContain('"complete":true');
    expect(reply).toContain('nx.invalid:443');
    cell.destroy();
  } finally {
    early.destroy();
    await stop();
  }
});

test('a run whose whole log was evicted reads as incomplete, also after it refuses again', () => {
  const runs = createRunRefusals();
  runs.record('victim:t', 'a.example:443');
  for (let i = 0; i < MAX_RUNS; i++) runs.record(`r${i}:t`, 'x.example:443');
  expect(runs.snapshot('victim:t')).toEqual([]);
  expect(runs.truncated('victim:t')).toBe(true);
  runs.record('victim:t', 'b.example:443');
  expect(runs.snapshot('victim:t')).toEqual([{ target: 'b.example:443', count: 1 }]);
  expect(runs.truncated('victim:t')).toBe(true);
  expect(runs.truncated('never-seen:t')).toBe(false);
});

test('a run whose log hit the cap gets its kept hosts back, labelled incomplete', async () => {
  const { port, wiring, stop } = await localEgressEnclave();
  try {
    const run = scopeToRun(wiring);
    const auth = proxyAuthOf(run.proxyUrl!);
    for (let i = 0; i < 51; i++) await rawProxyRequest(port, `CONNECT h${i}.example:443`, auth);
    const got = await runRefusals(run, []);
    expect(got.egressRefused?.length).toBe(50);
    expect(got.incomplete).toMatch(/incomplete/);
  } finally {
    await stop();
  }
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
      const req = request({ port: proxy.port, method: 'GET', path: noisyHttpUrl('plain.example'), headers: { 'x-secret': 'h' } }, (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', reject);
      req.end();
    });
    expect(proxy.refusals()).toEqual([{ target: 'evil.example:443', count: 1 }, { target: 'plain.example:80', count: 1 }]);
    expect(JSON.stringify(proxy.refusals())).not.toMatch(/secret|token|pw/);
  } finally {
    await proxy.close();
  }
});

test('a run key is the id:tag of a Basic proxy credential; the run logs stay apart', () => {
  const basic = (v: string): string => `Basic ${Buffer.from(v).toString('base64')}`;
  expect(proxyRunKey(basic('abc:def'))).toBe('abc:def');
  expect(proxyRunKey(basic('abc'))).toBeUndefined();
  expect(proxyRunKey(basic('a:b:c'))).toBeUndefined();
  expect(proxyRunKey(basic('a b:c'))).toBeUndefined();
  expect(proxyRunKey(undefined)).toBeUndefined();
  const runs = createRunRefusals();
  runs.record('r1:t', 'a.example:443');
  runs.record('r2:t', 'b.example:443');
  expect(runs.snapshot('r1:t')).toEqual([{ target: 'a.example:443', count: 1 }]);
  expect(runs.snapshot('r3:t')).toEqual([]);
});

test('a run whose own log evicted a host still counts it when refused again (no subtraction of totals)', () => {
  const runs = createRunRefusals();
  runs.record('r:t', 'first.example:443');
  for (let i = 0; i < 60; i++) runs.record('r:t', `h${i}.example:443`);
  runs.record('r:t', 'first.example:443');
  expect(runs.snapshot('r:t')).toContainEqual({ target: 'first.example:443', count: 1 });
});

test('through the sidecar and the enclave reader, CONNECT and HTTP refusals are kept per run (two runs on one proxy)', async () => {
  const { port, wiring, stop } = await localEgressEnclave();
  try {
    const a = scopeToRun(wiring);
    const b = scopeToRun(wiring);
    expect(a.proxyUrl).not.toBe(b.proxyUrl);
    // Interleaved, like two concurrent watch runs.
    await rawProxyRequest(port, 'CONNECT evil.example:443', proxyAuthOf(a.proxyUrl!));
    await rawProxyRequest(port, 'CONNECT other.example:443', proxyAuthOf(b.proxyUrl!));
    await rawProxyRequest(port, `GET ${noisyHttpUrl('plain.example')}`, proxyAuthOf(a.proxyUrl!));
    await rawProxyRequest(port, 'CONNECT evil.example:443', proxyAuthOf(a.proxyUrl!));
    // No credential: attributed to no run.
    await rawProxyRequest(port, 'CONNECT anon.example:443', undefined);
    expect(await runRefusals(a, [])).toEqual({ egressRefused: [{ target: 'evil.example:443', count: 2 }, { target: 'plain.example:80', count: 1 }] });
    expect(await runRefusals(b, [])).toEqual({ egressRefused: [{ target: 'other.example:443', count: 1 }] });
  } finally {
    await stop();
  }
});

test('the final snapshot waits for requests still in flight when the command exits', async () => {
  // An allowlisted name that cannot resolve: its verdict comes only after a DNS lookup.
  const { port, wiring, stop } = await localEgressEnclave({ ALLOW: 'nx.invalid' });
  try {
    const run = scopeToRun(wiring);
    const auth = proxyAuthOf(run.proxyUrl!);
    // Neither request waits for its answer: the snapshot is asked for right after the bytes are sent.
    await rawProxyRequest(port, 'CONNECT nx.invalid:443', auth, false);
    await rawProxyRequest(port, `GET ${noisyHttpUrl('late.example')}`, auth, false);
    // A CONNECT whose bytes are still arriving when the snapshot is asked for: the answer waits for its verdict.
    const { connect } = await import('node:net');
    const slow = connect(port, '127.0.0.1');
    slow.on('error', () => {});
    await new Promise((r) => slow.once('connect', r));
    slow.write(`CONNECT slow.example:443 HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n`);
    const snapshot = runRefusals(run, []);
    setTimeout(() => slow.end('\r\n'), 500);
    expect(await snapshot).toEqual({ egressRefused: [{ target: 'late.example:80', count: 1 }, { target: 'nx.invalid:443', count: 1 }, { target: 'slow.example:443', count: 1 }] });
    slow.destroy();
  } finally {
    await stop();
  }
});

test('a request that never gets a verdict makes the snapshot say the list may be incomplete instead of returning a stale list', async () => {
  const { port, wiring, stop } = await localEgressEnclave({ SNAPSHOT_WAIT_MS: '300' });
  const { connect } = await import('node:net');
  const partial = connect(port, '127.0.0.1');
  partial.on('error', () => {});
  try {
    await new Promise((r) => partial.once('connect', r));
    const run = scopeToRun(wiring);
    // Its first request bytes arrived, but the request never completes: it stays undecided.
    await new Promise<void>((r) => partial.write('CONNECT slow.example:443 HTTP/1.1\r\n', () => r()));
    await new Promise((r) => setTimeout(r, 100));
    await rawProxyRequest(port, 'CONNECT evil.example:443', proxyAuthOf(run.proxyUrl!));
    const got = await runRefusals(run, []);
    // The hosts already refused are still shown, labelled incomplete.
    expect(got.egressRefused).toEqual([{ target: 'evil.example:443', count: 1 }]);
    expect(got.incomplete).toMatch(/without a verdict/);
  } finally {
    partial.destroy();
    await stop();
  }
});

test('an idle connection that sent no bytes never holds the snapshot back', async () => {
  const { port, wiring, stop } = await localEgressEnclave({ SNAPSHOT_WAIT_MS: '300' });
  const { connect } = await import('node:net');
  const idle = connect(port, '127.0.0.1');
  idle.on('error', () => {});
  try {
    await new Promise((r) => idle.once('connect', r));
    const run = scopeToRun(wiring);
    await rawProxyRequest(port, 'CONNECT evil.example:443', proxyAuthOf(run.proxyUrl!));
    expect(await runRefusals(run, [])).toEqual({ egressRefused: [{ target: 'evil.example:443', count: 1 }] });
  } finally {
    idle.destroy();
    await stop();
  }
});

test('a CONNECT whose target is still resolving stays undecided until its verdict even when the socket closes', async () => {
  const { port, wiring, stop } = await localEgressEnclave({ ALLOW: 'nx.invalid' });
  const { connect } = await import('node:net');
  try {
    const run = scopeToRun(wiring);
    const s = connect(port, '127.0.0.1');
    s.on('error', () => {});
    await new Promise((r) => s.once('connect', r));
    // Sent, then the socket is torn down at once: the DNS lookup for its verdict is still running.
    await new Promise<void>((r) => s.write(`CONNECT nx.invalid:443 HTTP/1.1\r\nProxy-Authorization: ${proxyAuthOf(run.proxyUrl!)}\r\n\r\n`, () => r()));
    s.destroy();
    expect(await runRefusals(run, [])).toEqual({ egressRefused: [{ target: 'nx.invalid:443', count: 1 }] });
  } finally {
    await stop();
  }
});

test('a plain HTTP answer closes the connection, so a keep-alive socket never carries an untracked second request', async () => {
  const { port, wiring, stop } = await localEgressEnclave();
  const { connect } = await import('node:net');
  try {
    const run = scopeToRun(wiring);
    const s = connect(port, '127.0.0.1');
    s.on('error', () => {});
    await new Promise((r) => s.once('connect', r));
    const closed = new Promise((r) => s.once('close', r));
    let reply = '';
    s.on('data', (d: Buffer) => { reply += d.toString(); });
    s.write(`GET ${noisyHttpUrl('first.example')} HTTP/1.1\r\nHost: first.example\r\nProxy-Authorization: ${proxyAuthOf(run.proxyUrl!)}\r\n\r\n`);
    await closed;
    expect(reply).toMatch(/^HTTP\/1\.1 405 /);
    expect(reply).toMatch(/connection: close/i);
  } finally {
    await stop();
  }
});

test('a refused request without a run credential is answered 407 + Proxy-Authenticate: Basic, and counted once retried with it', async () => {
  const { port, wiring, stop } = await localEgressEnclave();
  try {
    const run = scopeToRun(wiring);
    const auth = proxyAuthOf(run.proxyUrl!);
    for (const line of ['CONNECT evil.example:443', `GET ${noisyHttpUrl('plain.example')}`]) {
      const challenge = await rawProxyRequest(port, line, undefined);
      expect(challenge).toMatch(/^HTTP\/1\.1 407 /);
      expect(challenge).toMatch(/proxy-authenticate: Basic/i);
      // The libcurl `anyauth` retry, now with the run credential.
      expect(await rawProxyRequest(port, line, auth)).not.toMatch(/^HTTP\/1\.1 407 /);
    }
    expect(await runRefusals(run, [])).toEqual({ egressRefused: [{ target: 'evil.example:443', count: 1 }, { target: 'plain.example:80', count: 1 }] });
  } finally {
    await stop();
  }
});

test('the snapshot path is not served to the cell (only the proxy\'s loopback asks there)', async () => {
  const { port, wiring, stop } = await localEgressEnclave();
  try {
    const run = scopeToRun(wiring);
    // An absolute URL naming the path is an ordinary refused HTTP request, never a snapshot.
    await rawProxyRequest(port, `GET http://127.0.0.1:${port}${SNAPSHOT_PATH}`, proxyAuthOf(run.proxyUrl!));
    expect((await runRefusals(run, [])).egressRefused).toEqual([{ target: `127.0.0.1:${port}`, count: 1 }]);
  } finally {
    await stop();
  }
});

test('the enclave reader drops malformed entries and refuses an incomplete answer', async () => {
  let answer: unknown = { complete: true, refusals: [{ target: 'evil.example:443', count: 2 }, { target: 'x/y?z:443', count: 1 }, { target: 'a.example:443', count: 0 }] };
  const calls: string[][] = [];
  const docker: DockerRunner = async (args) => {
    calls.push(args);
    return { exitCode: 0, stdout: args[0] === 'exec' ? JSON.stringify(answer) : '', stderr: '' };
  };
  const enclave = await startEgressEnclave({ allowlist: ['a.example'], docker });
  const run = { runId: 'r1', tag: 't1' };
  // The malformed entries are dropped, the valid one kept, and the answer is no longer complete.
  await expect(enclave.refusals(run)).rejects.toMatchObject({ partial: [{ target: 'evil.example:443', count: 2 }] });
  answer = { complete: true, refusals: [{ target: 'evil.example:443', count: 2 }] };
  expect(await enclave.refusals(run)).toEqual([{ target: 'evil.example:443', count: 2 }]);
  expect(calls.find((c) => c[0] === 'exec')?.at(-1)).toBe(`Basic ${Buffer.from('r1:t1').toString('base64')}`);
  answer = { complete: false, refusals: [] };
  await expect(enclave.refusals(run)).rejects.toThrow(/without a verdict/);
});

test('refused hosts are masked with redactForPublish: a credential in a hostname never reaches the result', async () => {
  const secret = 'zq7k3m9p2x8v4w6t1r5n';
  const got = await runRefusals({ runRefusals: async () => [{ target: `${secret}.evil.example:443`, count: 1 }] }, [secret]);
  expect(JSON.stringify(got)).not.toContain(secret);
  expect(got.egressRefused?.[0]?.target).toMatch(/\.evil\.example:443$/);
  // Hosts come back lowercased: a mixed-case secret is masked in its lowercase form too.
  const mixed = 'Zq7K3m9P2x8V4w6T1r5N';
  const lower = await runRefusals({ runRefusals: async () => [{ target: `${mixed.toLowerCase()}.evil.example:443`, count: 1 }] }, [mixed]);
  expect(JSON.stringify(lower).toLowerCase()).not.toContain(mixed.toLowerCase());
  expect(lower.egressRefused?.[0]?.target).toMatch(/\.evil\.example:443$/);
  // A secret whose lowercase form would fail the plausibility (entropy) filter on its own is still masked.
  const lowEntropyLower = 'AaBbCcDdEeFfGg';
  const masked = await runRefusals({ runRefusals: async () => [{ target: `${lowEntropyLower.toLowerCase()}.evil.example:443`, count: 1 }] }, [lowEntropyLower]);
  expect(masked.egressRefused?.[0]?.target).toBe('[REDACTED-INJECTED].evil.example:443');
  // An encoded (base64) variant of the secret, lowercased by the proxy, is masked too.
  const b64 = Buffer.from(mixed).toString('base64').replace(/=+$/, '');
  const encoded = await runRefusals({ runRefusals: async () => [{ target: `${b64.toLowerCase()}.evil.example:443`, count: 1 }] }, [mixed]);
  expect(encoded.egressRefused?.[0]?.target).toBe('[REDACTED-INJECTED].evil.example:443');
  expect(await runRefusals(undefined, [])).toEqual({});
  expect(await runRefusals({ runRefusals: async () => { throw new Error('gone'); } }, [])).toEqual({ incomplete: 'gone' });
});

test('refused hosts written with the run come back on the run detail, masked', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'refused-'));
  const result = { taskId: 't1', completed: true, exitReason: 'completed', turns: 1, worktreePath: '/w', worktreePreserved: false, finalText: 'ok' } as RunResult;
  const ts = '2026-12-07T10:00:00.000Z';
  const secret = 'zq7k3m9p2x8v4w6t1r5n';
  registerInjectedSecretValue(secret);
  try {
    await beginRun(repo, 't1', ts).writeStages([{ name: 'implement', result }], { egressRefused: [{ target: 'evil.example:443', count: 2 }, { target: `${secret}.x.example:443`, count: 1 }] });
  } finally {
    forgetInjectedSecretValue(secret);
  }
  const detail = await readRun(runsRoot(repo), 't1', ts);
  expect(detail.egressRefused?.[0]).toEqual({ target: 'evil.example:443', count: 2 });
  expect(JSON.stringify(detail)).not.toContain(secret);
});
