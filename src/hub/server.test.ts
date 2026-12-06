import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { callerRechecker } from './callers.js';
import { createHubServer, eventRepoPath, MAX_RPC_BODY_BYTES, type HubServer } from './server.js';
import { savePaths } from './projects.js';
import { listRunSummaries, defaultRunsRoot } from './runs.js';
import { withOutcomes } from './card-view.js';
import { MAX_CONCURRENT_COMPLETES } from './complete.js';
import { localOnlyIdentity } from './auth.js';
import type { SidecarDeps } from '../sidecar/sidecar.js';

function unimplementedDeps(): SidecarDeps {
  const unimplemented = (): never => {
    throw new Error('not implemented in this fake');
  };
  return {
    capabilities: () => ({
      providers: ['claude'],
      flows: [],
      stages: [],
      transports: ['github'],
      defaults: { provider: 'claude', maxTurns: 30, maxCostUsd: 5, baseBranch: 'main' },
    }),
    createRun: unimplemented,
    createTask: unimplemented,
    listFlows: async () => ({ flows: [] }),
    listProviders: async () => ({ providers: [] }),
    readFlow: unimplemented,
    writeFlow: unimplemented,
    deleteFlow: unimplemented,
    listTasks: async () => ({ tasks: [], capped: false }),
    fetchSpec: unimplemented,
    listRepoFiles: async () => ({ files: [], capped: false }),
    readRepoFile: unimplemented,
    listRuns: unimplemented,
    readRun: unimplemented,
  };
}

let repo: string;
let configDir: string;
let browseRoot: string;
let uiDir: string;
let hub: HubServer;
let baseUrl: string;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'vanguard-hub-server-repo-'));
  configDir = await mkdtemp(join(tmpdir(), 'vanguard-hub-server-cfg-'));
  browseRoot = await mkdtemp(join(tmpdir(), 'vanguard-hub-server-browse-'));
  uiDir = await mkdtemp(join(tmpdir(), 'vanguard-hub-server-ui-'));
  await writeFile(join(uiDir, 'index.html'), '<html><head></head><body>hi</body></html>');

  hub = createHubServer({
    uiDir,
    configDir,
    browseRoot,
    bind: { isLoopback: true, allowAdd: false },
    seedRepoPath: repo,
    deps: unimplementedDeps(),
    allowedHosts: ['Hub.Example'],
  });
  await hub.listen(0, '127.0.0.1');
  const { port } = hub.server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await hub.close();
  await rm(repo, { recursive: true, force: true });
  await rm(configDir, { recursive: true, force: true });
  await rm(browseRoot, { recursive: true, force: true });
  await rm(uiDir, { recursive: true, force: true });
});

test('uses a fixed token when given one, instead of minting per launch', () => {
  const fixed = 'f'.repeat(64);
  const h = createHubServer({ uiDir, configDir, browseRoot, bind: { isLoopback: true, allowAdd: false }, deps: unimplementedDeps(), token: fixed });
  expect(h.token).toBe(fixed);
  expect(hub.token).not.toBe(fixed);
  void h.close();
});

/** `fetch` rewrites the `Host` header from the URL; node:http sends the one it is handed verbatim. */
function withHost(path: string, host: string, init: { method?: string; headers?: Record<string, string>; payload?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(baseUrl + path, { method: init.method, headers: { host, ...init.headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject);
    req.end(init.payload);
  });
}

describe('hub server', () => {
  test('rejects untrusted Hosts before disclosing the SPA token, allows explicit proxy Hosts', async () => {
    for (const path of ['/', '/healthz', '/rpc/list_runs', '/events']) {
      const res = await withHost(path, 'evil.example');
      expect(res.status).toBe(403);
      expect(res.body).not.toContain(hub.token);
    }
    expect((await withHost('/', 'hub.example')).status).toBe(200);
    expect((await withHost('/', 'hub.example:1234')).status).toBe(403);
  });

  test('a tunnel Host with the matching https Origin is accepted only when allowed (--allowed-host)', async () => {
    const rpc = (host: string, origin = `https://${host}`): Promise<{ status: number; body: string }> => withHost('/rpc/list_runs', host, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-vanguard-hub-token': hub.token },
      payload: JSON.stringify({ repoPath: repo }),
    });
    expect((await rpc('hub.example')).status).toBe(200);
    const wrongOrigin = await rpc('hub.example', 'https://evil.example');
    expect(wrongOrigin.status).toBe(400);
    expect(wrongOrigin.body).toContain('cross-origin');
    expect((await rpc('other.trycloudflare.com')).status).toBe(403);
  });

  test('an IP-literal or localhost Host needs no --allowed-host on any port (DNS rebinding cannot make one)', async () => {
    const { port } = hub.server.address() as AddressInfo;
    for (const host of [
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `0.0.0.0:${port}`, // what the browser sends for the URL `--host 0.0.0.0` prints and opens
      `192.168.7.5:${port}`, // a LAN / Tailscale address reached directly
      `[::1]:${port}`,
      // A port other than the one this socket is bound to: `docker run -p 8080:7777`,
      // `ssh -L 8080:localhost:7777` and `kubectl port-forward` all put a different port on the
      // Host header than the one the hub actually listens on inside the container/pod.
      `127.0.0.1:${port + 1}`,
      `localhost:${port + 1}`,
      '127.0.0.1', // no port at all — defaults to 80, which is also fine: the hostname carries the protection
    ]) {
      const res = await withHost('/', host);
      expect(res.status, host).toBe(200);
      expect(res.body, host).toContain('__TASKCELL_HUB__');
    }
    for (const host of [
      '::1', // an IPv6 literal must be bracketed to be a Host
      `hub.internal:${port}`, // a hostname — only an explicit --allowed-host carries one
      `127.0.0.1:${port}x`,
    ]) {
      expect((await withHost('/', host)).status, host).toBe(403);
    }
  });

  test('requires the per-launch token for RPC and SSE, and no route serves it', async () => {
    expect(hub.token).toMatch(/^[a-f0-9]{64}$/);
    for (const path of ['/', '/index.html', '/some/spa/route', '/healthz']) {
      const res = await withHost(path, 'localhost:' + (hub.server.address() as AddressInfo).port);
      expect(res.status, path).toBe(200);
      expect(res.body, path).not.toContain(hub.token);
      expect(res.body, path).not.toContain('__TASKCELL_HUB_TOKEN__');
    }
    for (const token of ['', 'wrong', 'x'.repeat(64)]) {
      const rpc = await fetch(baseUrl + '/rpc/list_runs', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-vanguard-hub-token': token }, body: '{}',
      });
      expect(rpc.status).toBe(401);
      expect((await fetch(baseUrl + '/events', { headers: { 'x-vanguard-hub-token': token } })).status).toBe(401);
      expect((await fetch(baseUrl + '/events', { headers: { cookie: `vanguard_hub_events_x=${token}` } })).status).toBe(401);
      const session = await fetch(baseUrl + '/events/session', {
        method: 'POST', headers: { 'x-vanguard-hub-token': token, origin: baseUrl },
      });
      expect(session.status).toBe(401);
      expect(session.headers.get('set-cookie')).toBeNull();
    }
    expect((await fetch(baseUrl + '/rpc/list_runs', { method: 'POST' })).status).toBe(401);
    for (const cmd of ['list_repo_skills', 'update_skill_pr', 'add_skill_pr', 'remove_skill_pr']) {
      expect((await fetch(`${baseUrl}/rpc/${cmd}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, cmd).toBe(401);
    }
    expect((await fetch(baseUrl + '/events')).status).toBe(401);
    // The token is never accepted from the URL, where access logs would keep it.
    expect((await fetch(baseUrl + '/events?token=' + hub.token)).status).toBe(401);
    expect(hub.eventBus.clientCount).toBe(0);
  });

  test('refused sign-ins are audited at most once per minute, however many bad requests arrive', async () => {
    for (let i = 0; i < 20; i++) {
      await fetch(baseUrl + '/events/session', { method: 'POST', headers: { 'x-vanguard-hub-token': 'bad', origin: baseUrl } });
      await fetch(baseUrl + '/rpc/list_runs', { method: 'POST', headers: { 'content-type': 'application/json', 'x-vanguard-hub-token': 'bad' }, body: '{}' });
    }
    const raw = await readFile(join(configDir, 'audit.jsonl'), 'utf8');
    const lines = raw.trim().split('\n').map((l) => JSON.parse(l) as { action: string; outcome: string });
    expect(lines).toEqual([expect.objectContaining({ action: 'sign-in', outcome: 'refused' })]);
    expect(raw).not.toContain('bad"');
  });

  test('read_audit answers 403 to a non-admin actor and the log to an admin', async () => {
    await hub.close();
    let admin = false;
    hub = createHubServer({
      uiDir, configDir, browseRoot, bind: { isLoopback: true, allowAdd: false }, seedRepoPath: repo, deps: unimplementedDeps(),
      actorFor: () => ({ login: 'dave', admin }),
    });
    await hub.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    const call = (): Promise<Response> =>
      fetch(baseUrl + '/rpc/read_audit', { method: 'POST', headers: { 'content-type': 'application/json', 'x-vanguard-hub-token': hub.token, origin: baseUrl }, body: '{}' });
    expect((await call()).status).toBe(403);
    admin = true;
    const ok = await call();
    expect(ok.status).toBe(200);
  });

  test('a signed-in user other than the owner is a non-admin: read_audit answers 403', async () => {
    await hub.close();
    const identity = { ...localOnlyIdentity(), sessionUser: async () => ({ id: 'u1', email: 'erin@example.com', name: 'Erin' }) };
    hub = createHubServer({
      uiDir, configDir, browseRoot, bind: { isLoopback: true, allowAdd: false }, seedRepoPath: repo, deps: unimplementedDeps(), identity,
    });
    await hub.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    const res = await fetch(baseUrl + '/rpc/read_audit', { method: 'POST', headers: { 'content-type': 'application/json', origin: baseUrl }, body: '{}' });
    expect(res.status).toBe(403);
  });

  test('serves the SPA and survives malformed URL escapes', async () => {
    const page = await fetch(baseUrl);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('__TASKCELL_HUB__');
    expect((await fetch(baseUrl + '/%ZZ')).status).toBe(404);
    expect((await fetch(baseUrl + '/healthz')).status).toBe(200);
  });

  test('rejects lookalike JSON media types', async () => {
    const response = await fetch(baseUrl + '/rpc/list_runs', {
      method: 'POST', headers: { 'x-vanguard-hub-token': hub.token, 'content-type': 'application/jsonp', origin: baseUrl }, body: '{}',
    });
    expect(response.status).toBe(400);
  });

  test('same-origin check compares host, not scheme: accepts a matching Host, rejects non-HTTP schemes, garbage, and mismatched hosts', async () => {
    const { host, port } = new URL(baseUrl);
    const cases: Array<[origin: string, expectedStatus: number]> = [
      [baseUrl.replace('http:', 'https:'), 200],
      ['null', 400],
      ['not a URL', 400],
      [`ftp://${host}`, 400],
      [`ws://${host}`, 400],
      [`https://127.0.0.1:${Number(port) === 65535 ? 65534 : Number(port) + 1}`, 400],
    ];
    for (const [origin, expectedStatus] of cases) {
      const res = await fetch(baseUrl + '/rpc/list_runs', {
        method: 'POST',
        headers: { 'x-vanguard-hub-token': hub.token, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ repoPath: repo }),
      });
      expect(res.status, origin).toBe(expectedStatus);
      if (expectedStatus === 400) {
        expect(await res.json()).toMatchObject({ error: { message: 'cross-origin request rejected' } });
      }
    }
  });

  test('POST /events/session trades the token for an HttpOnly events-only cookie the stream accepts', async () => {
    const session = await fetch(baseUrl + '/events/session', {
      method: 'POST', headers: { 'x-vanguard-hub-token': hub.token, origin: baseUrl },
    });
    expect(session.status).toBe(200);
    const setCookie = session.headers.get('set-cookie')!;
    expect(setCookie).toMatch(/^vanguard_hub_events_[a-f0-9]{8}=[a-f0-9]{64}; Path=\/events; Max-Age=86400; HttpOnly; SameSite=Strict$/);
    expect(setCookie).not.toContain(hub.token);
    const cookie = setCookie.split(';', 1)[0]!;

    const controller = new AbortController();
    const stream = await fetch(baseUrl + '/events', { headers: { cookie, 'sec-fetch-site': 'same-origin' }, signal: controller.signal });
    expect(stream.status).toBe(200);
    controller.abort();
    // The cookie buys the stream only, never RPC.
    const rpc = await fetch(baseUrl + '/rpc/list_runs', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: baseUrl }, body: '{}',
    });
    expect(rpc.status).toBe(401);
  });

  test('/events refuses the cookie on a cross-site request', async () => {
    const session = await fetch(baseUrl + '/events/session', { method: 'POST', headers: { 'x-vanguard-hub-token': hub.token, origin: baseUrl } });
    const cookie = session.headers.get('set-cookie')!.split(';', 1)[0]!;
    expect((await fetch(baseUrl + '/events', { headers: { cookie, 'sec-fetch-site': 'same-site' } })).status).toBe(401);
    expect((await fetch(baseUrl + '/events', { headers: { cookie, origin: 'http://127.0.0.1:1' } })).status).toBe(401);
    // Neither Sec-Fetch-Site nor Origin: no proof of same-origin, so the cookie alone is refused.
    expect((await fetch(baseUrl + '/events', { headers: { cookie } })).status).toBe(401);
  });

  test('state-changing routes require an Origin header', async () => {
    const rpc = await fetch(baseUrl + '/rpc/list_runs', {
      method: 'POST', headers: { 'x-vanguard-hub-token': hub.token, 'content-type': 'application/json' }, body: JSON.stringify({ repoPath: repo }),
    });
    expect(rpc.status).toBe(400);
    expect(await rpc.json()).toMatchObject({ error: { message: 'cross-origin request rejected' } });
    const session = await fetch(baseUrl + '/events/session', { method: 'POST', headers: { 'x-vanguard-hub-token': hub.token } });
    expect(session.status).toBe(400);
    expect(session.headers.get('set-cookie')).toBeNull();
  });

  test('a local hub answers the app\'s session probe with "no session", not a 404; other auth routes stay absent', async () => {
    const res = await fetch(`${baseUrl}/api/auth/get-session`);
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
    expect((await fetch(`${baseUrl}/api/auth/sign-in/social`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${baseUrl}/sign-in`)).status).toBe(404);
  });

  test('T-80 GET /healthz answers without the token, with a constant body', async () => {
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test('api_complete past the concurrency cap answers 429', async () => {
    let spawned = 0;
    const busy = createHubServer({
      uiDir,
      configDir,
      browseRoot,
      bind: { isLoopback: true, allowAdd: false },
      seedRepoPath: repo,
      deps: unimplementedDeps(),
      spawnComplete: () => {
        spawned += 1;
        return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: () => true }) as unknown as ChildProcess;
      },
    });
    await busy.listen(0, '127.0.0.1');
    const busyUrl = `http://127.0.0.1:${(busy.server.address() as AddressInfo).port}`;
    const call = (): Promise<Response> =>
      fetch(`${busyUrl}/rpc/api_complete`, {
        method: 'POST',
        headers: { 'x-vanguard-hub-token': busy.token, 'content-type': 'application/json', origin: busyUrl },
        body: JSON.stringify({ repoPath: repo, req: { model: 'm', messages: [] } }),
      });
    try {
      const pending = Array.from({ length: MAX_CONCURRENT_COMPLETES }, () => call().catch(() => undefined));
      await vi.waitFor(() => expect(spawned).toBe(MAX_CONCURRENT_COMPLETES), { timeout: 4000 });
      const rejected = await call();
      expect(rejected.status).toBe(429);
      expect(await rejected.json()).toMatchObject({ error: { message: expect.stringContaining('too many doc chat requests') } });
      expect(spawned).toBe(MAX_CONCURRENT_COMPLETES);
      void Promise.all(pending);
    } finally {
      await busy.close();
    }
  });

  test('T-81 POST /rpc/list_runs matches calling the reader directly', async () => {
    const taskDir = join(repo, '.vanguard', 'runs', 'task-1');
    await mkdir(taskDir, { recursive: true });
    await writeFile(
      join(taskDir, '2026-07-06T19-12-02-123Z-implement.json'),
      JSON.stringify({
        taskId: 'task-1',
        completed: true,
        exitReason: 'completed',
        turns: 3,
        worktreePath: '/tmp/wt',
        worktreePreserved: false,
        finalText: 'ok',
        costUsd: 0.1,
        timestamp: '2026-07-06T19:12:02.123Z',
        stage: 'implement',
      }),
    );

    const res = await fetch(`${baseUrl}/rpc/list_runs`, {
      method: 'POST',
      headers: { 'x-vanguard-hub-token': hub.token, 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ repoPath: repo }),
    });
    expect(res.status).toBe(200);
    const viaHttp = await res.json();
    const direct = await listRunSummaries(defaultRunsRoot(repo));
    // The `{ result }` envelope is what apps/desktop/src/transport.ts unwraps (spec §2.3).
    // The hub adds each row's outcome (src/hub/card-view.ts), derived from the same summary.
    expect(viaHttp).toEqual({ result: withOutcomes(direct) });
  });

  test('T-81b a void command answers `{ result: null }`, never a bare body', async () => {
    const res = await fetch(`${baseUrl}/rpc/unwatch_project`, {
      method: 'POST',
      headers: { 'x-vanguard-hub-token': hub.token, 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ repoPath: repo }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: null });
  });

  test('T-81c a `false` result survives the envelope (api_repo_ok on a path outside the allowlist)', async () => {
    const res = await fetch(`${baseUrl}/rpc/api_repo_ok`, {
      method: 'POST',
      headers: { 'x-vanguard-hub-token': hub.token, 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ repoPath: '/definitely/not/allowlisted' }),
    });
    expect(res.status).toBe(200);
    // Pins `result ?? null`: a `result || null` refactor would turn this into `{ result: null }`.
    expect(await res.json()).toEqual({ result: false });
  });

  test('T-82 an oversized body is rejected with 413', async () => {
    const res = await fetch(`${baseUrl}/rpc/list_runs`, {
      method: 'POST',
      headers: { 'x-vanguard-hub-token': hub.token, 'content-type': 'application/json', 'content-length': String(MAX_RPC_BODY_BYTES + 1), origin: baseUrl },
      body: 'x'.repeat(MAX_RPC_BODY_BYTES + 1),
    });
    expect(res.status).toBe(413);
  });

  test('T-83 wrong method on a known path -> 405', async () => {
    const rpcRes = await fetch(`${baseUrl}/rpc/list_runs`, { method: 'GET' });
    expect(rpcRes.status).toBe(405);

    const healthRes = await fetch(`${baseUrl}/healthz`, { method: 'POST' });
    expect(healthRes.status).toBe(405);

    const eventsRes = await fetch(`${baseUrl}/events`, { method: 'POST' });
    expect(eventsRes.status).toBe(405);
  });

  test('T-84 a cross-origin request is rejected; a missing Content-Type is rejected', async () => {
    const crossOrigin = await fetch(`${baseUrl}/rpc/list_runs`, {
      method: 'POST',
      headers: { 'x-vanguard-hub-token': hub.token, 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ repoPath: repo }),
    });
    expect(crossOrigin.status).toBe(400);

    const noContentType = await fetch(`${baseUrl}/rpc/list_runs`, {
      method: 'POST',
      headers: { 'x-vanguard-hub-token': hub.token, origin: baseUrl },
      body: JSON.stringify({ repoPath: repo }),
    });
    expect(noContentType.status).toBe(400);

    // Same-origin (matching Host) is accepted.
    const sameOrigin = await fetch(`${baseUrl}/rpc/list_runs`, {
      method: 'POST',
      headers: { 'x-vanguard-hub-token': hub.token, 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ repoPath: repo }),
    });
    expect(sameOrigin.status).toBe(200);
  });

  test('T-85 an unmatched route 404s with the standard shape; Access-Control-Allow-Origin is never set', async () => {
    const res = await fetch(`${baseUrl}/no/such/thing.unknownext`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { message: 'not found', kind: 'bad-request' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('T-85 close() ends connected SSE clients and shuts the server down', async () => {
    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/events`, { headers: { 'x-vanguard-hub-token': hub.token }, signal: controller.signal });
    expect(sseRes.status).toBe(200);
    expect(hub.eventBus.clientCount).toBe(1);

    await hub.close();
    expect(hub.eventBus.clientCount).toBe(0);
    await expect(fetch(`${baseUrl}/healthz`)).rejects.toThrow();
    controller.abort();

  });
});

describe('team caller wiring', () => {
  const TOKEN = 't'.repeat(64);
  const post = (h: HubServer, cmd: string, headers: Record<string, string>, body: unknown = {}): Promise<{ status: number; json: { result?: unknown; error?: string } }> => {
    const { port } = h.server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;
    return fetch(`${origin}/rpc/${cmd}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: (await r.json()) as { result?: unknown; error?: string } }));
  };

  test('the token is the owner (unfiltered, admin); a session user is limited to their teams and roles', async () => {
    const { saveTeams } = await import('./teams.js');
    const { savePaths } = await import('./projects.js');
    await savePaths(configDir, [repo]);
    await saveTeams(configDir, [{ id: 'default', name: 'D', members: [{ login: 'ann', role: 'admin' }, { login: 'mia', role: 'member' }], repositories: [repo] }]);
    const identity = {
      owner: { id: 'local-owner', email: 'owner@hub.invalid', name: 'Owner' },
      baseURL: undefined,
      providers: [],
      handler: undefined,
      sessionUser: async (req: { headers: Record<string, string | string[] | undefined> }) => {
        const id = req.headers['x-test-user'];
        return typeof id === 'string' ? { id, email: `${id}@x.test`, name: id } : undefined;
      },
      userById: async (id: string) => ({ id, email: `${id}@x.test`, name: id }),
      issueDeviceSession: async () => undefined,
      deviceSessionUser: async () => undefined,
      revokeDeviceSession: async () => undefined,
      close: () => undefined,
    };
    const h = createHubServer({ uiDir, configDir, browseRoot, bind: { isLoopback: true, allowAdd: false }, seedRepoPath: repo, deps: unimplementedDeps(), token: TOKEN, identity });
    await h.listen(0, '127.0.0.1');
    try {
      const tok = { 'x-vanguard-hub-token': TOKEN };
      expect(((await post(h, 'list_projects', tok)).json.result as unknown[]).length).toBe(1);
      expect(((await post(h, 'list_projects', { 'x-test-user': 'ann' })).json.result as unknown[]).length).toBe(1);
      expect((await post(h, 'list_projects', { 'x-test-user': 'stranger' })).json.result).toEqual([]);
      const add = { teamId: 'default', login: 'zed', role: 'member' };
      expect((await post(h, 'add_team_member', { 'x-test-user': 'mia' }, add)).status).toBe(403);
      expect((await post(h, 'add_team_member', { 'x-test-user': 'ann' }, add)).status).toBe(200);
      expect((await post(h, 'instance_credentials_status', { 'x-test-user': 'ann' })).status).toBe(403);
      expect((await post(h, 'instance_credentials_status', tok)).status).toBe(200);
    } finally {
      await h.close();
    }
  });
});

describe('/events re-authorization', () => {
  const TOKEN = 't'.repeat(64);
  const user = (id: string): { id: string; email: string; name: string } => ({ id, email: `${id}@x.test`, name: id });
  // Sessions live in `live`: a browser session is named by the x-test-user header, a device session by the
  // token header. Sign-out (the identity handler) and device revoke delete them, as the real identity does.
  const setup = async (live: Set<string>): Promise<{ h: HubServer; origin: string }> => {
    const { saveTeams } = await import('./teams.js');
    await savePaths(configDir, [repo]);
    await saveTeams(configDir, [{ id: 'default', name: 'D', members: [{ login: 'mia@x.test', role: 'member' }], repositories: [repo] }]);
    const identity = {
      ...localOnlyIdentity(),
      baseURL: 'http://127.0.0.1',
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        live.delete(String(req.headers['x-test-user']));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      },
      sessionUser: async (req: IncomingMessage) => {
        const id = req.headers['x-test-user'];
        return typeof id === 'string' && live.has(id) ? user(id) : undefined;
      },
      userById: async (id: string) => user(id),
      deviceSessionUser: async (t: string) => (live.has(t) ? user(t) : undefined),
      revokeDeviceSession: async (t: string) => void live.delete(t),
    };
    const h = createHubServer({ uiDir, configDir, browseRoot, bind: { isLoopback: true, allowAdd: false }, seedRepoPath: repo, deps: unimplementedDeps(), token: TOKEN, identity });
    await h.listen(0, '127.0.0.1');
    return { h, origin: `http://127.0.0.1:${(h.server.address() as AddressInfo).port}` };
  };
  const connect = async (origin: string, headers: Record<string, string>): Promise<ReadableStreamDefaultReader<Uint8Array>> => {
    const res = await fetch(`${origin}/events`, { headers });
    expect(res.status).toBe(200);
    return res.body!.getReader();
  };
  /** Reads until the stream ends (done or aborted), failing after 3s. */
  const ends = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> => {
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('stream still open')), 3000));
    const drain = (async (): Promise<void> => {
      for (;;) {
        const r = await reader.read().catch(() => ({ done: true }));
        if (r.done) return;
      }
    })();
    await Promise.race([drain, timeout]);
  };
  const post = (origin: string, path: string, headers: Record<string, string>, body: unknown = {}): Promise<Response> =>
    fetch(`${origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) });

  test('a member removed from the repository team is not sent a later run event', async () => {
    const { h, origin } = await setup(new Set(['mia@x.test']));
    try {
      const reader = await connect(origin, { 'x-test-user': 'mia@x.test' });
      h.eventBus.publish('api:event', { repoPath: repo, n: 'before' });
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('before');
      const rm = await post(origin, '/rpc/remove_team_member', { 'x-vanguard-hub-token': TOKEN }, { teamId: 'default', login: 'mia@x.test' });
      expect(rm.status).toBe(200);
      h.eventBus.publish('api:event', { repoPath: repo, n: 'after' });
      const got = await Promise.race([reader.read().then((r) => (r.done ? '' : new TextDecoder().decode(r.value))).catch(() => ''), new Promise<string>((ok) => setTimeout(() => ok(''), 400))]);
      expect(got).not.toContain('after');
    } finally {
      await h.close();
    }
  });

  test('a refused (401/403) removal does not re-authorize open streams', async () => {
    const { h, origin } = await setup(new Set(['mia@x.test']));
    try {
      const spy = vi.spyOn(h.eventBus, 'revalidate');
      const body = { teamId: 'default', login: 'mia@x.test' };
      expect((await post(origin, '/rpc/remove_team_member', {}, body)).status).toBe(401);
      expect((await post(origin, '/rpc/remove_team_member', { 'x-test-user': 'mia@x.test' }, body)).status).toBe(403);
      expect(spy).not.toHaveBeenCalled();
      expect((await post(origin, '/rpc/remove_team_member', { 'x-vanguard-hub-token': TOKEN }, body)).status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      await h.close();
    }
  });

  test('revoking a device session ends its stream', async () => {
    const { h, origin } = await setup(new Set(['dev-1']));
    try {
      const reader = await connect(origin, { 'x-vanguard-hub-token': 'dev-1' });
      const revoke = await post(origin, '/api/device/revoke', { 'x-vanguard-hub-token': 'dev-1' });
      expect(revoke.status).toBe(200);
      await ends(reader);
    } finally {
      await h.close();
    }
  });

  test('signing out a browser session ends its stream', async () => {
    const { h, origin } = await setup(new Set(['mia@x.test']));
    try {
      const reader = await connect(origin, { 'x-test-user': 'mia@x.test' });
      const out = await post(origin, '/api/auth/sign-out', { 'x-test-user': 'mia@x.test' });
      expect(out.status).toBe(200);
      await ends(reader);
    } finally {
      await h.close();
    }
  });
});

describe('callerRechecker', () => {
  const noAdmins = { isAdmin: (): boolean => false };
  const stored = { user: { id: 'old-owner', email: 'owner@hub.invalid', name: 'Owner' }, owner: true, hubAdmin: false };

  test('a stored owner: true whose user id is no longer the identity owner is not the owner', async () => {
    // A local/server mode switch or a recreated auth.sqlite: the identity's owner now has another id.
    const identity = { owner: { id: 'new-owner', email: 'owner@hub.invalid', name: 'Owner' }, userById: async (id: string) => ({ id, email: 'owner@hub.invalid', name: 'Owner' }) };
    expect(await callerRechecker(identity, noAdmins)(stored)).toMatchObject({ user: { id: 'old-owner' }, owner: false });
    // The same id is still the owner.
    expect(await callerRechecker({ ...identity, owner: { ...identity.owner, id: 'old-owner' } }, noAdmins)(stored)).toMatchObject({ owner: true, hubAdmin: false });
  });

  test('the user is the one userById returns now: a refreshed emailVerified replaces the snapshot', async () => {
    const identity = { owner: { id: 'owner', email: 'o@x.test', name: 'O' }, userById: async (id: string) => ({ id, email: 'new@x.test', name: 'Ann', emailVerified: true }) };
    const snapshot = { user: { id: 'ann', email: 'old@x.test', name: 'Ann', emailVerified: false }, owner: false, hubAdmin: false };
    expect(await callerRechecker(identity, noAdmins)(snapshot)).toEqual({ user: { id: 'ann', email: 'new@x.test', name: 'Ann', emailVerified: true }, owner: false, hubAdmin: false });
    expect(await callerRechecker({ ...identity, userById: async () => undefined }, noAdmins)(snapshot)).toBeUndefined();
  });
});

describe('eventRepoPath', () => {
  test('reads a bare path, a repoPath/path field, or a run event\'s repository by runId', () => {
    const runs = new Map([['r1', '/a']]);
    expect(eventRepoPath('/a', runs)).toBe('/a');
    expect(eventRepoPath({ repoPath: '/b' }, runs)).toBe('/b');
    expect(eventRepoPath({ path: '/c' }, runs)).toBe('/c');
    expect(eventRepoPath({ runId: 'r1', event: { type: 'log' } }, runs)).toBe('/a');
    expect(eventRepoPath({ runId: 'r2', event: { type: 'log' } }, runs)).toBeUndefined();
    expect(eventRepoPath({ line: 'x' }, runs)).toBeUndefined();
  });
});

describe('push wiring', () => {
  test('a stored owner: true under an id that is not the identity owner receives no push; the real owner does', async () => {
    const { createServer } = await import('node:http');
    const { registerPushToken } = await import('./push.js');
    const bodies: { to: string }[][] = [];
    const expo = createServer((rq, rs) => {
      let b = '';
      rq.on('data', (c) => (b += c));
      rq.on('end', () => {
        bodies.push(JSON.parse(b) as { to: string }[]);
        rs.writeHead(200, { 'content-type': 'application/json' });
        rs.end('{}');
      });
    });
    await new Promise<void>((r) => expo.listen(0, '127.0.0.1', r));
    const pushUrl = `http://127.0.0.1:${(expo.address() as AddressInfo).port}`;
    const base = localOnlyIdentity();
    const identity = { ...base, userById: async (id: string) => (id === 'stale-owner' ? { id, email: 'x@x.test', name: 'X' } : base.userById(id)) };
    const cfg = await mkdtemp(join(tmpdir(), 'vanguard-hub-push-cfg-'));
    const h = createHubServer({ uiDir, configDir: cfg, browseRoot, bind: { isLoopback: true, allowAdd: false }, seedRepoPath: repo, deps: unimplementedDeps(), identity, pushUrl, pushIntervalMs: 50 });
    try {
      await savePaths(cfg, [repo]);
      await registerPushToken(cfg, { token: 'ExponentPushToken[ghost]', platform: 'ios', userId: 'stale-owner', owner: true });
      await registerPushToken(cfg, { token: 'ExponentPushToken[real]', platform: 'ios', userId: 'local-owner', owner: true });
      await h.listen(0, '127.0.0.1');
      await vi.waitFor(async () => expect(await readFile(join(cfg, 'push-notified.json'), 'utf8').catch(() => '')).not.toBe(''));
      // A card that waits on a question appears after the first (record-only) pass.
      await mkdir(join(repo, '.taskcell', 'runs', 'gh-27'), { recursive: true });
      await writeFile(join(repo, '.taskcell', 'runs', 'gh-27', '2026-11-17T15-53-58-120Z-implementer.json'), JSON.stringify({ taskId: 'gh-27', timestamp: '2026-11-17T15:53:58.120Z', stage: 'implementer', turns: 1, durationMs: 1, worktreePath: '', worktreePreserved: false, completed: false, exitReason: 'incomplete', finalText: 'which file?' }));
      await vi.waitFor(() => expect(bodies.length).toBeGreaterThan(0), { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 200));
      expect(bodies.flat().map((m) => m.to)).toEqual(['ExponentPushToken[real]']);
    } finally {
      await h.close();
      expo.close();
      await rm(cfg, { recursive: true, force: true });
    }
  });
});
