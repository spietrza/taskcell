// Boots the real standalone sidecar (llm-proxy-server.mjs) as a child process and exercises ONLY the
// short-circuit paths (404 disallowed-path gate, 401 wrong-nonce) so no real upstream is contacted.
// This is the regression guard for the module-level `upstreamKind` binding: if it shadowed the
// per-request `upstream` socket again, the request handler would TDZ-crash and the 404 assertion
// (which runs the line-~108 gate) would fail with a connection reset instead of a clean 404.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { execa } from 'execa';
import { request, createServer } from 'node:http';
import { mkdtemp, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createLlmProxyServer } from './llm-proxy-server.mjs';
import { CODEX_CLIENT_ID, MAX_REPLAYS } from './llm-proxy-rewrite.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const serverPath = join(here, 'llm-proxy-server.mjs');

// Spawn the sidecar with the test secret file + port. Wrapped so `Child` below captures the exact
// execa generic (its options literal) — typing the field as bare `ResultPromise` clashes under
// exactOptionalPropertyTypes.
function spawnServer(secretFile: string, port: number) {
  return execa('node', [serverPath], {
    env: { LLM_PROXY_SECRET_FILE: secretFile, PORT: String(port) },
    stdio: 'pipe',
    reject: false,
  });
}
type Child = ReturnType<typeof spawnServer>;

type Started = { port: number; child: Child; dir: string };

/** GET an ephemeral port that is almost certainly free by binding :0 via a throwaway listener. */
async function freePort(): Promise<number> {
  const { createServer } = await import('node:net');
  return new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** Fire one HTTP request to the sidecar and resolve with the status code (body ignored). */
function hit(port: number, method: string, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Resolve true if a bare TCP connect to the port succeeds (listener is up); false otherwise. */
async function tcpUp(port: number): Promise<boolean> {
  const { connect } = await import('node:net');
  return new Promise<boolean>((resolve) => {
    const sock = connect(port, '127.0.0.1');
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => {
      sock.destroy();
      resolve(false);
    });
  });
}

/**
 * Poll (bare TCP, no HTTP — so this probe never runs the path gate and can't itself trip the bug)
 * until the child server is listening. The TDZ crash, if present, surfaces later in the test body's
 * HTTP calls as a connection reset → a clear assertion failure rather than this helper hanging.
 */
async function waitUntilUp(port: number, child: Child, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  // If the child dies during boot, surface that immediately instead of timing out.
  let exited = false;
  child.catch(() => {
    exited = true;
  });
  for (;;) {
    if (exited) throw new Error('llm-proxy child exited during boot');
    if (await tcpUp(port)) return;
    if (Date.now() > deadline) throw new Error('llm-proxy did not start listening in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Boot the sidecar on a fresh temp directory. `secretBody` may be a builder taking that directory:
 * the chatgpt kind requires AUTH_FILE to sit in the sidecar's own credential directory, which is the
 * secret file's directory — known only once this helper has created it.
 */
async function startServer(secretBody: string | ((dir: string) => string)): Promise<Started> {
  const dir = await mkdtemp(join(tmpdir(), 'vg-llm-proxy-test-'));
  const secretFile = join(dir, 'secret');
  await writeFile(secretFile, typeof secretBody === 'string' ? secretBody : secretBody(dir), 'utf8');
  const port = await freePort();
  const child = spawnServer(secretFile, port);
  await waitUntilUp(port, child);
  return { port, child, dir };
}

describe('llm-proxy-server (booted child)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  function track(s: Started): Started {
    cleanups.push(async () => {
      s.child.kill('SIGKILL');
      await s.child.catch(() => {});
      await rm(s.dir, { recursive: true, force: true });
    });
    return s;
  }

  it('anthropic: 404 on disallowed path and 401 on wrong nonce (no upstream contacted)', async () => {
    const s = track(await startServer('UPSTREAM=anthropic\nMODE=api\nSECRET=sk-ant-test\nNONCE=real-nonce\n'));
    // Disallowed path runs the path gate (the line that TDZ-crashed under the shadowing bug).
    expect(await hit(s.port, 'POST', '/v1/models')).toBe(404);
    expect(await hit(s.port, 'GET', '/nope')).toBe(404);
    // Allowed path but wrong nonce → 401, short-circuits before any forward.
    expect(
      await hit(s.port, 'POST', '/v1/messages', { authorization: 'Bearer wrong-nonce' }),
    ).toBe(401);
  }, 60_000);

  it('refuses an encoded body it cannot inspect for egress tools with 415 (no upstream contacted)', async () => {
    const s = track(await startServer('UPSTREAM=anthropic\nMODE=api\nSECRET=sk-ant-test\nNONCE=real-nonce\n'));
    expect(
      await hit(s.port, 'POST', '/v1/messages', { authorization: 'Bearer real-nonce', 'content-encoding': 'gzip' }),
    ).toBe(415);
  }, 60_000);

  it('openai: 404 on disallowed path and 401 on wrong nonce (no upstream contacted)', async () => {
    const s = track(await startServer('UPSTREAM=openai\nSECRET=sk-openai-test\nNONCE=real-nonce\n'));
    expect(await hit(s.port, 'POST', '/v1/models')).toBe(404);
    expect(await hit(s.port, 'POST', '/v1/messages')).toBe(404); // openai rejects anthropic path
    expect(
      await hit(s.port, 'POST', '/v1/responses', { authorization: 'Bearer wrong-nonce' }),
    ).toBe(401);
  }, 60_000);

  it('zai: allows the anthropic-compatible /v1/messages path, rejects openai paths and wrong nonce', async () => {
    const s = track(await startServer('UPSTREAM=zai\nSECRET=zai-test-key\nNONCE=real-nonce\n'));
    // z.ai's coding endpoint is Anthropic-Messages-compatible: /v1/messages is allowed, /v1/responses is not.
    expect(await hit(s.port, 'POST', '/v1/responses')).toBe(404);
    expect(await hit(s.port, 'POST', '/v1/models')).toBe(404);
    // Allowed path but wrong nonce -> 401, short-circuits before any forward to api.z.ai.
    expect(
      await hit(s.port, 'POST', '/v1/messages', { authorization: 'Bearer wrong-nonce' }),
    ).toBe(401);
  }, 60_000);

  it('chatgpt: 404 on disallowed path and 401 on wrong nonce (no upstream contacted)', async () => {
    const s = track(await startServer((dir) => chatgptSecretText(dir).text));
    // chatgpt model calls arrive at the bare /responses path, not /v1/responses or /v1/messages.
    expect(await hit(s.port, 'POST', '/v1/responses')).toBe(404);
    expect(await hit(s.port, 'POST', '/v1/messages')).toBe(404);
    expect(
      await hit(s.port, 'POST', '/responses', { authorization: 'Bearer wrong-nonce' }),
    ).toBe(401);
  }, 60_000);
});

interface FakeIdp {
  port: number;
  server: ReturnType<typeof createServer>;
  refreshCalls: () => number;
  revokeCalls: () => number;
  /** Every body the IdP was handed, parsed — so a test can assert the EXACT upstream refresh body. */
  bodies: () => unknown[];
}

/** A tiny local http server standing in for the real auth.openai.com, so the chatgpt refresh/revoke
 *  tests never need (or could even accidentally make) a real network call. `hold`, when given, gates
 *  the refresh response so a test can keep calls in flight. */
function startFakeIdp(
  behavior: {
    refreshStatus?: number;
    refreshBody?: () => string;
    refreshHeaders?: Record<string, string>;
    revokeStatus?: number;
    hold?: Promise<void>;
  } = {},
): Promise<FakeIdp> {
  let refreshCalls = 0;
  let revokeCalls = 0;
  const bodies: unknown[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        bodies.push(JSON.parse(raw));
      } catch {
        bodies.push(raw);
      }
      if (req.url === '/oauth/token') {
        refreshCalls += 1;
        const respond = (): void => {
          res.writeHead(behavior.refreshStatus ?? 200, { 'content-type': 'application/json', ...behavior.refreshHeaders });
          res.end(behavior.refreshBody?.() ?? JSON.stringify({
            access_token: `real-access-${randomUUID()}`,
            refresh_token: `real-refresh-${randomUUID()}`,
            id_token: `real-id-token-${randomUUID()}`,
          }));
        };
        if (behavior.hold !== undefined) void behavior.hold.then(respond);
        else respond();
        return;
      }
      if (req.url === '/oauth/revoke') {
        revokeCalls += 1;
        res.writeHead(behavior.revokeStatus ?? 200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404).end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ port, server, refreshCalls: () => refreshCalls, revokeCalls: () => revokeCalls, bodies: () => bodies });
    });
  });
}

/** POST a refresh grant carrying the run's placeholder token. */
function postRefresh(port: number, refreshPlaceholder: string): Promise<{ status: number; text: string }> {
  return postJson(port, '/oauth/token', JSON.stringify({ refresh_token: refreshPlaceholder }));
}

/** Mocks Date.now() at a value the caller advances manually, for deterministic backoff-timing
 *  assertions. Always restore via the returned function, in a `finally`. */
function mockNow(): { advance: (ms: number) => void; restore: () => void } {
  let now = Date.now();
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  return { advance: (ms: number) => { now += ms; }, restore: () => spy.mockRestore() };
}

/** POST a JSON body on its OWN connection (agent: false) and resolve with the status + body text. */
function postJson(port: number, path: string, body: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** Resolve once the server holds `count` open connections (used to know requests are in flight). */
async function waitForConnections(server: ReturnType<typeof createServer>, count: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const open = await new Promise<number>((resolve) => server.getConnections((_e, n) => resolve(n ?? 0)));
    if (open >= count) return;
    if (Date.now() > deadline) throw new Error(`only ${open} of ${count} connections opened in time`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Starts a given in-process http.Server and resolves once it is accepting connections, returning its port. */
function listenOn(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

interface ChatgptFixture {
  text: string;
  authFile: string;
  nonce: string;
  refreshPlaceholder: string;
  accessToken: string;
  refreshToken: string;
}

/**
 * Secret-file text for a chatgpt-plan sidecar; every credential value is built at runtime, never a
 * hardcoded literal. AUTH_FILE defaults into `credentialDir` because the sidecar refuses to persist
 * anywhere outside its own credential directory.
 */
function chatgptSecretText(credentialDir: string, overrides: Record<string, string> = {}): ChatgptFixture {
  const defaults = {
    UPSTREAM: 'chatgpt',
    NONCE: `nonce-${randomUUID()}`,
    ACCESS_TOKEN: 'a'.repeat(40),
    REFRESH_TOKEN: 'r'.repeat(40),
    ACCOUNT_ID: 'acct_real_123',
    PLAN_TYPE: 'pro',
    REFRESH_PLACEHOLDER: 'p'.repeat(32),
    AUTH_FILE: join(credentialDir, 'codex-auth.json'),
  };
  const fields = { ...defaults, ...overrides };
  const text = Object.entries(fields).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  return {
    text,
    authFile: fields.AUTH_FILE,
    nonce: fields.NONCE,
    refreshPlaceholder: fields.REFRESH_PLACEHOLDER,
    accessToken: fields.ACCESS_TOKEN,
    refreshToken: fields.REFRESH_TOKEN,
  };
}

describe('llm-proxy-server chatgpt auth kind (in-process factory, fake IdP/upstream)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  type Booted = ChatgptFixture & { port: number; credentialDir: string; server: ReturnType<typeof createServer> };

  /** Boots an in-process chatgpt sidecar on a fresh credential directory; teardown is registered. */
  async function bootChatgpt(options: {
    idpPort?: number;
    refreshFloorMs?: number;
    refreshBackoffBaseMs?: number;
    refreshBackoffMaxMs?: number;
    maxRefreshesPerRun?: number;
    forwardTo?: { host: string; port: number; protocol: 'http' | 'https' };
    overrides?: Record<string, string>;
  } = {}): Promise<Booted> {
    const credentialDir = await mkdtemp(join(tmpdir(), 'vg-chatgpt-cred-'));
    const fixture = chatgptSecretText(credentialDir, options.overrides ?? {});
    const server = createLlmProxyServer(fixture.text, {
      credentialDir,
      ...(options.idpPort !== undefined ? { idpBaseUrl: `http://127.0.0.1:${options.idpPort}` } : {}),
      ...(options.refreshFloorMs !== undefined ? { refreshFloorMs: options.refreshFloorMs } : {}),
      ...(options.refreshBackoffBaseMs !== undefined ? { refreshBackoffBaseMs: options.refreshBackoffBaseMs } : {}),
      ...(options.refreshBackoffMaxMs !== undefined ? { refreshBackoffMaxMs: options.refreshBackoffMaxMs } : {}),
      ...(options.maxRefreshesPerRun !== undefined ? { maxRefreshesPerRun: options.maxRefreshesPerRun } : {}),
      ...(options.forwardTo !== undefined ? { forwardTo: options.forwardTo } : {}),
    });
    const port = await listenOn(server);
    cleanups.push(async () => {
      await closeServer(server);
      await rm(credentialDir, { recursive: true, force: true });
    });
    return { ...fixture, port, credentialDir, server };
  }

  /** Starts a fake IdP whose teardown is registered with this describe's cleanups. */
  async function bootIdp(behavior: Parameters<typeof startFakeIdp>[0] = {}): Promise<FakeIdp> {
    const idp = await startFakeIdp(behavior);
    cleanups.push(async () => { await closeServer(idp.server); });
    return idp;
  }

  it('refresh: works without the nonce header given this run\'s placeholder refresh token, refused with any other', async () => {
    const idp = await bootIdp();
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });

    // No Authorization header at all — the real Codex client never sends the sidecar nonce here.
    const ok = await postJson(port, '/oauth/token', JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshPlaceholder }));
    expect(ok.status).toBe(200);
    expect(idp.refreshCalls()).toBe(1);

    const bad = await postJson(port, '/oauth/token', JSON.stringify({ grant_type: 'refresh_token', refresh_token: 'some-other-value' }));
    expect(bad.status).toBe(401);
    expect(idp.refreshCalls()).toBe(1); // the rejected attempt never reaches the IdP
  });

  it('the upstream refresh body is built from fixed fields only — nothing the cell sent is forwarded', async () => {
    const idp = await bootIdp();
    const { port, refreshPlaceholder, refreshToken } = await bootChatgpt({ idpPort: idp.port });

    // Everything here beyond the placeholder is cell-controlled junk: a different grant, a forged
    // client id, an extra scope, an audience. None of it may appear in what the IdP receives.
    const ok = await postJson(port, '/oauth/token', JSON.stringify({
      grant_type: 'client_credentials',
      refresh_token: refreshPlaceholder,
      client_id: 'client-id-forged-by-cell',
      scope: 'openid profile email offline_access',
      audience: 'https://evil.example',
    }));
    expect(ok.status).toBe(200);
    // The fake IdP asserts the EXACT body it received: three fixed fields, the real refresh token.
    expect(idp.bodies()).toEqual([
      { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CODEX_CLIENT_ID },
    ]);
  });

  it('revoke is answered locally: zero upstream calls, the host credential file untouched, and the placeholder dropped', async () => {
    const idp = await bootIdp();
    const { port, authFile, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port, refreshFloorMs: 60_000 });

    // Refresh first so there is a persisted host credential (and a cached refresh) to protect.
    const refreshed = await postJson(port, '/oauth/token', JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshPlaceholder }));
    expect(refreshed.status).toBe(200);
    const before = await readFile(authFile, 'utf8');

    const revoked = await postJson(port, '/oauth/revoke', JSON.stringify({ token: refreshPlaceholder, token_type_hint: 'refresh_token' }));
    expect(revoked.status).toBe(200);
    // The real /oauth/revoke is never called — a run's cell cannot log the host's account out...
    expect(idp.revokeCalls()).toBe(0);
    // ...and nothing else reached the IdP either (only the one refresh above).
    expect(idp.refreshCalls()).toBe(1);
    // ...and the host credential file is byte-for-byte what it was.
    expect(await readFile(authFile, 'utf8')).toBe(before);

    // The run's binding state is gone: the placeholder no longer works on either route, and the
    // cached refresh response it would otherwise have replayed is cleared with it.
    const afterRefresh = await postJson(port, '/oauth/token', JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshPlaceholder }));
    expect(afterRefresh.status).toBe(401);
    expect(afterRefresh.text).not.toContain('id_token');
    const afterRevoke = await postJson(port, '/oauth/revoke', JSON.stringify({ token: refreshPlaceholder }));
    expect(afterRevoke.status).toBe(401);
    expect(idp.refreshCalls()).toBe(1);
    expect(idp.revokeCalls()).toBe(0);
  });

  it('revoke: refused (and still local) when the body does not carry this run\'s placeholder', async () => {
    const idp = await bootIdp();
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });

    const bad = await postJson(port, '/oauth/revoke', JSON.stringify({ token: 'some-other-value' }));
    expect(bad.status).toBe(401);
    expect(idp.revokeCalls()).toBe(0);
    // The refused attempt did not drop the binding either: the real placeholder still refreshes.
    const ok = await postJson(port, '/oauth/token', JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshPlaceholder }));
    expect(ok.status).toBe(200);
  });

  it('refresh response holds only placeholders + a synthetic id_token; the real tokens never reach the cell, and the rotated real tokens land on AUTH_FILE', async () => {
    const idp = await bootIdp();
    const { port, authFile, credentialDir, nonce, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });

    const res = await postJson(port, '/oauth/token', JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshPlaceholder }));
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.text) as { access_token: string; refresh_token: string; id_token: string };
    expect(parsed.access_token).toBe(nonce);
    expect(parsed.refresh_token).toBe(refreshPlaceholder);
    const idSegments = parsed.id_token.split('.');
    expect(idSegments).toHaveLength(3);
    for (const seg of idSegments) expect(seg.length).toBeGreaterThan(0);
    const idPayload = JSON.parse(Buffer.from(idSegments[1] ?? '', 'base64url').toString('utf8'));
    expect(idPayload).toEqual({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_real_123', chatgpt_plan_type: 'pro' } });

    // The real tokens the fake IdP minted are never present anywhere in the cell-facing response.
    const persisted = JSON.parse(await readFile(authFile, 'utf8')) as { tokens: { access_token: string; refresh_token: string; id_token: string } };
    expect(res.text).not.toContain(persisted.tokens.access_token);
    expect(res.text).not.toContain(persisted.tokens.refresh_token);
    expect(persisted.tokens.id_token).toBe(parsed.id_token);
    expect(persisted.tokens.access_token).toMatch(/^real-access-/);
    expect(persisted.tokens.refresh_token).toMatch(/^real-refresh-/);
    // Written via a temp file renamed into place, mode 0600, with no leftover temp file.
    expect((await stat(authFile)).mode & 0o777).toBe(0o600);
    expect(await readdir(credentialDir)).toEqual([basename(authFile)]);
  });

  it('refuses an AUTH_FILE outside the sidecar\'s own credential directory', async () => {
    const credentialDir = await mkdtemp(join(tmpdir(), 'vg-chatgpt-cred-'));
    cleanups.push(async () => { await rm(credentialDir, { recursive: true, force: true }); });

    const outside = chatgptSecretText(credentialDir, { AUTH_FILE: join(tmpdir(), `vg-outside-${randomUUID()}.json`) });
    expect(() => createLlmProxyServer(outside.text, { credentialDir })).toThrow(/AUTH_FILE/);
    // A traversal path that resolves out of the directory is refused the same way.
    const climb = chatgptSecretText(credentialDir, { AUTH_FILE: join(credentialDir, '..', 'escape.json') });
    expect(() => createLlmProxyServer(climb.text, { credentialDir })).toThrow(/AUTH_FILE/);
    // Control characters in AUTH_FILE are rejected with every other credential field.
    const ctrl = chatgptSecretText(credentialDir, { AUTH_FILE: join(credentialDir, 'codex\u0001auth.json') });
    expect(() => createLlmProxyServer(ctrl.text, { credentialDir })).toThrow(/control characters/);
    // The in-directory default is accepted.
    const inside = chatgptSecretText(credentialDir);
    expect(() => createLlmProxyServer(inside.text, { credentialDir })).not.toThrow();
  });

  it('refresh floor: repeated refreshes inside the window make exactly one upstream call, including concurrent ones', async () => {
    const idp = await bootIdp();
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port, refreshFloorMs: 60_000 });

    const call = (): Promise<{ status: number; text: string }> =>
      postJson(port, '/oauth/token', JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshPlaceholder }));
    // Two concurrent calls (neither has settled when the other starts) dedup to one upstream call...
    const [a, b] = await Promise.all([call(), call()]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    // ...and a third, sequential call still inside the floor window reuses the cached result.
    const c = await call();
    expect(c.status).toBe(200);
    expect(idp.refreshCalls()).toBe(1);
  });

  it('a refused refresh answers 401 naming the cause in our own words and telling the user to sign in again', async () => {
    const idp = await bootIdp({
      refreshStatus: 401,
      refreshBody: () => JSON.stringify({ error: { code: 'refresh_token_reused', message: 'IDP-FREE-TEXT with a token in it' } }),
    });
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await postRefresh(port, refreshPlaceholder);
      expect(res.status).toBe(401);
      const message = (JSON.parse(res.text) as { error: { message: string } }).error.message;
      expect(message).toContain('refresh token was already used');
      expect(message).toContain('Sign in again');
      // Nothing the IdP wrote is relayed, to the cell or to the log.
      expect(res.text).not.toContain('IDP-FREE-TEXT');
      expect(err.mock.calls.flat().join('\n')).not.toContain('IDP-FREE-TEXT');
    } finally {
      err.mockRestore();
    }
  });

  it('keeps a known IdP error code, replays the refusal (401) while backing off, and logs it once', async () => {
    const idp = await bootIdp({ refreshStatus: 400, refreshBody: () => JSON.stringify({ error: { code: 'refresh_token_reused', message: 'used' } }) });
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (let i = 0; i < 3; i++) {
        const res = await postRefresh(port, refreshPlaceholder);
        expect(res.status).toBe(401);
        expect((JSON.parse(res.text) as { error: { code: string } }).error.code).toBe('refresh_token_reused');
      }
      expect(idp.refreshCalls()).toBe(1);
      expect(err.mock.calls.flat().filter((l) => String(l).startsWith('llm-proxy: ERROR'))).toHaveLength(1);
    } finally {
      err.mockRestore();
    }
  });

  it.each([
    ['the OAuth string form', JSON.stringify({ error: 'invalid_grant', error_description: 'x' }), 'invalid_grant'],
    ['an unknown refresh_token_* code', JSON.stringify({ error: { code: 'refresh_token_SOMETHING-new' } }), 'refresh_token_refused'],
  ])('a refusal in %s is a 401 with a fixed code', async (_name, body, code) => {
    const idp = await bootIdp({ refreshStatus: 400, refreshBody: () => body });
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });
    const res = await postRefresh(port, refreshPlaceholder);
    expect(res.status).toBe(401);
    expect((JSON.parse(res.text) as { error: { code: string } }).error.code).toBe(code);
    expect(res.text).not.toContain('SOMETHING-new');
  });

  it.each([
    [403, '<html>Attention Required! | WAF</html>'],
    [403, ''],
    [400, JSON.stringify({ error: { code: 'invalid_request', message: 'bad client' } })],
    [401, JSON.stringify({ error: { message: 'no code here' } })],
  ])('a %i that is not a known OAuth refusal (%s) stays a 502 and does not say to sign in again', async (status, body) => {
    const idp = await bootIdp({ refreshStatus: status, refreshBody: () => body });
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });
    const res = await postRefresh(port, refreshPlaceholder);
    expect(res.status).toBe(502);
    expect(res.text).not.toContain('Sign in again');
    expect(res.text).toContain(`HTTP ${status}`);
  });

  it('names an unreachable IdP as the cause of a failed refresh', async () => {
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: 1 }); // nothing listens on port 1
    const res = await postRefresh(port, refreshPlaceholder);
    expect(res.status).toBe(502);
    expect(res.text).toContain('could not be reached');
    expect(res.text).not.toContain('Sign in again');
  });

  it('logs only real IdP exchanges: a transient failure is a warning, replies replayed in the backoff are not logged, a later success logs a recovery', async () => {
    const behavior = { refreshStatus: 503 };
    const idp = await bootIdp(behavior);
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port, refreshBackoffBaseMs: 100, refreshBackoffMaxMs: 100 });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const clock = mockNow();
    try {
      expect((await postRefresh(port, refreshPlaceholder)).status).toBe(502);
      expect((await postRefresh(port, refreshPlaceholder)).status).toBe(502); // backoff: no IdP call, no log line
      expect(idp.refreshCalls()).toBe(1);
      clock.advance(100);
      behavior.refreshStatus = 200;
      expect((await postRefresh(port, refreshPlaceholder)).status).toBe(200);
      expect(err.mock.calls.flat().map(String)).toEqual([
        'llm-proxy: WARNING codex refresh failed: the ChatGPT token refresh failed (idp answered HTTP 503); retry the run',
        'llm-proxy: codex refresh recovered',
      ]);
    } finally {
      clock.restore();
      err.mockRestore();
    }
  });

  it('backs off failed exchanges exponentially and caps real attempts', async () => {
    const idp = await bootIdp({ refreshStatus: 500 });
    const { port, refreshPlaceholder } = await bootChatgpt({
      idpPort: idp.port, refreshBackoffBaseMs: 100, refreshBackoffMaxMs: 200, maxRefreshesPerRun: 3,
    });
    const clock = mockNow();
    const call = (): Promise<{ status: number; text: string }> => postRefresh(port, refreshPlaceholder);
    try {
      for (const delay of [100, 200, 200]) {
        const before = idp.refreshCalls();
        expect((await call()).status).toBe(502);
        expect(idp.refreshCalls()).toBe(before + 1);
        clock.advance(delay - 1);
        expect((await call()).status).toBe(502);
        expect(idp.refreshCalls()).toBe(before + 1);
        clock.advance(1);
      }
      clock.advance(10_000);
      expect((await call()).status).toBe(502);
      expect(idp.refreshCalls()).toBe(3);
    } finally {
      clock.restore();
    }
  });

  it('resets failure backoff after success and permits cached responses at the attempt cap', async () => {
    const floorMs = 60_000;
    const behavior = { refreshStatus: 500 };
    const idp = await bootIdp(behavior);
    const { port, refreshPlaceholder } = await bootChatgpt({
      idpPort: idp.port, refreshFloorMs: floorMs, refreshBackoffBaseMs: 100,
      refreshBackoffMaxMs: 400, maxRefreshesPerRun: 4,
    });
    const clock = mockNow();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const call = (): Promise<{ status: number; text: string }> => postRefresh(port, refreshPlaceholder);
    try {
      expect((await call()).status).toBe(502);
      clock.advance(100);
      behavior.refreshStatus = 200;
      expect((await call()).status).toBe(200);
      vi.advanceTimersByTime(floorMs); // fires the floor timer: the cache expires deterministically
      behavior.refreshStatus = 500;
      expect((await call()).status).toBe(502);
      clock.advance(100);
      behavior.refreshStatus = 200;
      expect((await call()).status).toBe(200);
      expect((await call()).status).toBe(200);
      expect(idp.refreshCalls()).toBe(4);
      vi.advanceTimersByTime(floorMs); // fires the floor timer: the cache expires deterministically
      expect((await call()).status).toBe(502);
      expect(idp.refreshCalls()).toBe(4);
    } finally {
      vi.useRealTimers();
      clock.restore();
    }
  });

  it('does not follow redirects carrying the real refresh token', async () => {
    const target = await bootIdp();
    const idp = await bootIdp({
      refreshStatus: 307,
      refreshHeaders: { location: 'http://127.0.0.1:' + target.port + '/oauth/token' },
    });
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });
    expect((await postRefresh(port, refreshPlaceholder)).status).toBe(502);
    expect(idp.refreshCalls()).toBe(1);
    expect(target.refreshCalls()).toBe(0);
  });

  it('does not warn about rotation when the IdP leaves the refresh token unchanged', async () => {
    const idp = await bootIdp({ refreshBody: () => JSON.stringify({ access_token: 'new-access' }) });
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await postRefresh(port, refreshPlaceholder)).status).toBe(200);
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  it('warns immediately when the refresh token rotates, naming the stale secret', async () => {
    const idp = await bootIdp();
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await postRefresh(port, refreshPlaceholder)).status).toBe(200);
      expect(warning).toHaveBeenCalledTimes(1);
      const [line] = warning.mock.calls[0] ?? [];
      expect(line).toContain('rotated');
      expect(line).toContain('CODEX_AUTH_JSON');
    } finally {
      warning.mockRestore();
    }
  });

  it('run summary: restates the rotation warning once more at server close', async () => {
    const idp = await bootIdp();
    const credentialDir = await mkdtemp(join(tmpdir(), 'vg-chatgpt-cred-'));
    const fixture = chatgptSecretText(credentialDir);
    const server = createLlmProxyServer(fixture.text, { credentialDir, idpBaseUrl: `http://127.0.0.1:${idp.port}` });
    const port = await listenOn(server);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await postRefresh(port, fixture.refreshPlaceholder)).status).toBe(200);
      expect(warning).toHaveBeenCalledTimes(1);
      await closeServer(server);
      expect(warning).toHaveBeenCalledTimes(2);
      const [summaryLine] = warning.mock.calls[1] ?? [];
      expect(summaryLine).toContain('run summary');
      expect(summaryLine).toContain('CODEX_AUTH_JSON');
    } finally {
      warning.mockRestore();
      await rm(credentialDir, { recursive: true, force: true });
    }
  });

  it('IdP routes hold a concurrency slot: the MAX_CONCURRENT-th+1 in-flight refresh gets 503', async () => {
    let release = (): void => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const idp = await bootIdp({ hold });
    const { port, server, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });

    const body = JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshPlaceholder });
    // MAX_CONCURRENT (8) refreshes, each on its own connection, all parked on the gated IdP call.
    const parked = Array.from({ length: 8 }, () => postJson(port, '/oauth/token', body));
    await waitForConnections(server, 8);

    const overflow = await postJson(port, '/oauth/token', body);
    expect(overflow.status).toBe(503);

    release();
    for (const res of await Promise.all(parked)) expect(res.status).toBe(200);
    // Slots are released once the parked requests finish, so the next refresh is served again.
    expect((await postJson(port, '/oauth/token', body)).status).toBe(200);
  });

  it.each(['{}', 'null', '{"access_token":""}', JSON.stringify({ access_token: 'bad\ntoken' }),
    '{"access_token":"valid","refresh_token":42}'])('rejects invalid refresh credentials without persisting: %s', async (refreshBody) => {
    const idp = await bootIdp({ refreshBody: () => refreshBody });
    const { port, authFile, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });
    const res = await postJson(port, '/oauth/token', JSON.stringify({ refresh_token: refreshPlaceholder }));
    expect(res.status).toBe(502);
    await expect(readFile(authFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses an oversized IdP response instead of buffering it', async () => {
    const idp = await bootIdp({ refreshBody: () => 'x'.repeat(2 * 1024 * 1024) });
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });

    const res = await postJson(port, '/oauth/token', JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshPlaceholder }));
    expect(res.status).toBe(502);
  });

  it('answers an oversized IdP request body with a real 413 (not a bare connection reset)', async () => {
    const idp = await bootIdp();
    const { port, refreshPlaceholder } = await bootChatgpt({ idpPort: idp.port });

    // Just past the 64 KiB IdP-request cap, so the whole body is on the wire before the 413 lands.
    const oversized = JSON.stringify({ refresh_token: refreshPlaceholder, pad: 'x'.repeat(70 * 1024) });
    const res = await postJson(port, '/oauth/token', oversized);
    expect(res.status).toBe(413);
    expect(idp.refreshCalls()).toBe(0);
  });

  it('model calls: the upstream always sees the host account id and real access token, even when the cell forges its own', async () => {
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    const fakeUpstream = createServer((req, res) => {
      seenHeaders = req.headers;
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    const upstreamPort = await listenOn(fakeUpstream);
    cleanups.push(async () => { await closeServer(fakeUpstream); });

    const { port, nonce, accessToken } = await bootChatgpt({
      forwardTo: { host: '127.0.0.1', port: upstreamPort, protocol: 'http' },
    });

    const res = await fetch(`http://127.0.0.1:${port}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${nonce}`, 'chatgpt-account-id': 'acct_forged_by_cell', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(seenHeaders['chatgpt-account-id']).toBe('acct_real_123');
    expect(seenHeaders['authorization']).toBe(`Bearer ${accessToken}`);
  });

  it('without a chatgpt-plan credential, an anthropic sidecar still behaves exactly as before', async () => {
    const text = 'UPSTREAM=anthropic\nMODE=api\nSECRET=sk-ant-test\nNONCE=real-nonce\n';
    const server = createLlmProxyServer(text);
    const port = await listenOn(server);
    cleanups.push(async () => { await closeServer(server); });

    const res = await fetch(`http://127.0.0.1:${port}/v1/models`, { method: 'POST' });
    expect(res.status).toBe(404);
    const unauthorized = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-nonce' },
    });
    expect(unauthorized.status).toBe(401);
  });

  it('rotating subscription tokens: a 429 cools the token and the same request is retried on the next; all out passes the 429 through', async () => {
    const seen: string[] = [];
    const fakeUpstream = createServer((req, res) => {
      seen.push(String(req.headers['authorization']));
      req.resume();
      if (req.headers['authorization'] === 'Bearer tok-one' || seen.length > 3) {
        res.writeHead(429, { 'content-type': 'application/json', 'anthropic-ratelimit-unified-status': 'rejected' });
        res.end('{"type":"error"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    const upstreamPort = await listenOn(fakeUpstream);
    cleanups.push(async () => { await closeServer(fakeUpstream); });
    const server = createLlmProxyServer('UPSTREAM=anthropic\nMODE=subscription\nSECRET=tok-one\nNONCE=real-nonce\nSECRET_2=tok-two\n', {
      forwardTo: { host: '127.0.0.1', port: upstreamPort, protocol: 'http' },
    });
    const port = await listenOn(server);
    cleanups.push(async () => { await closeServer(server); });
    const call = (): Promise<Response> => fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', headers: { authorization: 'Bearer real-nonce' }, body: '{}' });

    const first = await call();
    expect(first.status).toBe(200);
    expect(seen).toEqual(['Bearer tok-one', 'Bearer tok-two']);
    expect((await call()).status).toBe(200); // token 1 stays cooling
    expect(seen.slice(2)).toEqual(['Bearer tok-two']);
  });

  it('rotating subscription tokens: with every token cooling the upstream 429 reaches the client unchanged', async () => {
    const seen: string[] = [];
    const fakeUpstream = createServer((req, res) => {
      seen.push(String(req.headers['authorization']));
      req.resume();
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120', 'anthropic-ratelimit-unified-status': 'rejected' });
      res.end('{"type":"error","error":{"type":"rate_limit_error"}}');
    });
    const upstreamPort = await listenOn(fakeUpstream);
    cleanups.push(async () => { await closeServer(fakeUpstream); });
    const server = createLlmProxyServer('UPSTREAM=anthropic\nMODE=subscription\nSECRET=tok-one\nNONCE=real-nonce\nSECRET_2=tok-two\n', {
      forwardTo: { host: '127.0.0.1', port: upstreamPort, protocol: 'http' },
    });
    const port = await listenOn(server);
    cleanups.push(async () => { await closeServer(server); });
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', headers: { authorization: 'Bearer real-nonce' }, body: '{}' });
    expect(res.status).toBe(429);
    expect(await res.text()).toContain('rate_limit_error');
    expect(seen).toEqual(['Bearer tok-one', 'Bearer tok-two']); // each token tried once, no loop
    // Both are cooling now: a later request still gets the upstream's 429 straight through.
    expect((await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', headers: { authorization: 'Bearer real-nonce' }, body: '{}' })).status).toBe(429);
    expect(seen).toHaveLength(3);
  });

  const ROTATING = 'UPSTREAM=anthropic\nMODE=subscription\nSECRET=tok-one\nNONCE=real-nonce\nSECRET_2=tok-two\n';
  const startRotating = async (handler: Parameters<typeof createServer>[1]): Promise<{ port: number; call: () => Promise<Response> }> => {
    const fakeUpstream = createServer(handler);
    const upstreamPort = await listenOn(fakeUpstream);
    cleanups.push(async () => { await closeServer(fakeUpstream); });
    const server = createLlmProxyServer(ROTATING, { forwardTo: { host: '127.0.0.1', port: upstreamPort, protocol: 'http' } });
    const port = await listenOn(server);
    cleanups.push(async () => { await closeServer(server); });
    return { port, call: () => fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', headers: { authorization: 'Bearer real-nonce' }, body: '{}' }) };
  };

  it('rotating subscription tokens: a transient 429 retries the same token after retry-after and does not cool it', async () => {
    const seen: string[] = [];
    const { call } = await startRotating((req, res) => {
      seen.push(String(req.headers['authorization']));
      req.resume();
      if (seen.length === 1) {
        res.writeHead(429, { 'retry-after': '0', 'anthropic-ratelimit-unified-status': 'allowed' });
        res.end('{"type":"error"}');
        return;
      }
      res.writeHead(200);
      res.end('{"ok":true}');
    });
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(200);
    expect(seen).toEqual(['Bearer tok-one', 'Bearer tok-one', 'Bearer tok-one']);
  });

  it('rotating subscription tokens: a plan-limit body without the status header also rotates', async () => {
    const seen: string[] = [];
    const { call } = await startRotating((req, res) => {
      seen.push(String(req.headers['authorization']));
      req.resume();
      if (seen.length === 1) {
        res.writeHead(429);
        res.end('{"error":{"message":"Claude usage limit reached"}}');
        return;
      }
      res.writeHead(200);
      res.end('{}');
    });
    expect((await call()).status).toBe(200);
    expect(seen).toEqual(['Bearer tok-one', 'Bearer tok-two']);
  });

  it('rotating subscription tokens: replays are capped per request, then the 429 passes through', async () => {
    let calls = 0;
    const { call } = await startRotating((req, res) => {
      calls += 1;
      req.resume();
      res.writeHead(429, { 'retry-after': '0' });
      res.end('{"type":"error","error":{"type":"rate_limit_error"}}');
    });
    const res = await call();
    expect(res.status).toBe(429);
    expect(await res.text()).toContain('rate_limit_error');
    expect(calls).toBe(1 + MAX_REPLAYS);
  });

  it('rotating subscription tokens: a client that hung up during the 429 is not replayed upstream', async () => {
    let calls = 0;
    const { port } = await startRotating((req, res) => {
      calls += 1;
      req.resume();
      setTimeout(() => {
        res.writeHead(429, { 'anthropic-ratelimit-unified-status': 'rejected' });
        res.end('{}');
      }, 150);
    });
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/messages', headers: { authorization: 'Bearer real-nonce' } });
    req.on('error', () => undefined);
    req.end('{}');
    await new Promise((r) => setTimeout(r, 50));
    req.destroy();
    await new Promise((r) => setTimeout(r, 400));
    expect(calls).toBe(1);
  });

  it('rotating subscription tokens: a client that hangs up during the retry wait is not replayed', async () => {
    let calls = 0;
    const { port } = await startRotating((req, res) => {
      calls += 1;
      req.resume();
      res.writeHead(429, { 'retry-after': '1' });
      res.end('{}');
    });
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/messages', headers: { authorization: 'Bearer real-nonce' } });
    req.on('error', () => undefined);
    req.end('{}');
    await new Promise((r) => setTimeout(r, 300));
    req.destroy();
    await new Promise((r) => setTimeout(r, 1200));
    expect(calls).toBe(1);
  });

  it('rotating subscription tokens: a 5xx is not a rate limit and does not rotate', async () => {
    const seen: string[] = [];
    const { call } = await startRotating((req, res) => {
      seen.push(String(req.headers['authorization']));
      req.resume();
      res.writeHead(529, { 'anthropic-ratelimit-unified-status': 'rejected' });
      res.end('{}');
    });
    expect((await call()).status).toBe(529);
    expect(seen).toEqual(['Bearer tok-one']);
  });

  it.each([401, 403])('rotating subscription tokens: a %i on token 1 continues on token 2 and token 1 stays dead', async (status) => {
    const seen: string[] = [];
    const { call } = await startRotating((req, res) => {
      seen.push(String(req.headers['authorization']));
      req.resume();
      res.writeHead(req.headers['authorization'] === 'Bearer tok-one' ? status : 200);
      res.end('{}');
    });
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(200);
    expect(seen).toEqual(['Bearer tok-one', 'Bearer tok-two', 'Bearer tok-two']);
  });

  it('rotating subscription tokens: every token refused answers the fixed classified 401', async () => {
    const { call } = await startRotating((req, res) => {
      req.resume();
      res.writeHead(401);
      res.end('UPSTREAM-BODY');
    });
    const res = await call();
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain('UPSTREAM-BODY');
  });

  it('rotating subscription tokens: every terminal credential note names the credential it is on', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const refused = await startRotating((req, res) => {
        req.resume();
        res.writeHead(401);
        res.end('{}');
      });
      await refused.call();
      const limited = await startRotating((req, res) => {
        req.resume();
        res.writeHead(429, { 'anthropic-ratelimit-unified-status': 'rejected', 'retry-after': '120' });
        res.end('{}');
      });
      await limited.call();
      const notes = err.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('llm-proxy: credential'));
      expect(notes.find((l) => l.includes('no credential is left'))).toMatch(/; on credential 2$/);
      expect(notes.find((l) => l.includes('every credential is out'))).toMatch(/; on credential [12]$/);
    } finally {
      err.mockRestore();
    }
  });

  it('refuses a control character in a SECRET_n credential', () => {
    expect(() => createLlmProxyServer(`${ROTATING}SECRET_3=tok\u0001three\n`)).toThrow(/control characters/);
  });

  it.each([401, 403])('an anthropic upstream %i is answered with a fixed classified error, never the upstream body', async (status) => {
    const fakeUpstream = createServer((req, res) => {
      req.resume();
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{"error":"UPSTREAM-BODY-sk-ant-leak"}');
    });
    const upstreamPort = await listenOn(fakeUpstream);
    cleanups.push(async () => { await closeServer(fakeUpstream); });
    const server = createLlmProxyServer('UPSTREAM=anthropic\nMODE=api\nSECRET=sk-ant-test\nNONCE=real-nonce\n', {
      forwardTo: { host: '127.0.0.1', port: upstreamPort, protocol: 'http' },
    });
    const port = await listenOn(server);
    cleanups.push(async () => { await closeServer(server); });
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer real-nonce', 'content-type': 'application/json' },
      body: '{}',
    });
    const text = await res.text();
    expect(res.status).toBe(401);
    expect(text).toContain('the Claude credential was refused');
    expect(text).not.toContain('UPSTREAM-BODY');
    expect(JSON.parse(text).error.type).toBe('authentication_error');
    const lines = logged.mock.calls.map((c) => String(c[0]));
    logged.mockRestore();
    expect(lines.some((l) => l.startsWith(`POST /v1/messages -> ${status} `))).toBe(true);
    expect(lines.join('\n')).not.toContain('UPSTREAM-BODY');
  });
});


describe('llm-proxy-server (execa 10 handle)', () => {
  it('exposes the Node ChildProcess via nodeChildProcess and reports a SIGKILL teardown', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'llm-proxy-handle-'));
    const secretFile = join(dir, 'secret');
    await writeFile(secretFile, 'nonce\n');
    const child = spawnServer(secretFile, await freePort());
    try {
      expect(child.nodeChildProcess.pid).toBe(child.pid);
      expect(child.nodeChildProcess.exitCode).toBeNull();
      child.kill('SIGKILL');
      const result = await child;
      expect(result.isTerminated).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
