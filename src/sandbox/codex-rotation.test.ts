import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, readFile, writeFile, stat, lstat, chmod, symlink, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { codexWriteBackDecision, reportRotation, verifiedCodexAccountId } from './codex-rotation.js';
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
  const auth = (over: Record<string, unknown> = {}, tokens: Record<string, unknown> = {}): string =>
    JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acct', id_token: 'h.p.s', access_token: 'a1', refresh_token: 'r1', ...tokens }, last_refresh: '2026-01-01T00:00:00Z', ...over });
  const stored = auth();

  it('merges only the token fields and last_refresh, keeping every other stored field', () => {
    const prior = auth({ OPENAI_API_KEY: 'sk-keep', extra: { x: 1 } });
    const file = auth({ last_refresh: '2026-01-02T00:00:00Z', OPENAI_API_KEY: 'sk-planted', extra: 'planted' }, { account_id: 'planted', id_token: 'h.p.s2', access_token: 'a2', refresh_token: 'r2' });
    const decision = codexWriteBackDecision(prior, file, 'acct');
    expect('write' in decision && JSON.parse(decision.write)).toEqual({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: 'sk-keep',
      extra: { x: 1 },
      tokens: { account_id: 'acct', id_token: 'h.p.s2', access_token: 'a2', refresh_token: 'r2' },
      last_refresh: '2026-01-02T00:00:00Z',
    });
  });
  it('skips when the verified account id is not the stored one', () => {
    expect(codexWriteBackDecision(stored, auth({ last_refresh: '2026-01-02T00:00:00Z' }, { refresh_token: 'r2' }), 'other')).toHaveProperty('skip');
  });
  it('skips a malformed file', () => {
    expect(codexWriteBackDecision(stored, '{nope', 'acct')).toHaveProperty('skip');
    expect(codexWriteBackDecision(stored, '[]', 'acct')).toHaveProperty('skip');
    expect(codexWriteBackDecision(stored, auth({ auth_mode: 'apikey' }, { refresh_token: 'r2' }), 'acct')).toHaveProperty('skip');
    expect(codexWriteBackDecision(stored, auth({}, { refresh_token: 'bad token\n' }), 'acct')).toHaveProperty('skip');
  });
  it('skips an unchanged file', () => {
    expect(codexWriteBackDecision(stored, JSON.stringify(JSON.parse(stored), null, 2), 'acct')).toEqual({ skip: "the run's auth.json is unchanged" });
  });
  it('skips a refresh with a missing or invalid last_refresh', () => {
    const noStamp = JSON.parse(auth({}, { refresh_token: 'r2' })) as Record<string, unknown>;
    delete noStamp.last_refresh;
    expect(codexWriteBackDecision(stored, JSON.stringify(noStamp), 'acct')).toHaveProperty('skip');
    expect(codexWriteBackDecision(stored, auth({ last_refresh: 'garbage' }, { refresh_token: 'r2' }), 'acct')).toHaveProperty('skip');
  });
  it('skips a refresh older than the stored one', () => {
    const newer = auth({ last_refresh: '2026-02-01T00:00:00Z' }, { refresh_token: 'r3' });
    expect(codexWriteBackDecision(newer, auth({ last_refresh: '2026-01-02T00:00:00Z' }, { refresh_token: 'r2' }), 'acct')).toHaveProperty('skip');
  });
  it('orders sub-millisecond last_refresh stamps exactly, whichever run completes first', () => {
    const earlier = auth({ last_refresh: '2026-01-02T00:00:00.123456Z' }, { access_token: 'a2', refresh_token: 'r2' });
    const later = auth({ last_refresh: '2026-01-02T00:00:00.1234567Z' }, { access_token: 'a3', refresh_token: 'r3' });
    // Earlier refresh stored first: the later one replaces it.
    const decision = codexWriteBackDecision(earlier, later, 'acct');
    expect('write' in decision && (JSON.parse(decision.write) as { tokens: { refresh_token: string } }).tokens.refresh_token).toBe('r3');
    // Later refresh stored first: the earlier one is skipped.
    expect(codexWriteBackDecision(later, earlier, 'acct')).toEqual({ skip: "the stored credential was refreshed more recently than the run's auth.json" });
  });
  it('skips a different refresh token with the same last_refresh, in either write order', () => {
    const a = auth({ last_refresh: '2026-01-02T00:00:00.1234Z' }, { access_token: 'a2', refresh_token: 'r2' });
    const b = auth({ last_refresh: '2026-01-02T00:00:00.123400Z' }, { access_token: 'a3', refresh_token: 'r3' });
    expect(codexWriteBackDecision(a, b, 'acct')).toHaveProperty('skip');
    expect(codexWriteBackDecision(b, a, 'acct')).toHaveProperty('skip');
  });
  it('skips a last_refresh more than 5 minutes in the future, so it cannot block later refreshes', () => {
    const now = Date.parse('2026-01-02T00:00:00Z');
    expect(codexWriteBackDecision(stored, auth({ last_refresh: '2026-01-02T00:06:00Z' }, { refresh_token: 'r2' }), 'acct', now)).toEqual({
      skip: "the run's auth.json has a last_refresh in the future",
    });
    expect(codexWriteBackDecision(stored, auth({ last_refresh: '2026-01-02T00:04:00Z' }, { refresh_token: 'r2' }), 'acct', now)).toHaveProperty('write');
  });
  it('keeps the stored credential for a same-timestamp file, even with the same refresh token (a changed access token)', () => {
    expect(codexWriteBackDecision(stored, auth({}, { access_token: 'a2' }), 'acct')).toEqual({ skip: "the run's auth.json was not refreshed after the stored credential" });
  });
});

