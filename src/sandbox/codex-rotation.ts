import { appendFile, chmod, lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CODEX_CLIENT_ID } from './llm-proxy-rewrite.mjs';

/** Where a local run's Codex credential lives: `CODEX_AUTH_FILE`, else `$CODEX_HOME|~/.codex/auth.json`. */
const hostCodexAuthFile = (env: NodeJS.ProcessEnv): string =>
  env.CODEX_AUTH_FILE || join(env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json');

/** CI sources CODEX_AUTH_JSON from a stored secret; there is no host file to hand a rotation back to. */
export const isCi = (env: NodeJS.ProcessEnv): boolean => [env.CI, env.GITHUB_ACTIONS].some((v) => v !== undefined && v !== '' && v !== '0' && v !== 'false');

const MAX_TOKEN = 8192;
const MAX_LAST_REFRESH = 64;
const clean = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_TOKEN && /^[\x21-\x7e]+$/.test(v);
const cleanTimestamp = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_LAST_REFRESH && /^[\x20-\x7e]+$/.test(v);

type AuthJson = { tokens?: { access_token?: unknown; refresh_token?: unknown; id_token?: unknown; account_id?: unknown }; last_refresh?: unknown; [k: string]: unknown };

const parse = (json: string): AuthJson | undefined => {
  try {
    const v: unknown = JSON.parse(json);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as AuthJson) : undefined;
  } catch {
    return undefined;
  }
};

/** `current` with the rotated access/refresh tokens and `last_refresh` merged in; undefined when `rotated` lacks a printable-ASCII, bounded-length string access/refresh token or has a malformed `last_refresh`. */
const merge = (current: AuthJson, rotated: AuthJson): AuthJson | undefined => {
  const access = rotated.tokens?.access_token;
  const refresh = rotated.tokens?.refresh_token;
  if (!clean(access) || !clean(refresh)) return undefined;
  if (rotated.last_refresh !== undefined && !cleanTimestamp(rotated.last_refresh)) return undefined;
  const merged: AuthJson = { ...current, tokens: { ...current.tokens, access_token: access, refresh_token: refresh } };
  if (rotated.last_refresh !== undefined) merged.last_refresh = rotated.last_refresh;
  return merged;
};

/**
 * Reports a refresh-token rotation seen in the sidecar on the host and hands the rotated credential
 * back. `rotatedJson` is the sidecar's persisted auth.json (synthetic id_token, no API key), so only its
 * access/refresh tokens and `last_refresh` are merged — everything else in the target is kept. No
 * rotation (same refresh token) → silent.
 * This process: a `CODEX_AUTH_JSON` in `env` that still holds the token the run started with is updated
 * in memory, so a later run of the same process (`taskcell watch`, a second stage) is not refused.
 * Local run: written atomically, 0600, to the file the credential came from (`CODEX_AUTH_FILE`, else
 * `~/.codex/auth.json`; a symlink is resolved once) — but only while that file still holds the refresh
 * token this run started with, so a newer sign-in is never overwritten. A `CODEX_AUTH_JSON` copy held
 * anywhere else (another shell, the hub credential store) is not touched and is named as stale.
 * `storedCredential` (a hub run on a user's stored credential): no host file is written, even one that
 * happens to hold the same refresh token.
 * CI: the stored secret is now stale; the log and the job summary say so.
 * Never throws.
 */
export async function reportRotation(
  rotatedJson: string,
  originalRefreshToken: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { storedCredential?: boolean } = {},
): Promise<void> {
  const rotated = parse(rotatedJson);
  const refresh = rotated?.tokens?.refresh_token;
  if (rotated === undefined || typeof refresh !== 'string' || refresh === originalRefreshToken) return;
  const lines = ['taskcell: the Codex (ChatGPT) refresh token was rotated during this run.'];
  const held = parse(env.CODEX_AUTH_JSON ?? '');
  const inMemory = held?.tokens?.refresh_token === originalRefreshToken ? merge(held, rotated) : undefined;
  if (inMemory !== undefined) env.CODEX_AUTH_JSON = JSON.stringify(inMemory);
  if (isCi(env)) {
    const stale = 'The stored CODEX_AUTH_JSON secret is now stale: sign in again (codex login) and re-set the secret from ~/.codex/auth.json.';
    lines.push(stale);
    const summary = env.GITHUB_STEP_SUMMARY;
    if (summary) await appendFile(summary, `\n- Note: ${stale}\n`).catch(() => {});
  } else {
    const later = inMemory !== undefined ? 'Later runs of this process use the rotated token. ' : '';
    const written = opts.storedCredential === true ? undefined : await handBack(hostCodexAuthFile(env), originalRefreshToken, rotated);
    // No local file held this credential (a hub run on a stored one, an export from elsewhere): name no
    // path on this machine and no local sign-in — the copy it came from is what must be replaced.
    lines.push(written ?? `${later}The credential this run started with did not come from a local auth file, so nothing was written back. The stored copy it came from (hub Settings → Credentials, an exported CODEX_AUTH_JSON) holds the old token: save a current credential there again.`);
    if (written !== undefined) lines.push(`${later}Any CODEX_AUTH_JSON exported or stored elsewhere (another shell, the hub credential store) holds the old token: set it again from the auth file.`);
  }
  for (const l of lines) console.warn(l);
}

/**
 * Merges the rotated tokens into `file`, at least as safely as the sidecar's own persist: a symlinked
 * `file` (dotfile managers) is resolved once and every check is made on the target, which must be a
 * regular file still holding the refresh token this run started with (so it is the file the credential
 * came from, not a newer sign-in). Written via a fresh `O_EXCL` sibling temp file chmod'd 0600
 * explicitly (the `mode:` option is masked by umask) and renamed over the target. Returns the line to log, or undefined when `file`
 * is not where this run's credential came from (missing, not a regular file, or holding another token):
 * it is then left alone.
 */
async function handBack(file: string, original: string, rotated: AuthJson): Promise<string | undefined> {
  let tmp: string | undefined;
  let held = false;
  try {
    const target = await realpath(file);
    const before = await lstat(target);
    if (!before.isFile()) return undefined;
    const current = parse(await readFile(target, 'utf8'));
    if (current?.tokens?.refresh_token !== original) return undefined; // not this run's source, or a newer sign-in: left alone
    held = true;
    const merged = merge(current, rotated);
    if (merged === undefined) throw new Error('rotated credential has no access token');
    // Set before the write so a write that fails half-way (ENOSPC) is still removed; the name is ours alone.
    tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600, flag: 'wx' }); // wx: O_EXCL, never follows a planted link
    await chmod(tmp, 0o600);
    // The target must be the file that was read, untouched: not swapped (inode) and not rewritten in
    // place by a concurrent `codex` (mtime/size). Codex takes no lock, so a write landing between this
    // check and the rename can still be lost.
    const now = await lstat(target);
    if (!now.isFile() || now.ino !== before.ino || now.dev !== before.dev || now.mtimeMs !== before.mtimeMs || now.size !== before.size) {
      throw new Error('auth file changed during write-back');
    }
    await rename(tmp, target);
    return `The rotated tokens were written back to ${target}.`;
  } catch {
    if (tmp !== undefined) await rm(tmp, { force: true }).catch(() => {});
    if (!held) return undefined; // missing or unreadable: not where the credential came from
    return `Could not write the rotated credential back to ${file}; the old token is dead — sign in again (codex login).`;
  }
}

const OPENAI_ISSUER = 'https://auth.openai.com';
/** Fetches OpenAI's published signing keys (a JWKS document); injected in tests. */
/** `fresh` bypasses any cache (a token named a key the cached set lacks). */
export type JwksFetcher = (fresh?: boolean) => Promise<unknown>;
const fetchOpenAiJwksOnce: JwksFetcher = async () => {
  const res = await fetch(`${OPENAI_ISSUER}/.well-known/jwks.json`, { signal: AbortSignal.timeout(5000) });
  // Exactly 200: `res.ok` would also accept a partial 206 or a bodiless 204.
  if (res.status !== 200) throw new Error(`JWKS HTTP ${res.status}`);
  return res.json();
};

/** Waits between JWKS fetch attempts: a failed fetch is retried after each, then given up. */
const JWKS_RETRY_DELAYS_MS = [250, 750];
/** A fetched JWKS is reused for this long, so one outage does not block verification. */
const JWKS_CACHE_MS = 60 * 60_000;

/** Whether `k` is an RSA JWK with a `kid` whose key material imports as a real key (at least 2048 bits, non-zero exponent). */
const usableRsaKey = (k: Record<string, unknown> | null): boolean => {
  if (k?.kty !== 'RSA' || typeof k.kid !== 'string' || typeof k.n !== 'string' || typeof k.e !== 'string') return false;
  try {
    // Node imports an empty modulus as a 0-bit key, so check the parsed size, not just that it imports.
    const details = createPublicKey({ key: k as JsonWebKey, format: 'jwk' }).asymmetricKeyDetails;
    return (details?.modulusLength ?? 0) >= 2048 && (details?.publicExponent ?? 0n) > 0n;
  } catch {
    return false;
  }
};
/** The usable RSA keys of `jwks`; throws when it has none, so an unusable set counts as a fetch failure. */
const usableJwksKeys = (jwks: unknown): unknown[] => {
  const keys = (jwks as { keys?: unknown } | null)?.keys;
  const usable = Array.isArray(keys) ? keys.filter(usableRsaKey) : [];
  if (usable.length > 0) return usable;
  throw new Error('JWKS has no usable RSA key');
};

/** A JWKS fetcher that retries `fetchOnce` with a short bounded backoff and caches a success for `ttlMs`. A response
 * without a usable key counts as a failure: it is retried and never cached, so it cannot replace a good set.
 * Concurrent callers share one in-flight fetch. */
export function createJwksFetcher(
  fetchOnce: JwksFetcher = fetchOpenAiJwksOnce,
  opts: { delaysMs?: readonly number[]; ttlMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): JwksFetcher & { reset: () => void } {
  const { delaysMs = JWKS_RETRY_DELAYS_MS, ttlMs = JWKS_CACHE_MS, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), now = Date.now } = opts;
  let cached: { jwks: unknown; at: number } | undefined;
  let inflight: Promise<unknown> | undefined;
  const load = async (): Promise<unknown> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const jwks = await fetchOnce();
        usableJwksKeys(jwks);
        cached = { jwks, at: now() };
        return jwks;
      } catch (error) {
        const delay = delaysMs[attempt];
        if (delay === undefined) throw error;
        await sleep(delay);
      }
    }
  };
  const fetcher = async (fresh?: boolean): Promise<unknown> => {
    if (fresh !== true && cached !== undefined && now() - cached.at < ttlMs) return cached.jwks;
    if (inflight !== undefined) return inflight;
    const pending = load().finally(() => {
      if (inflight === pending) inflight = undefined;
    });
    inflight = pending;
    return pending;
  };
  return Object.assign(fetcher, { reset: (): void => { cached = undefined; inflight = undefined; } });
}
/** The shared fetcher verifiedCodexAccountId uses by default. */
export const openAiJwks = createJwksFetcher();

const jwtSegment = (segment: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

/** The claims of `token` once its RS256 signature checks out against `keys` (a JWKS `keys` value) and it was issued by `auth.openai.com`; undefined otherwise. */
const verifiedClaims = (token: string, keys: unknown): Record<string, unknown> | undefined => {
  const [h, p, sig, ...rest] = token.split('.');
  if (h === undefined || p === undefined || sig === undefined || rest.length > 0) return undefined;
  const header = jwtSegment(h);
  if (header?.alg !== 'RS256' || typeof header.kid !== 'string') return undefined;
  const jwk = Array.isArray(keys) ? (keys as (JsonWebKey & { kid?: unknown })[]).find((k) => k?.kid === header.kid && k.kty === 'RSA') : undefined;
  if (jwk === undefined) return undefined;
  if (!verify('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sig, 'base64url'))) return undefined;
  const claims = jwtSegment(p);
  return claims?.iss === OPENAI_ISSUER ? claims : undefined;
};
/** Whether `keys` holds the RSA key `token`'s header names. */
const hasSigningKey = (token: string, keys: unknown): boolean => {
  const kid = jwtSegment(token.split('.')[0] ?? '')?.kid;
  return Array.isArray(keys) && keys.some((k: { kid?: unknown; kty?: unknown } | null) => k?.kid === kid && k?.kty === 'RSA');
};
const accountClaim = (claims: Record<string, unknown>): string | undefined => {
  const id = (claims['https://api.openai.com/auth'] as { chatgpt_account_id?: unknown } | undefined)?.chatgpt_account_id;
  return typeof id === 'string' && id !== '' ? id : undefined;
};

/**
 * The ChatGPT account id of a run's auth.json, read from its `tokens.id_token` only once that JWT's RS256
 * signature checks out against OpenAI's JWKS and it was issued by `auth.openai.com` to the Codex client.
 * Its `tokens.access_token` must verify too (same keys and issuer, the same account, not expired), so a kept
 * genuine id_token cannot carry a forged or foreign access token into storage; its audience is the API, not the
 * Codex client, so that is not checked. Undefined when either cannot be verified for any reason (no token, fetch
 * failed, unknown kid, bad signature, wrong issuer or audience, no account claim, expired access token). The
 * id_token's expiry is not checked: an old but genuine token still names its account.
 */
export async function verifiedCodexAccountId(file: string, fetchJwks: JwksFetcher = openAiJwks, now: number = Date.now(), onFetchError?: (error: unknown) => void): Promise<string | undefined> {
  try {
    const tokens = parse(file)?.tokens;
    const idToken = tokens?.id_token;
    const accessToken = tokens?.access_token;
    if (!clean(idToken) || !clean(accessToken)) return undefined;
    const keysFrom = async (fresh?: boolean): Promise<unknown> => {
      try {
        // An unusable set (no RSA key at all) is a fetch failure, not a verdict on the token.
        return usableJwksKeys(await fetchJwks(fresh));
      } catch (error) {
        onFetchError?.(error);
        throw error;
      }
    };
    let keys = await keysFrom();
    // A key OpenAI added since the cached set was fetched: refresh once before refusing the token.
    if (!hasSigningKey(idToken, keys) || !hasSigningKey(accessToken, keys)) keys = await keysFrom(true);
    // Still no usable key for a token after the refresh (unknown kid, or malformed material for it): report it like a
    // fetch failure, so a skipped write-back always reaches the re-login notice.
    if (!hasSigningKey(idToken, keys) || !hasSigningKey(accessToken, keys)) {
      onFetchError?.(new Error('JWKS has no usable key for the refreshed tokens'));
      return undefined;
    }
    const id = verifiedClaims(idToken, keys);
    if (id === undefined || !(Array.isArray(id.aud) ? id.aud : [id.aud]).includes(CODEX_CLIENT_ID)) return undefined;
    const account = accountClaim(id);
    const access = verifiedClaims(accessToken, keys);
    if (account === undefined || access === undefined || accountClaim(access) !== account) return undefined;
    // The refresh_token is opaque and cannot be verified: accepted, since the sandbox already holds and can use or burn this credential in direct mode.
    return typeof access.exp === 'number' && access.exp * 1000 > now ? account : undefined;
  } catch {
    return undefined;
  }
}

/** `last_refresh` as [whole seconds since epoch, fraction digits padded to 12], so sub-millisecond stamps order exactly; undefined when malformed. */
const refreshStamp = (v: unknown): [number, string] | undefined => {
  const m = typeof v === 'string' ? /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,12}))?(Z|[+-]\d{2}:\d{2})$/.exec(v) : null;
  if (m === null) return undefined;
  const seconds = Date.parse(`${m[1]}${m[3]}`);
  return Number.isNaN(seconds) ? undefined : [seconds, (m[2] ?? '').padEnd(12, '0')];
};
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const compareStamps =(a: [number, string], b: [number, string]): number => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
/** The `iat` claim of a JWT's payload, read without verification (the caller verified the token, or trusts it); undefined when absent. */
const tokenIat = (token: unknown): number | undefined => {
  const iat = typeof token === 'string' ? jwtSegment(token.split('.')[1] ?? '')?.iat : undefined;
  return typeof iat === 'number' && Number.isFinite(iat) ? iat : undefined;
};

/**
 * Direct-mode write-back: may the auth.json a run left in its Codex home refresh the `stored` credential?
 * The file is untrusted (the agent can write it): `verifiedAccountId` must come from verifiedCodexAccountId on the
 * same file and equal the stored credential's account id. Only its tokens (id/access/refresh) and `last_refresh` are
 * merged in; every other stored field is kept. It must be `auth_mode: chatgpt` and change the stored credential.
 * Refreshes are ordered by the issuer: the run's (verified) access token must carry an `iat` strictly greater than the
 * stored access token's, so a replayed old token cannot block a later refresh and a slower earlier run never overwrites
 * a later one; an equal `iat` keeps the stored credential. A `last_refresh` more than 5 minutes in the future is
 * rejected and never stored; otherwise it is data only: a file that changes it alone is skipped. Only a stored credential whose
 * access token has no readable `iat` is ordered by `last_refresh` (full precision; older or tied is skipped).
 * Returns the JSON to store, or `{ skip }` with the reason to log (never a value).
 */
export function codexWriteBackDecision(stored: string, file: string, verifiedAccountId: string, now: number = Date.now()): { write: string } | { skip: string } {
  const next = parse(file);
  const prior = parse(stored);
  if (next === undefined) return { skip: "the run's auth.json does not parse" };
  if (prior === undefined) return { skip: 'the stored credential does not parse' };
  if (next.auth_mode !== 'chatgpt') return { skip: "the run's auth.json is not auth_mode chatgpt" };
  const id = typeof prior.tokens === 'object' && prior.tokens !== null ? prior.tokens.account_id : undefined;
  if (typeof id !== 'string' || id === '' || verifiedAccountId !== id) return { skip: "the run's auth.json is for another account" };
  const { id_token: idToken, access_token: access, refresh_token: refresh } = next.tokens ?? {};
  if (!clean(idToken) || !clean(access) || !clean(refresh)) return { skip: "the run's auth.json has no usable tokens" };
  const nextIat = tokenIat(access);
  if (nextIat === undefined) return { skip: "the run's access token has no iat" };
  const nextAt = refreshStamp(next.last_refresh);
  // Never stored: Codex reads it to time its next refresh, and a legacy comparison would let it outrank later ones.
  if (nextAt !== undefined && nextAt[0] > now + MAX_CLOCK_SKEW_MS) return { skip: "the run's auth.json has a last_refresh in the future" };
  const merged: AuthJson = { ...prior, tokens: { ...prior.tokens, id_token: idToken, access_token: access, refresh_token: refresh } };
  if (nextAt !== undefined) merged.last_refresh = next.last_refresh;
  if (JSON.stringify(merged) === JSON.stringify(prior)) return { skip: "the run's auth.json is unchanged" };
  const priorIat = tokenIat(prior.tokens?.access_token);
  if (priorIat !== undefined) {
    return nextIat > priorIat ? { write: JSON.stringify(merged) } : { skip: "the run's access token was not issued after the stored one" };
  }
  // Legacy stored credential without an iat: order by last_refresh; one without a valid timestamp is never taken.
  if (nextAt === undefined) return { skip: "the run's auth.json has no valid last_refresh" };
  const priorAt = refreshStamp(prior.last_refresh);
  const order = priorAt === undefined ? 1 : compareStamps(nextAt, priorAt);
  if (order < 0) return { skip: "the stored credential was refreshed more recently than the run's auth.json" };
  // Same timestamp: not a newer refresh (or two that cannot be ordered) — keep the stored one rather than let write
  // order decide, so an older refresh never replaces a newer one.
  if (order === 0) return { skip: "the run's auth.json was not refreshed after the stored credential" };
  return { write: JSON.stringify(merged) };
}
