import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, readFile, writeFile, stat, lstat, chmod, symlink, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { codexWriteBackDecision, reportRotation, verifiedCodexAccountId, createJwksFetcher } from './codex-rotation.js';
import { CODEX_CLIENT_ID } from './llm-proxy-rewrite.mjs';

const rotated = JSON.stringify({ tokens: { access_token: 'new-access', refresh_token: 'new-refresh', id_token: 'synthetic' }, last_refresh: '2026-01-01T00:00:00Z' });
const host = JSON.stringify({ OPENAI_API_KEY: 'sk-keep', tokens: { id_token: 'real-id', access_token: 'old-access', refresh_token: 'old-refresh' }, last_refresh: 'old' });

afterEach(() => vi.restoreAllMocks());

const setup = async (content: string): Promise<{ dir: string; file: string; env: NodeJS.ProcessEnv }> => {
  const dir = await mkdtemp(join(tmpdir(), 'rot-'));
  const file = join(dir, 'auth.json');
  await writeFile(file, content);
  return { dir, file, env: { CODEX_AUTH_FILE: file } };
};

describe('reportRotation sanitising', () => {
  it.each([
    ['a control character in a token', { tokens: { access_token: 'a\x1b[0m', refresh_token: 'new-refresh' } }],
    ['a non-string refresh token', { tokens: { access_token: 'a', refresh_token: 5 } }],
    ['a control character in the refresh token', { tokens: { access_token: 'a', refresh_token: 'new\x1brefresh' } }],
    ['an empty refresh token', { tokens: { access_token: 'a', refresh_token: '' } }],
    ['a C1 control in a token', { tokens: { access_token: 'a\u009b', refresh_token: 'new-refresh' } }],
    ['a bidi override in a token', { tokens: { access_token: 'a\u202e', refresh_token: 'new-refresh' } }],
    ['an over-long token', { tokens: { access_token: 'a'.repeat(9000), refresh_token: 'new-refresh' } }],
    ['a control character in last_refresh', { tokens: { access_token: 'a', refresh_token: 'new-refresh' }, last_refresh: '2026\x1b[0m' }],
    ['an over-long last_refresh', { tokens: { access_token: 'a', refresh_token: 'new-refresh' }, last_refresh: '2'.repeat(100) }],
    ['a non-string last_refresh', { tokens: { access_token: 'a', refresh_token: 'new-refresh' }, last_refresh: { x: 1 } }],
  ])('leaves the host file alone on %s', async (_n, bad) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { file, env } = await setup(host);
    await reportRotation(JSON.stringify(bad), 'old-refresh', env);
    expect(await readFile(file, 'utf8')).toBe(host);
  });
});

describe('reportRotation', () => {
  it('merges only access/refresh tokens and last_refresh, atomically at 0600, keeping the real id_token and API key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { dir, file, env } = await setup(host);
    await reportRotation(rotated, 'old-refresh', env);
    const out = JSON.parse(await readFile(file, 'utf8')) as { OPENAI_API_KEY: string; tokens: Record<string, string>; last_refresh: string };
    expect(out.OPENAI_API_KEY).toBe('sk-keep');
    expect(out.tokens).toEqual({ id_token: 'real-id', access_token: 'new-access', refresh_token: 'new-refresh' });
    expect(out.last_refresh).toBe('2026-01-01T00:00:00Z');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual(['auth.json']);
    expect(warn.mock.calls.flat().join('\n')).toContain('rotated');
  });

  it('is silent when the refresh token did not change', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { file, env } = await setup(host);
    await reportRotation(JSON.stringify({ tokens: { refresh_token: 'old-refresh' } }), 'old-refresh', env);
    expect(warn).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe(host);
  });

  it('leaves a host file alone when it holds a different (newer) refresh token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { file, env } = await setup(host);
    await reportRotation(rotated, 'started-with-this', env);
    expect(await readFile(file, 'utf8')).toBe(host);
    const out = warn.mock.calls.flat().join('\n');
    expect(out).toContain('did not come from a local auth file');
    // A stored credential (hub run): no path on this machine, no local sign-in advice.
    expect(out).not.toContain(file);
    expect(out).not.toContain('codex login');
  });

  it('a symlinked auth.json is resolved once: the target is updated (0600) and the link stays a link', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { dir, file } = await setup(host);
    await mkdir(join(dir, 'link'));
    const link = join(dir, 'link', 'auth.json');
    await symlink(file, link);
    await reportRotation(rotated, 'old-refresh', { CODEX_AUTH_FILE: link });
    expect(await readFile(file, 'utf8')).toContain('new-refresh');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readdir(join(dir, 'link'))).toEqual(['auth.json']);
    expect((await readdir(dir)).sort()).toEqual(['auth.json', 'link']);
    expect(warn.mock.calls.flat().join('\n')).toContain('written back');
  });

  it('a symlink to a file holding another token is left alone, like a regular file', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { dir, file } = await setup(host);
    const link = join(dir, 'link.json');
    await symlink(file, link);
    await reportRotation(rotated, 'started-with-this', { CODEX_AUTH_FILE: link });
    expect(await readFile(file, 'utf8')).toBe(host);
  });

  it('updates a CODEX_AUTH_JSON held by this process, so its later runs are not refused; another token is left alone', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { file } = await setup(host);
    const env: NodeJS.ProcessEnv = { CODEX_AUTH_FILE: file, CODEX_AUTH_JSON: host };
    await reportRotation(rotated, 'old-refresh', env);
    const held = JSON.parse(env.CODEX_AUTH_JSON!) as { OPENAI_API_KEY: string; tokens: Record<string, string> };
    expect(held.OPENAI_API_KEY).toBe('sk-keep');
    expect(held.tokens).toEqual({ id_token: 'real-id', access_token: 'new-access', refresh_token: 'new-refresh' });
    expect(warn.mock.calls.flat().join('\n')).toContain('Later runs of this process');

    const other: NodeJS.ProcessEnv = { CODEX_AUTH_FILE: file, CODEX_AUTH_JSON: host };
    await reportRotation(rotated, 'started-with-this', other);
    expect(other.CODEX_AUTH_JSON).toBe(host);
  });

  it('the written file is 0600 even when the original was world-readable and the umask is permissive', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { file, env } = await setup(host);
    await chmod(file, 0o644);
    // process.umask(mask) throws in worker threads: this needs Vitest's forks pool (the default here).
    const prev = process.umask(0);
    try {
      await reportRotation(rotated, 'old-refresh', env);
    } finally {
      process.umask(prev);
    }
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, 'utf8')).toContain('new-refresh');
  });

  it('does not write a rotated credential without an access token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { dir, file, env } = await setup(host);
    await reportRotation(JSON.stringify({ tokens: { refresh_token: 'new-refresh' } }), 'old-refresh', env);
    expect(await readFile(file, 'utf8')).toBe(host);
    expect(await readdir(dir)).toEqual(['auth.json']);
    expect(warn.mock.calls.flat().join('\n')).toContain('Could not write');
  });

  it('refuses a non-regular file (a directory) at the auth path', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = await mkdtemp(join(tmpdir(), 'rot-'));
    await mkdir(join(dir, 'auth.json'));
    await reportRotation(rotated, 'old-refresh', { CODEX_AUTH_FILE: join(dir, 'auth.json') });
    expect(await readdir(dir)).toEqual(['auth.json']);
    expect(warn.mock.calls.flat().join('\n')).toContain('did not come from a local auth file');
  });

  it('reports (not throws) a missing host file and leaves no temp file', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = await mkdtemp(join(tmpdir(), 'rot-'));
    await reportRotation(rotated, 'old-refresh', { CODEX_AUTH_FILE: join(dir, 'nope.json') });
    const out = warn.mock.calls.flat().join('\n');
    expect(out).toContain('save a current credential there again');
    expect(out).not.toContain(dir);
    expect(out).not.toContain('codex login');
    expect(await readdir(dir)).toEqual([]);
  });

  it('CI: no file write; log and job summary say the stored secret is stale', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { dir, file } = await setup(host);
    const summary = join(dir, 'summary.md');
    await reportRotation(rotated, 'old-refresh', { CI: '1', CODEX_AUTH_FILE: file, GITHUB_STEP_SUMMARY: summary });
    expect(await readFile(file, 'utf8')).toBe(host);
    expect(await readFile(summary, 'utf8')).toContain('CODEX_AUTH_JSON secret is now stale');
    expect(warn.mock.calls.flat().join('\n')).toContain('now stale');
  });
});

// A locally generated RS256 key stands in for OpenAI's: no network in tests.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] };
const idToken = (accountId = 'acct', claims: Record<string, unknown> = {}, kid = 'k1', key = privateKey): string => {
  const enc = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
  const body = `${enc({ alg: 'RS256', kid, typ: 'JWT' })}.${enc({ iss: 'https://auth.openai.com', aud: [CODEX_CLIENT_ID], 'https://api.openai.com/auth': { chatgpt_account_id: accountId }, ...claims })}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
};

// The access token: same issuer and keys, the API as audience, an expiry.
const accessToken = (accountId = 'acct', claims: Record<string, unknown> = {}, kid = 'k1', key = privateKey): string =>
  idToken(accountId, { aud: ['https://api.openai.com/v1'], exp: Math.floor(Date.now() / 1000) + 3600, ...claims }, kid, key);

describe('verifiedCodexAccountId', () => {
  const file = (token: string, accountId = 'acct', access = accessToken()): string =>
    JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: accountId, id_token: token, access_token: access, refresh_token: 'r' } });
  const fetchJwks = async (): Promise<unknown> => jwks;

  it('returns the account id of a genuinely signed id_token', async () => {
    expect(await verifiedCodexAccountId(file(idToken('acct-9'), 'acct', accessToken('acct-9')), fetchJwks)).toBe('acct-9');
  });
  it('ignores the sandbox-written tokens.account_id: only the signed claim counts', async () => {
    expect(await verifiedCodexAccountId(file(idToken('attacker'), 'victim', accessToken('attacker')), fetchJwks)).toBe('attacker');
  });
  it('rejects the genuine id_token paired with a forged, unsigned, foreign-account, expired or unverifiable access token', async () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const [h, p] = accessToken().split('.');
    const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none', kid: 'k1' })).toString('base64url')}.${p}.`;
    const noExp = accessToken('acct', { exp: undefined });
    for (const access of [accessToken('acct', {}, 'k1', other), unsigned, `${h}.${p}`, accessToken('other'), accessToken('acct', { exp: 1 }), accessToken('acct', { iss: 'https://evil.example' }), noExp, 'opaque']) {
      expect(await verifiedCodexAccountId(file(idToken(), 'acct', access), fetchJwks)).toBeUndefined();
    }
  });
  it('rejects a bad signature, an unknown kid, another issuer or audience, and an unsigned token', async () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const [h, p] = idToken().split('.');
    const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none', kid: 'k1' })).toString('base64url')}.${p}.`;
    for (const token of [idToken('acct', {}, 'k1', other), idToken('acct', {}, 'k2'), idToken('acct', { iss: 'https://evil.example' }), idToken('acct', { aud: 'app_other' }), unsigned, `${h}.${p}`]) {
      expect(await verifiedCodexAccountId(file(token), fetchJwks)).toBeUndefined();
    }
  });
  it('returns undefined when the JWKS cannot be fetched or the file has no id_token', async () => {
    expect(await verifiedCodexAccountId(file(idToken()), async () => { throw new Error('offline'); })).toBeUndefined();
    expect(await verifiedCodexAccountId(file(idToken()), async () => ({}))).toBeUndefined();
    expect(await verifiedCodexAccountId('{"tokens":{}}', fetchJwks)).toBeUndefined();
  });
});

describe('codexWriteBackDecision', () => {
  // An access token carrying `iat` (read unverified here: verifiedCodexAccountId has checked the file already).
  const at = (iat: number | undefined, tag = ''): string => `h.${Buffer.from(JSON.stringify({ iat, tag })).toString('base64url')}.s`;
  const auth = (over: Record<string, unknown> = {}, tokens: Record<string, unknown> = {}): string =>
    JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acct', id_token: 'h.p.s', access_token: at(100), refresh_token: 'r1', ...tokens }, last_refresh: '2026-01-01T00:00:00Z', ...over });
  const stored = auth();
  // A stored credential whose access token carries no iat: last_refresh orders it.
  const legacy = (over: Record<string, unknown> = {}, tokens: Record<string, unknown> = {}): string => auth(over, { access_token: 'a1', ...tokens });
  const notLater = { skip: "the run's access token was not issued after the stored one" };

  it('merges only the token fields and last_refresh, keeping every other stored field', () => {
    const prior = auth({ OPENAI_API_KEY: 'sk-keep', extra: { x: 1 } });
    const file = auth({ last_refresh: '2026-01-02T00:00:00Z', OPENAI_API_KEY: 'sk-planted', extra: 'planted' }, { account_id: 'planted', id_token: 'h.p.s2', access_token: at(200), refresh_token: 'r2' });
    const decision = codexWriteBackDecision(prior, file, 'acct');
    expect('write' in decision && JSON.parse(decision.write)).toEqual({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: 'sk-keep',
      extra: { x: 1 },
      tokens: { account_id: 'acct', id_token: 'h.p.s2', access_token: at(200), refresh_token: 'r2' },
      last_refresh: '2026-01-02T00:00:00Z',
    });
  });
  it('skips when the verified account id is not the stored one', () => {
    expect(codexWriteBackDecision(stored, auth({}, { access_token: at(200), refresh_token: 'r2' }), 'other')).toHaveProperty('skip');
  });
  it('skips a malformed file', () => {
    expect(codexWriteBackDecision(stored, '{nope', 'acct')).toHaveProperty('skip');
    expect(codexWriteBackDecision(stored, '[]', 'acct')).toHaveProperty('skip');
    expect(codexWriteBackDecision(stored, auth({ auth_mode: 'apikey' }, { access_token: at(200), refresh_token: 'r2' }), 'acct')).toHaveProperty('skip');
    expect(codexWriteBackDecision(stored, auth({}, { access_token: at(200), refresh_token: 'bad token\n' }), 'acct')).toHaveProperty('skip');
    expect(codexWriteBackDecision(stored, auth({}, { access_token: at(undefined), refresh_token: 'r2' }), 'acct')).toEqual({ skip: "the run's access token has no iat" });
  });
  it('skips an unchanged file', () => {
    expect(codexWriteBackDecision(stored, JSON.stringify(JSON.parse(stored), null, 2), 'acct')).toEqual({ skip: "the run's auth.json is unchanged" });
  });
  it('orders by the access token iat: a later-issued token wins whatever its last_refresh, an earlier or same-issued one is skipped', () => {
    expect(codexWriteBackDecision(stored, auth({ last_refresh: '2020-01-01T00:00:00Z' }, { access_token: at(200), refresh_token: 'r2' }), 'acct')).toHaveProperty('write');
    expect(codexWriteBackDecision(stored, auth({ last_refresh: '2026-01-05T00:00:00Z' }, { access_token: at(50), refresh_token: 'r2' }), 'acct')).toEqual(notLater);
    expect(codexWriteBackDecision(stored, auth({}, { access_token: at(100, 'other'), refresh_token: 'r2' }), 'acct')).toEqual(notLater);
  });
  it('equal iat keeps the stored credential even with a later fractional last_refresh; a higher iat with an identical last_refresh is written', () => {
    const prior = auth({ last_refresh: '2026-01-02T00:00:00.1Z' });
    expect(codexWriteBackDecision(prior, auth({ last_refresh: '2026-01-02T00:00:00.2Z' }, { access_token: at(100, 'other'), refresh_token: 'r2' }), 'acct')).toEqual(notLater);
    expect(codexWriteBackDecision(prior, auth({ last_refresh: '2026-01-02T00:00:00.1Z' }, { access_token: at(101), refresh_token: 'r2' }), 'acct')).toHaveProperty('write');
  });
  it('rejects a last_refresh more than 5 minutes in the future before comparing iat, even with a newer token', () => {
    const now = Date.parse('2026-01-02T00:00:00Z');
    const future = { skip: "the run's auth.json has a last_refresh in the future" };
    expect(codexWriteBackDecision(stored, auth({ last_refresh: '2099-01-01T00:00:00Z' }, { access_token: at(200), refresh_token: 'r2' }), 'acct', now)).toEqual(future);
    expect(codexWriteBackDecision(stored, auth({ last_refresh: '2026-01-02T00:06:00Z' }, { access_token: at(200), refresh_token: 'r2' }), 'acct', now)).toEqual(future);
    expect(codexWriteBackDecision(stored, auth({ last_refresh: '2026-01-02T00:04:00Z' }, { access_token: at(200), refresh_token: 'r2' }), 'acct', now)).toHaveProperty('write');
  });
  it('skips a file that changes only last_refresh: it is data, not ordering', () => {
    expect(codexWriteBackDecision(stored, auth({ last_refresh: '2026-01-05T00:00:00Z' }), 'acct')).toEqual(notLater);
  });
  it('a replayed old token with an edited last_refresh cannot block a later genuine refresh', () => {
    expect(codexWriteBackDecision(stored, auth({ last_refresh: '2026-01-05T00:00:00Z' }, { access_token: at(50, 'old'), refresh_token: 'r0' }), 'acct')).toEqual(notLater);
    const genuine = auth({ last_refresh: '2026-01-02T00:00:00Z' }, { access_token: at(200), refresh_token: 'r2' });
    expect(codexWriteBackDecision(stored, genuine, 'acct')).toHaveProperty('write');
    // A far-future last_refresh already stored next to a real token does not hold back a later-issued one either.
    expect(codexWriteBackDecision(auth({ last_refresh: '2099-01-01T00:00:00Z' }, { access_token: at(150), refresh_token: 'r1b' }), genuine, 'acct')).toHaveProperty('write');
  });
  it('stored token without an iat: skips a refresh with a missing or invalid last_refresh', () => {
    const noStamp = JSON.parse(auth({}, { access_token: at(200), refresh_token: 'r2' })) as Record<string, unknown>;
    delete noStamp.last_refresh;
    expect(codexWriteBackDecision(legacy(), JSON.stringify(noStamp), 'acct')).toHaveProperty('skip');
    expect(codexWriteBackDecision(legacy(), auth({ last_refresh: 'garbage' }, { access_token: at(200), refresh_token: 'r2' }), 'acct')).toHaveProperty('skip');
  });
  it('stored token without an iat: orders sub-millisecond last_refresh stamps exactly, older or tied is skipped', () => {
    const later = auth({ last_refresh: '2026-01-02T00:00:00.1234567Z' }, { access_token: at(300), refresh_token: 'r3' });
    const decision = codexWriteBackDecision(legacy({ last_refresh: '2026-01-02T00:00:00.123456Z' }, { refresh_token: 'r2' }), later, 'acct');
    expect('write' in decision && (JSON.parse(decision.write) as { tokens: { refresh_token: string } }).tokens.refresh_token).toBe('r3');
    const earlier = auth({ last_refresh: '2026-01-02T00:00:00.123456Z' }, { access_token: at(200), refresh_token: 'r2' });
    expect(codexWriteBackDecision(legacy({ last_refresh: '2026-01-02T00:00:00.1234567Z' }, { refresh_token: 'r3' }), earlier, 'acct')).toEqual({
      skip: "the stored credential was refreshed more recently than the run's auth.json",
    });
    expect(codexWriteBackDecision(legacy(), auth({}, { access_token: at(200) }), 'acct')).toEqual({ skip: "the run's auth.json was not refreshed after the stored credential" });
  });
});


describe('createJwksFetcher', () => {
  const good = jwks;
  const opts = { delaysMs: [1, 2], sleep: async (): Promise<void> => {} };
  it('retries a failed fetch, then succeeds', async () => {
    const once = vi.fn().mockRejectedValueOnce(new Error('blip')).mockResolvedValue(good);
    expect(await createJwksFetcher(once, opts)()).toEqual(good);
    expect(once).toHaveBeenCalledTimes(2);
  });
  it('gives up after the bounded retries', async () => {
    const once = vi.fn().mockRejectedValue(new Error('down'));
    await expect(createJwksFetcher(once, opts)()).rejects.toThrow('down');
    expect(once).toHaveBeenCalledTimes(3);
  });
  it('reuses a cached JWKS until it expires', async () => {
    let t = 0;
    const once = vi.fn().mockResolvedValue(good);
    const f = createJwksFetcher(once, { ...opts, ttlMs: 100, now: () => t });
    await f();
    t = 50;
    await f();
    expect(once).toHaveBeenCalledTimes(1);
    t = 200;
    await f();
    expect(once).toHaveBeenCalledTimes(2);
  });
  it('a fresh fetch bypasses the cache', async () => {
    const once = vi.fn().mockResolvedValue(good);
    const f = createJwksFetcher(once, opts);
    await f();
    await f(true);
    expect(once).toHaveBeenCalledTimes(2);
  });
  it('an unusable JWKS is retried and never cached', async () => {
    const once = vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({ keys: [] }).mockResolvedValue(good);
    const f = createJwksFetcher(once, opts);
    expect(await f()).toEqual(good);
    expect(once).toHaveBeenCalledTimes(3);
    once.mockReset().mockResolvedValue({});
    await expect(f(true)).rejects.toThrow(/no usable RSA key/);
    expect(once).toHaveBeenCalledTimes(3);
    // The forced refresh failed: the valid set is still served from the cache.
    expect(await f()).toEqual(good);
  });
  it('an RSA key with empty or undersized material is unusable: retried, never replaces the cache', async () => {
    const malformed = { keys: [{ kty: 'RSA', kid: 'k1', n: '', e: '' }, { kty: 'RSA', kid: 'k2', n: 'AQAB', e: 'AQAB' }] };
    const once = vi.fn().mockResolvedValue(good);
    const f = createJwksFetcher(once, opts);
    expect(await f()).toEqual(good);
    once.mockReset().mockResolvedValue(malformed);
    await expect(f(true)).rejects.toThrow(/no usable RSA key/);
    expect(once).toHaveBeenCalledTimes(3);
    expect(await f()).toEqual(good);
    const onError = vi.fn();
    const file = JSON.stringify({ tokens: { id_token: 'a', access_token: 'b' } });
    expect(await verifiedCodexAccountId(file, async () => malformed, Date.now(), onError)).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });
  it('a usable sibling does not hide a malformed key for the token: the notice still fires', async () => {
    const onError = vi.fn();
    const mixed = { keys: [{ kty: 'RSA', kid: 'k1', n: '', e: '' }, { ...jwks.keys[0], kid: 'other' }] };
    const fetchJwks = vi.fn(async () => mixed);
    expect(await verifiedCodexAccountId(JSON.stringify({ tokens: { id_token: idToken(), access_token: accessToken() } }), fetchJwks, Date.now(), onError)).toBeUndefined();
    expect(fetchJwks).toHaveBeenCalledWith(true);
    expect(onError).toHaveBeenCalledTimes(1);
  });
  it('a non-200 response is retried and never cached, even with usable keys', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(good), { status: 206 }))
      .mockResolvedValue(new Response(JSON.stringify(good), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      expect(await createJwksFetcher(undefined, opts)()).toEqual(good);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('concurrent callers share one in-flight fetch', async () => {
    const once = vi.fn().mockResolvedValue(good);
    const f = createJwksFetcher(once, opts);
    expect(await Promise.all([f(), f(), f(true)])).toEqual([good, good, good]);
    expect(once).toHaveBeenCalledTimes(1);
  });
  it('an unusable JWKS reaches the caller as a fetch failure', async () => {
    const onError = vi.fn();
    const file = JSON.stringify({ tokens: { id_token: 'a', access_token: 'b' } });
    expect(await verifiedCodexAccountId(file, async () => ({}), Date.now(), onError)).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });
  it('reports a fetch failure to the caller', async () => {
    const onError = vi.fn();
    const file = JSON.stringify({ tokens: { id_token: 'a', access_token: 'b' } });
    expect(await verifiedCodexAccountId(file, async () => { throw new Error('x'); }, Date.now(), onError)).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });
});
