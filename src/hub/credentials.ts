// Provider credentials (server mode): ONE encrypted file store (AES-256-GCM, `credentials.enc.json` in the hub
// config dir; its key is `TASKCELL_HUB_SECRET` when set, else `credentials.key` beside it) holding named provider
// env credentials per scope — the `instance` scope or one `user:<hub (Better Auth) user id>` — and the switch that
// decides which scope a run draws on. Values are write-only: nothing here, and no RPC built on it, ever returns one
// except to the run that uses it (`RunCredential.env`, never persisted). The retired `credentials.enc` (key from
// `TASKCELL_HUB_SECRET`) is migrated into the `instance` scope on start.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BadRequestError } from '../sidecar/sidecar.js';
import { accountWriteErrors, CODEX_SUBSCRIPTION_TERMS_WARNING, SUBSCRIPTION_TERMS_WARNING } from '../wire.js';
import type { AccountType, CredentialAccountView, CredentialRotation, RunCredential } from '../wire.js';
import type { CustomProviderEntry } from '../agents/custom.js';
import { parseChatgptAuth } from '../agents/registry.js';
import { chainEntryFundable, isLoneEntryRefused, namesOf as chainKeyNames } from './run-funding.js';
import { accountPool, type AccountLeases, type AccountPool } from './account-pool.js';
import { parseSignupAllowlist, type HubUser } from './auth.js';

const LEGACY_MAGIC = 'VHC1';
const SECRET_FORMAT = 'TASKCELL_HUB_SECRET must be 32 bytes, base64-encoded (e.g. `openssl rand -base64 32`)';
const present = (path: string): Promise<boolean> => access(path).then(() => true, () => false);
const legacyPath = (configDir: string): string => join(configDir, '.vanguard-hub', 'credentials.enc');

/** A store or migration failure whose message is fixed and value-free (no path, no credential), so it can be shown
 * to a user as is; a bad request, so the RPC is refused with the reason rather than failing. */
export class CredentialStoreError extends BadRequestError {}

/** The reason to show for a store failure: our own fixed message, never raw error text (file-system errors carry paths). */
const shownReason = (error: unknown, fallback: string): string => (error instanceof CredentialStoreError ? error.message : fallback);
const STORE_UNREADABLE = 'credential store cannot be read: a file in the hub config directory is unreadable (see the hub log)';
const MIGRATION_FAILED = 'credentials.enc could not be migrated: a file in the hub config directory is unreadable (see the hub log)';

/** The env var each legacy `credentials.enc` provider slot held. */
const LEGACY_ENV: Record<string, string> = {
  claude: 'CLAUDE_CODE_OAUTH_TOKEN',
  codex: 'OPENAI_API_KEY',
  zai: 'ZAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};

function decryptLegacy(secret: string, blob: Buffer): Record<string, unknown> {
  const key = Buffer.from(secret.trim(), 'base64');
  if (key.length !== 32) throw new CredentialStoreError(SECRET_FORMAT);
  try {
    if (blob.length < 4 + 12 + 16 || blob.subarray(0, 4).toString() !== LEGACY_MAGIC) throw new Error('bad magic');
    const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(4, 16));
    decipher.setAuthTag(blob.subarray(16, 32));
    return JSON.parse(Buffer.concat([decipher.update(blob.subarray(32)), decipher.final()]).toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new CredentialStoreError('credentials.enc cannot be decrypted: TASKCELL_HUB_SECRET is wrong or the file is corrupt');
  }
}

export interface CredentialMigrationResult {
  moved: string[];
  skipped: string[];
}

/** One-time migration of the retired `.vanguard-hub/credentials.enc` (keyed by `TASKCELL_HUB_SECRET`) into the
 * `instance` scope of the scoped store. A name already saved in the scoped store wins. The legacy file is deleted
 * only after every write was read back; partial work is safe to resume. Throws (file kept) on any failure. */
export async function migrateLegacyCredentials(configDir: string, store: ScopedCredentialStore, secret: string | undefined): Promise<CredentialMigrationResult> {
  const file = legacyPath(configDir);
  let blob: Buffer;
  try {
    blob = await readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { moved: [], skipped: [] };
    throw e;
  }
  if (secret === undefined || secret.trim() === '') {
    throw new CredentialStoreError('credentials.enc is no longer read: set TASKCELL_HUB_SECRET once so it can be migrated into the credential store');
  }
  const legacy = decryptLegacy(secret, blob);
  const existing = await store.values('instance');
  const moved: string[] = [];
  const skipped: string[] = [];
  for (const [provider, value] of Object.entries(legacy)) {
    if (!Object.hasOwn(LEGACY_ENV, provider)) continue;
    const name = LEGACY_ENV[provider]!;
    if (typeof value !== 'string') throw new CredentialStoreError(`credentials.enc contains a non-string value for ${name}`);
    if (value === '') continue;
    if (existing[name] !== undefined) {
      skipped.push(name);
      continue;
    }
    await store.put('instance', name, value);
    moved.push(name);
  }
  const verified = await store.values('instance');
  for (const name of moved) {
    const provider = Object.keys(LEGACY_ENV).find((key) => LEGACY_ENV[key] === name)!;
    if (verified[name] !== legacy[provider]) {
      throw new CredentialStoreError(`credentials.enc migration could not verify ${name}`);
    }
  }
  await rm(file, { force: true });
  return { moved: moved.sort(), skipped: skipped.sort() };
}

export type { HubUser, AccountType, CredentialAccountView };

export const CREDENTIAL_POLICIES = ['off', 'user-first', 'user-only'] as const;
export type CredentialPolicy = (typeof CREDENTIAL_POLICIES)[number];

/** Only provider credential variables are storable: an arbitrary name could overlay PATH or a
 * GitHub token in a run's environment. */
export const CREDENTIAL_NAMES = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CODEX_AUTH_JSON',
  'CODEX_API_KEY',
  'OPENAI_API_KEY',
  'ZAI_API_KEY',
  'OPENROUTER_API_KEY',
  'CURSOR_API_KEY',
  'MERIDIAN_API_KEY',
] as const;

/** The storable variables each built-in provider reads; meridian and repo customs are not listed. */
export const PROVIDER_NAMES: Record<string, readonly string[]> = {
  claude: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  codex: ['CODEX_AUTH_JSON', 'CODEX_API_KEY', 'OPENAI_API_KEY'],
  cursor: ['CURSOR_API_KEY'],
  zai: ['ZAI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
};

const pick = (env: Record<string, string>, names: readonly string[]): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([k]) => names.includes(k)));

/** The caller is known but not allowed (non-admin) — maps to HTTP 403 (src/hub/server.ts). */
export class ForbiddenError extends BadRequestError {}

export type Scope = 'instance' | `user:${string}`;

/** Stored accounts: several credentials per provider, each named and switchable. `claude` and `codex` (ChatGPT plans only); other providers keep one value per variable. */
export const ACCOUNT_TYPES = ['subscription', 'api-key', 'auth-token'] as const satisfies readonly AccountType[];
export const ACCOUNT_PROVIDERS = ['claude', 'codex'] as const;
export type AccountProvider = (typeof ACCOUNT_PROVIDERS)[number];
export const isAccountProvider = (provider: string): provider is AccountProvider => (ACCOUNT_PROVIDERS as readonly string[]).includes(provider);
/** The env variable each provider's account type is stored as. */
export const ACCOUNT_ENVS: Record<AccountProvider, Partial<Record<AccountType, string>>> = {
  claude: { subscription: 'CLAUDE_CODE_OAUTH_TOKEN', 'api-key': 'ANTHROPIC_API_KEY', 'auth-token': 'ANTHROPIC_AUTH_TOKEN' },
  codex: { subscription: 'CODEX_AUTH_JSON' },
};
/** The Claude variables (kept for the Anthropic-only callers). */
export const ACCOUNT_ENV = ACCOUNT_ENVS.claude as Record<AccountType, string>;
export const accountEnvName = (a: { provider: AccountProvider; type: AccountType }): string => ACCOUNT_ENVS[a.provider][a.type]!;
const ACCOUNT_OF_ENV: Record<string, { provider: AccountProvider; type: AccountType }> = Object.fromEntries(
  ACCOUNT_PROVIDERS.flatMap((provider) => Object.entries(ACCOUNT_ENVS[provider]).map(([type, env]) => [env, { provider, type: type as AccountType }])),
);

/** An account as stored (encrypted). `value` never leaves the store except into a run's env. Array order is pick order. */
export interface StoredAccount {
  id: string;
  provider: AccountProvider;
  name: string;
  type: AccountType;
  enabled: boolean;
  value: string;
}

/** Built by an explicit field allow-list, never by spreading a stored account. */
export const toView = (a: StoredAccount, coolingUntil?: Date): CredentialAccountView => ({
  id: a.id,
  provider: a.provider,
  name: a.name,
  type: a.type,
  enabled: a.enabled,
  ...(coolingUntil !== undefined ? { coolingUntil: coolingUntil.toISOString() } : {}),
});

/** The encrypted payload (v2). v1 was a bare `Record<Scope, Record<env, value>>` and is upgraded in memory on load. */
interface Secrets {
  v: 2;
  env: Record<string, Record<string, string>>;
  accounts: Record<string, StoredAccount[]>;
}

/** A single-slot `CODEX_AUTH_JSON` becomes the Codex account named after it (an account of that name already stored wins). */
function liftCodex(all: Secrets): Secrets {
  for (const [scope, env] of Object.entries(all.env)) {
    const value = env.CODEX_AUTH_JSON;
    if (typeof value !== 'string') continue;
    const { CODEX_AUTH_JSON: _lifted, ...rest } = env;
    all.env[scope] = rest;
    const list = all.accounts[scope] ?? [];
    if (!list.some((a) => a.provider === 'codex' && a.name.toLowerCase() === 'codex_auth_json')) {
      all.accounts[scope] = [...list, { id: 'env-codex-subscription', provider: 'codex', name: 'CODEX_AUTH_JSON', type: 'subscription', enabled: true, value }];
    }
  }
  return all;
}

function normalise(raw: unknown): Secrets {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.v === 2 && typeof r.env === 'object' && r.env !== null && typeof r.accounts === 'object' && r.accounts !== null) return liftCodex(r as unknown as Secrets);
  const out: Secrets = { v: 2, env: {}, accounts: {} };
  for (const [scope, vars] of Object.entries(r as Record<string, Record<string, string>>)) {
    const env: Record<string, string> = {};
    const accounts: StoredAccount[] = [];
    for (const type of ACCOUNT_TYPES) {
      const name = ACCOUNT_ENV[type];
      if (typeof vars[name] === 'string') accounts.push({ id: `v1-${type}`, provider: 'claude', name, type, enabled: true, value: vars[name] });
    }
    for (const [k, v] of Object.entries(vars)) if (!Object.hasOwn(ACCOUNT_OF_ENV, k) || k === 'CODEX_AUTH_JSON') env[k] = v;
    out.env[scope] = env;
    if (accounts.length > 0) out.accounts[scope] = accounts;
  }
  return liftCodex(out);
}

const emptySecrets = (): Secrets => ({ v: 2, env: {}, accounts: {} });

const TERMS_ACK_REQUIRED: Record<AccountProvider, string> = {
  claude: "enabling a second subscription token needs acknowledgeTerms: Anthropic's Claude Code terms say plan limits \"assume ordinary, individual usage\", so rotating several subscription accounts may breach them (API keys are fine)",
  codex: "enabling a second ChatGPT-plan credential needs acknowledgeTerms: OpenAI's terms cover ChatGPT plans for personal use, so rotating several plans may breach them",
};

export interface AccountInput {
  id?: string;
  provider?: string;
  name?: string;
  type?: AccountType;
  value?: string;
  enabled?: boolean;
  acknowledgeTerms?: boolean;
}

const upsert = (list: readonly StoredAccount[], next: StoredAccount, exists: boolean): StoredAccount[] =>
  exists ? list.map((a) => (a.id === next.id ? next : a)) : [...list, next];

const isEnabledSubscription = (a: StoredAccount | undefined): boolean => a !== undefined && a.enabled && a.type === 'subscription';

/** The value-free status warning for a scope (instance or user) while more than one subscription token of a provider is enabled in it. */
export const termsWarningFor = (accounts: readonly StoredAccount[]): string | undefined => {
  const several = (provider: AccountProvider): boolean => accounts.filter((a) => a.provider === provider && isEnabledSubscription(a)).length > 1;
  const warnings = [several('claude') ? SUBSCRIPTION_TERMS_WARNING : undefined, several('codex') ? CODEX_SUBSCRIPTION_TERMS_WARNING : undefined].filter((w) => w !== undefined);
  return warnings.length > 0 ? warnings.join(' ') : undefined;
};

/** One validation for every account write: cap, unique name, and the subscription-token terms rule (the same in every scope). `next` is the account as it will be stored. */
function assertAccountAllowed(list: readonly StoredAccount[], prior: StoredAccount | undefined, next: StoredAccount, acknowledgeTerms: boolean): void {
  const errors = accountWriteErrors(list, prior, next);
  const message = errors.name ?? errors.cap ?? (errors.needsTermsAck && !acknowledgeTerms ? TERMS_ACK_REQUIRED[next.provider] : undefined);
  if (message !== undefined) throw new CredentialStoreError(message);
}

/** No usable `TASKCELL_HUB_SECRET` but `credentials.keyed` is present: `credentials.key` is neither read nor written. */
function markerWithoutSecret(): CredentialStoreError {
  return new CredentialStoreError('credential store cannot be decrypted: credentials.keyed records that the store was saved under a TASKCELL_HUB_SECRET value that is no longer set (or is not usable), so credentials.key is neither read nor written. Restore that secret to recover it, or, if the store is meant to be on credentials.key, remove credentials.keyed (in the hub config directory); the store and the marker are left untouched');
}

/** No usable secret, `credentials.keyed` present and no store file: nothing to decrypt, but a save would start a store on `credentials.key`. */
function markerWithoutStore(): CredentialStoreError {
  return new CredentialStoreError('credential store save refused: credentials.keyed records that the store was saved under TASKCELL_HUB_SECRET, but this start has no usable secret and no store file, so a new store is not started on credentials.key. Set the secret again, or, if the store is meant to be on credentials.key, remove credentials.keyed (in the hub config directory); the marker is left untouched');
}

const parseJson = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};
const refreshTokenOf = (authJson: string): string | undefined => {
  const tokens = (parseJson(authJson) as { tokens?: { refresh_token?: unknown } } | undefined)?.tokens;
  return typeof tokens?.refresh_token === 'string' ? tokens.refresh_token : undefined;
};
/** Leases and write-back key on the refresh token, so a Codex account must hold a ChatGPT-plan auth.json. */
function assertChatgptAuth(value: string): void {
  if (parseChatgptAuth(parseJson(value)) === undefined) throw new CredentialStoreError('value must be a ChatGPT-plan auth.json (codex login)');
}

export class ScopedCredentialStore {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private readonly dir: string, private readonly secret?: string) {}

  private get file(): string {
    return join(this.dir, 'credentials.enc.json');
  }

  /** Set once this store has read or written under the operator's secret: from then on `credentials.key` is never
   * tried again, so a planted key file plus store cannot replace the saved credentials.
   * Also persisted as `credentials.keyed` beside the store so it holds across restarts; that file lives in the config
   * directory, so it stops a planted key file only against someone who cannot also delete it. */
  private operatorKeyed = false;
  /** The last load read a disk-key store whose re-key is put off (a legacy file is still unmigrated): saves stay under `credentials.key`. */
  private rekeyDeferred = false;

  /** Why a set `TASKCELL_HUB_SECRET` is not used (the store then stays on `credentials.key`, as before the secret keyed it). */
  get secretIssue(): string | undefined {
    const secret = this.secret?.trim() ?? '';
    return secret !== '' && Buffer.from(secret, 'base64').length !== 32 ? `${SECRET_FORMAT}; until it is, the credential store uses credentials.key` : undefined;
  }

  private operatorKey(): Buffer | undefined {
    if (this.secret === undefined || this.secret.trim() === '') return undefined;
    const key = Buffer.from(this.secret.trim(), 'base64');
    return key.length === 32 ? key : undefined;
  }

  private async diskKey(create: boolean): Promise<Buffer> {
    const path = join(this.dir, 'credentials.key');
    try {
      const key = Buffer.from((await readFile(path, 'utf8')).trim(), 'hex');
      if (key.length !== 32) throw new CredentialStoreError('credentials.key must contain a 32-byte hex key');
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) throw error;
    }
    await mkdir(this.dir, { recursive: true });
    const fresh = randomBytes(32);
    try {
      await writeFile(path, `${fresh.toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
      return fresh;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const key = Buffer.from((await readFile(path, 'utf8')).trim(), 'hex');
      if (key.length !== 32) throw new CredentialStoreError('credentials.key must contain a 32-byte hex key');
      return key;
    }
  }

  private decrypt(raw: string, key: Buffer): Secrets {
    const { iv, tag, data } = JSON.parse(raw) as { iv: string; tag: string; data: string };
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]);
    return normalise(JSON.parse(plain.toString('utf8')));
  }

  private keyedPath(): string {
    return join(this.dir, 'credentials.keyed');
  }

  /** Remember (in memory, and in a marker file once, best effort: a read-only config dir must not make a readable store fail) that the store is keyed under the secret. */
  private async markKeyed(): Promise<void> {
    this.operatorKeyed = true;
    if (await present(this.keyedPath())) return;
    await writeFile(this.keyedPath(), 'keyed under TASKCELL_HUB_SECRET\n', { mode: 0o600 }).catch(() => undefined);
  }

  /** The store is (re)written under `credentials.key`: a marker from an earlier secret no longer describes it. */
  private async unmarkKeyed(): Promise<void> {
    this.operatorKeyed = false;
    try {
      await rm(this.keyedPath(), { force: true });
    } catch {
      throw new CredentialStoreError('credential store save refused: credentials.keyed could not be removed; remove it by hand (in the hub config directory); the store is left untouched');
    }
  }

  private async load(): Promise<Secrets> {
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptySecrets();
      throw error;
    }
    this.rekeyDeferred = false;
    const operatorKey = this.operatorKey();
    if (operatorKey !== undefined) {
      let opened: Secrets | undefined;
      try {
        opened = this.decrypt(raw, operatorKey);
      } catch {
        opened = undefined;
      }
      if (opened !== undefined) {
        await this.markKeyed();
        return opened;
      }
      const undecryptable = new CredentialStoreError('credential store cannot be decrypted: it was saved under a different TASKCELL_HUB_SECRET value (or under the on-disk credentials.key, now absent), or the file is corrupt. Restore that value to recover it; the store is left untouched');
      // The store is left as it is: nothing here overwrites or deletes what cannot be read.
      const keyed = this.operatorKeyed || await present(this.keyedPath());
      let legacy: Secrets;
      try {
        legacy = this.decrypt(raw, await this.diskKey(false));
      } catch {
        throw undecryptable;
      }
      if (keyed) {
        throw new CredentialStoreError('credential store is under credentials.key, but credentials.keyed records that it was keyed under TASKCELL_HUB_SECRET, so credentials.key is not trusted. If you restored this store yourself, remove credentials.keyed (in the hub config directory) to re-key it; the store is left untouched');
      }
      // While credentials.enc is unmigrated the secret may not be the one that opens it: re-keying now could leave
      // two files that no single secret reads, so the store stays under credentials.key until the migration is done.
      if (await present(legacyPath(this.dir))) {
        this.rekeyDeferred = true;
        return legacy;
      }
      // Re-key under the operator's secret; credentials.key goes only once the new file reads back.
      await this.saveWithKey(legacy, operatorKey);
      if (JSON.stringify(this.decrypt(await readFile(this.file, 'utf8'), operatorKey)) !== JSON.stringify(legacy)) {
        throw new CredentialStoreError('credential store could not be verified after re-keying under TASKCELL_HUB_SECRET');
      }
      await rm(join(this.dir, 'credentials.key'), { force: true });
      await this.markKeyed();
      return legacy;
    }
    // A marker means the store was keyed under a secret this start cannot use: credentials.key is not read.
    if (await present(this.keyedPath())) throw markerWithoutSecret();
    try {
      return this.decrypt(raw, await this.diskKey(false));
    } catch {
      throw new CredentialStoreError('credential store cannot be decrypted: it was saved under a TASKCELL_HUB_SECRET value that is no longer set, or credentials.key is missing or wrong, or the file is corrupt. Restore that secret or key to recover it; the store is left untouched');
    }
  }

  private async saveWithKey(all: Secrets, key: Buffer): Promise<void> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(all), 'utf8'), cipher.final()]);
    const body = JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await mkdir(this.dir, { recursive: true });
    await writeFile(tmp, body, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.file);
  }

  private async save(all: Secrets): Promise<void> {
    const usable = this.operatorKey();
    // With no usable secret a marker is never removed, also when the store file is absent: the save is refused instead,
    // so deleting the store cannot turn a marker into a fresh credentials.key store.
    if (usable === undefined && await present(this.keyedPath())) throw await present(this.file) ? markerWithoutSecret() : markerWithoutStore();
    // While credentials.enc is unmigrated and the store is not yet under the secret, stay on credentials.key so no
    // second secret comes into play (the secret may not be the one that opens the legacy file).
    const deferred = this.rekeyDeferred || (!this.operatorKeyed && await present(legacyPath(this.dir)));
    const operatorKey = deferred ? undefined : usable;
    // Drop a stale marker BEFORE the disk-key write, so a crash between the two cannot leave a readable store locked out.
    // Only reached with a usable secret whose re-key is deferred (credentials.enc is unmigrated).
    if (operatorKey === undefined) {
      await this.unmarkKeyed();
      // With a usable secret and no store file, a credentials.key already on disk was not written by this hub for any store: never adopt it.
      if (usable !== undefined && !await present(this.file)) await rm(join(this.dir, 'credentials.key'), { force: true });
    }
    await this.saveWithKey(all, operatorKey ?? await this.diskKey(true));
    if (operatorKey !== undefined) await this.markKeyed();
  }

  /** Why a save would be refused with no store file: a marker without a usable secret. Settings shows it before the first save fails. */
  async markerIssue(): Promise<string | undefined> {
    if (this.operatorKey() !== undefined || !await present(this.keyedPath()) || await present(this.file)) return undefined;
    return markerWithoutStore().message;
  }

  /** Why a valid secret is not keying the store: an unmigrated `credentials.enc` keeps new saves on `credentials.key`. */
  async legacyIssue(): Promise<string | undefined> {
    if (this.operatorKey() === undefined || this.operatorKeyed || !await present(legacyPath(this.dir))) return undefined;
    return 'credentials.enc is unmigrated, so the credential store stays on credentials.key until it is migrated or removed';
  }

  /** Serialize read-modify-write cycles so two saves never lose each other's update. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Credential values for a scope (server-internal: only run resolution reads these): the plain variables plus the
   * first enabled account per Claude variable. */
  values(scope: Scope): Promise<Record<string, string>> {
    return this.serial(async () => {
      const all = await this.load();
      const env = { ...(all.env[scope] ?? {}) };
      for (const a of all.accounts[scope] ?? []) {
        const name = accountEnvName(a);
        if (a.enabled && env[name] === undefined) env[name] = a.value;
      }
      return env;
    });
  }

  async names(scope: Scope): Promise<string[]> {
    return Object.keys(await this.values(scope)).sort();
  }

  /** The scope's stored accounts, in pick order, WITH values (server-internal). */
  accounts(scope: Scope): Promise<StoredAccount[]> {
    return this.serial(async () => ((await this.load()).accounts[scope] ?? []).map((a) => ({ ...a })));
  }

  /** Create (`value` required) or update (`value` optional: rename or toggle without re-entering the secret) an account; returns its id. */
  putAccount(scope: Scope, input: AccountInput): Promise<string> {
    return this.serial(async () => {
      const all = await this.load();
      const list = all.accounts[scope] ?? [];
      const prior = input.id !== undefined ? list.find((a) => a.id === input.id) : undefined;
      if (input.id !== undefined && prior === undefined) throw new CredentialStoreError('unknown credential');
      if (prior === undefined && (input.value === undefined || input.value === '')) throw new CredentialStoreError('value is required for a new credential');
      const provider = input.provider ?? prior?.provider ?? 'claude';
      if (!isAccountProvider(provider)) throw new CredentialStoreError(`provider must be one of: ${ACCOUNT_PROVIDERS.join(', ')}`);
      if (prior !== undefined && provider !== prior.provider) throw new CredentialStoreError('a credential\'s provider cannot be changed');
      const next: StoredAccount = {
        id: prior?.id ?? randomUUID(),
        provider,
        name: (input.name ?? prior?.name ?? '').trim(),
        type: input.type ?? prior?.type ?? (provider === 'codex' ? 'subscription' : 'api-key'),
        enabled: input.enabled ?? prior?.enabled ?? true,
        value: input.value ?? prior?.value ?? '',
      };
      if (ACCOUNT_ENVS[provider][next.type] === undefined) throw new CredentialStoreError(provider === 'codex' ? 'codex credentials must be of type subscription (a ChatGPT-plan auth.json)' : `unsupported credential type for ${provider}`);
      if (provider === 'codex' && input.value !== undefined) assertChatgptAuth(input.value);
      assertAccountAllowed(list, prior, next, input.acknowledgeTerms === true);
      all.accounts[scope] = upsert(list, next, prior !== undefined);
      await this.save(all);
      return next.id;
    });
  }

  removeAccount(scope: Scope, id: string): Promise<void> {
    return this.serial(async () => {
      const all = await this.load();
      const list = all.accounts[scope] ?? [];
      if (!list.some((a) => a.id === id)) throw new CredentialStoreError('unknown credential');
      all.accounts[scope] = list.filter((a) => a.id !== id);
      await this.save(all);
    });
  }

  /** `ids` must be a permutation of the scope's account ids (of one provider's accounts when `provider` is given,
   * which then swap within the slots they held: other providers keep their positions): the new pick order. */
  reorderAccounts(scope: Scope, ids: readonly string[], provider?: AccountProvider): Promise<void> {
    return this.serial(async () => {
      const all = await this.load();
      const list = all.accounts[scope] ?? [];
      const subset = provider === undefined ? list : list.filter((a) => a.provider === provider);
      if (ids.length !== subset.length || new Set(ids).size !== ids.length || !subset.every((a) => ids.includes(a.id))) {
        throw new CredentialStoreError(provider === undefined ? 'ids must list every stored credential exactly once' : `ids must list every stored ${provider} credential exactly once`);
      }
      const reordered = ids.map((id) => subset.find((a) => a.id === id)!);
      let n = 0;
      all.accounts[scope] = provider === undefined ? reordered : list.map((a) => (a.provider === provider ? reordered[n++]! : a));
      await this.save(all);
    });
  }

  /** Write a refreshed `CODEX_AUTH_JSON` to exactly one account: only if it still exists, is a Codex subscription and still
   * holds `expectRefreshToken` (a newer save is never overwritten). Name, switch and position are kept. */
  replaceAccountValue(scope: Scope, id: string, expectRefreshToken: string, value: string): Promise<boolean> {
    return this.serial(async () => {
      const all = await this.load();
      const list = all.accounts[scope] ?? [];
      const prior = list.find((a) => a.id === id);
      if (prior === undefined || prior.provider !== 'codex' || prior.type !== 'subscription') return false;
      if (refreshTokenOf(prior.value) !== expectRefreshToken) return false;
      all.accounts[scope] = upsert(list, { ...prior, value }, true);
      await this.save(all);
      return true;
    });
  }

  put(scope: Scope, name: string, value: string): Promise<void> {
    const kind = ACCOUNT_OF_ENV[name];
    // A Claude or Codex plan variable is the account named after it (created if none); the single-slot RPCs stay a subset of the account model.
    if (kind !== undefined) {
      return this.serial(async () => {
        const all = await this.load();
        const list = all.accounts[scope] ?? [];
        const prior = list.find((a) => a.provider === kind.provider && a.type === kind.type && a.name === name);
        if (kind.provider === 'codex') assertChatgptAuth(value);
        const next: StoredAccount = { id: prior?.id ?? randomUUID(), provider: kind.provider, name, type: kind.type, enabled: prior?.enabled ?? true, value };
        assertAccountAllowed(list, prior, next, false);
        all.accounts[scope] = upsert(list, next, prior !== undefined);
        await this.save(all);
      });
    }
    return this.serial(async () => {
      const all = await this.load();
      all.env[scope] = { ...(all.env[scope] ?? {}), [name]: value };
      await this.save(all);
    });
  }

  remove(scope: Scope, name: string): Promise<void> {
    const kind = ACCOUNT_OF_ENV[name];
    return this.serial(async () => {
      const all = await this.load();
      if (kind !== undefined) {
        all.accounts[scope] = (all.accounts[scope] ?? []).filter((a) => !(a.provider === kind.provider && a.type === kind.type && a.name === name));
      } else {
        const { [name]: _gone, ...rest } = all.env[scope] ?? {};
        all.env[scope] = rest;
      }
      await this.save(all);
    });
  }
}

export const USER_SCOPE = (user: HubUser): Scope => `user:${user.id}`;

export const USER_CREDENTIAL_REQUIRED =
  'This hub only runs on your own provider credentials — add one in Settings → Credentials, then start the run again.';
const userCredentialRequiredFor = (provider: string, names: readonly string[]): string =>
  `This hub only runs on your own provider credentials — you have none for ${provider}; add one in Settings → Credentials (${names.join(' or ')}), then start the run again.`;
const SIGN_IN_REQUIRED = 'Sign in to the hub first — per-user credentials need to know who you are.';

export interface CredentialService {
  isAdmin(user: HubUser | undefined): boolean;
  /** The one gate for every instance-credential RPC and the switch: the hub owner (token holder) or an admin. */
  assertManager(user: HubUser | undefined, owner: boolean): void;
  policy(): Promise<CredentialPolicy>;
  setPolicy(policy: CredentialPolicy): Promise<void>;
  store: ScopedCredentialStore;
  /** Instance credential names and any safe, value-free reason the store or legacy migration needs attention. */
  instanceStatus(): Promise<{ names: string[]; reason?: string; accounts: CredentialAccountView[]; termsWarning?: string }>;
  /** A scope's stored accounts as RPC-safe views (never a value), with the time a limited one cools until. */
  accountViews(scope: Scope): Promise<CredentialAccountView[]>;
  /** Rotation for one run: same scope, same provider, list order. Undefined unless the provider has stored accounts (claude, codex) and `first` is one. */
  rotationFor(user: HubUser | undefined, provider: string | undefined, first: RunCredential): CredentialRotation | undefined;
  /** The hub's own environment, injected at construction: the instance-scope funding source next to the store. */
  readonly hostEnv: NodeJS.ProcessEnv;
  /** Move the retired `credentials.enc` into the store (names logged, never values). A failure is kept as the
   * status reason and retried on later status reads, so it clears without a restart once it succeeds. */
  migrateLegacy(): Promise<void>;
  putInstance(name: string, value: string): Promise<void>;
  removeInstance(name: string): Promise<void>;
  /** Environment for a hub child that consumes instance credentials: one provider's names (doc chat), or every
   * storable name when the child's provider is not known (Fleet). Never mutates `process.env`. */
  childEnv(provider?: string): NodeJS.ProcessEnv;
  /** The credential a run started by `user` uses, per the admin switch. Throws a bad-request —
   * BEFORE the run claims the slot — when `user only` is on and the user has none for `provider`
   * (default claude). Resolved per provider: only that provider's variables are returned. */
  resolveForRun(user: HubUser | undefined, provider?: string, extra?: readonly string[], customs?: CustomProviderEntry[]): Promise<RunCredential>;
}

export function createCredentialService(configDir: string, adminLogins: readonly string[] = [], secret?: string, hubAdmins: readonly string[] = [], hostEnv: NodeJS.ProcessEnv = process.env): CredentialService {
  // `hostEnv` defaults for tests that stub the env; the hub (server.ts) passes its environment explicitly.
  const store = new ScopedCredentialStore(configDir, secret);
  // `--admin-github-login` values are bare GitHub logins; `TASKCELL_HUB_ADMINS` entries use the sign-up allowlist syntax.
  const admins = parseSignupAllowlist([...adminLogins.filter((l) => l.trim() !== '').map((l) => `github:${l.trim()}`), ...hubAdmins]);
  const policyFile = join(configDir, 'credential-policy.json');
  let migrationIssue: string | undefined;
  let migrating: Promise<void> | undefined;
  let instanceValues: Record<string, string> = {};
  // Credential cool-downs are hub-level (a credential serves every project): same file format as the model pool's.
  const cooldownFile = join(configDir, 'credential-cooldowns.json');
  // Codex accounts in use by a running run (process-local: a restart kills its runs).
  const leases: AccountLeases = new Map();
  const poolFor = (scope: Scope, source: 'instance' | 'user', provider: AccountProvider = 'claude'): AccountPool => accountPool(store, scope, source, cooldownFile, provider, leases);
  const allCooling = (enabled: number, resets: Date | undefined, provider: AccountProvider): BadRequestError =>
    new BadRequestError(`all ${enabled} ${provider === 'codex' ? 'Codex' : 'Claude'} credentials are cooling down after a provider limit${resets !== undefined ? `; the first resets at ${resets.toISOString()}` : ''}`);
  const service: CredentialService = {
    store,
    hostEnv,
    // A GitHub or GitLab sign-in carries `login: '<provider>:<login>'`; an e-mail or domain entry needs a verified address.
    // The token owner (unverified `owner@hub.invalid`, no login) never matches.
    isAdmin: (user) => {
      if (user === undefined) return false;
      const base = { email: user.email, emailVerified: user.emailVerified === true };
      return [undefined, ...(user.logins ?? (user.login !== undefined ? [user.login] : []))].some((login) => admins({ ...base, login }));
    },
    assertManager(user, owner) {
      if (!owner && !service.isAdmin(user)) throw new ForbiddenError('only the hub owner or a hub admin (TASKCELL_HUB_ADMINS, --admin-github-login) can do this');
    },
    async policy() {
      try {
        const parsed = JSON.parse(await readFile(policyFile, 'utf8')) as { policy?: unknown };
        return (CREDENTIAL_POLICIES as readonly unknown[]).includes(parsed.policy) ? (parsed.policy as CredentialPolicy) : 'off';
      } catch {
        return 'off';
      }
    },
    async setPolicy(policy) {
      await mkdir(configDir, { recursive: true });
      await writeFile(policyFile, JSON.stringify({ policy }), 'utf8');
    },
    async instanceStatus() {
      if (migrationIssue !== undefined) await service.migrateLegacy();
      try {
        instanceValues = await store.values('instance');
        const reason = [migrationIssue ?? store.secretIssue, await store.legacyIssue(), await store.markerIssue()].filter((r) => r !== undefined).join('; ') || undefined;
        const accounts = await service.accountViews('instance');
        const termsWarning = termsWarningFor(await store.accounts('instance'));
        return {
          names: Object.keys(instanceValues).sort(),
          ...(reason !== undefined ? { reason } : {}),
          accounts,
          ...(termsWarning !== undefined ? { termsWarning } : {}),
        };
      } catch (error) {
        // `instanceValues` keeps the last good read, so doc chat and Fleet do not silently drop to the start-up environment.
        if (!(error instanceof CredentialStoreError)) console.error(`vanguard-hub: ${(error as Error).message}`);
        return { names: [], reason: shownReason(error, STORE_UNREADABLE), accounts: [] };
      }
    },
    async accountViews(scope) {
      return poolFor(scope, scope === 'instance' ? 'instance' : 'user').views(); // views span every provider
    },
    rotationFor(user, provider, first) {
      const p = provider ?? 'claude';
      if (!isAccountProvider(p) || first.accountId === undefined || (first.accountProvider ?? 'claude') !== p) return undefined;
      const scope: Scope = first.source === 'user' && user !== undefined ? USER_SCOPE(user) : 'instance';
      // The fallback chain's keys ride along on every account the run moves to; only the provider's own variable changes.
      const own = new Set(Object.values(ACCOUNT_ENVS[p]));
      const chainEnv = Object.fromEntries(Object.entries(first.env).filter(([name]) => !own.has(name)));
      return poolFor(scope, first.source, p).rotation(first, chainEnv);
    },
    migrateLegacy() {
      // Single-flight: two status reads retrying at once share one migration.
      migrating ??= (async (): Promise<void> => {
        try {
          const { moved, skipped } = await migrateLegacyCredentials(configDir, store, secret);
          if (moved.length > 0) console.error(`vanguard-hub: migrated credentials from credentials.enc: ${moved.join(', ')}`);
          if (skipped.length > 0) console.error(`vanguard-hub: kept existing credentials while migrating credentials.enc: ${skipped.join(', ')}`);
          migrationIssue = undefined;
        } catch (error) {
          const reason = shownReason(error, MIGRATION_FAILED);
          if (reason !== migrationIssue) console.error(`vanguard-hub: ${error instanceof Error ? error.message : reason}`);
          migrationIssue = reason;
        }
      })().finally(() => {
        migrating = undefined;
      });
      return migrating;
    },
    async putInstance(name, value) {
      await store.put('instance', name, value);
      instanceValues = { ...instanceValues, [name]: value };
    },
    async removeInstance(name) {
      await store.remove('instance', name);
      const { [name]: _removed, ...rest } = instanceValues;
      instanceValues = rest;
    },
    childEnv(provider) {
      const names = provider === undefined ? CREDENTIAL_NAMES : PROVIDER_NAMES[provider] ?? [];
      return { ...hostEnv, ...pick(instanceValues, names) };
    },
    async resolveForRun(user, provider = 'claude', extra = [], customs = []) {
      const policy = await service.policy();
      const names = PROVIDER_NAMES[provider];
      // The fallback chain's providers add their names to the env, but the source is decided by the primary alone.
      // A non-Claude Engine takes Claude from the chain as ONE variable of the account list (`withClaudeVar`), never all three names.
      const accountNames = new Set<string>(isAccountProvider(provider) ? Object.values(ACCOUNT_ENVS[provider]) : []);
      // A chain entry's key names: a built-in's, else a repo custom's `keyEnv`.
      const namesOf = (p: string): readonly string[] => chainKeyNames(p, customs);
      const allNames = names === undefined ? undefined : [...new Set([...names, ...extra.flatMap((p) => (provider !== 'claude' && p === 'claude' ? [] : namesOf(p)))])];
      const withClaudeVar = async (credential: RunCredential, scope: Scope): Promise<RunCredential> => {
        if (provider === 'claude' || !extra.includes('claude') || names === undefined) return credential;
        const picked = await poolFor(scope, credential.source).pick().catch(() => undefined);
        return picked?.credential === undefined ? credential : { ...credential, env: { ...picked.credential.env, ...credential.env } };
      };
      // A stored Claude account funds the run alone; the chain providers' keys from the same scope join it (still one Anthropic variable).
      const chainNames = (allNames ?? []).filter((n) => !accountNames.has(n));
      const withChain = async (credential: RunCredential, scope: Scope): Promise<RunCredential> => {
        if (chainNames.length === 0) return credential;
        const values = await store.values(scope).catch(() => ({}));
        const env = pick(values, chainNames);
        // A stored Codex account riding along as a chain/review key is picked like a primary one (an unleased account first) and leased with the run.
        const chain: Partial<RunCredential> = {};
        if (env.CODEX_AUTH_JSON !== undefined) {
          const codex = (await poolFor(scope, credential.source, 'codex').pick().catch(() => undefined))?.credential;
          if (codex?.accountId !== undefined) {
            env.CODEX_AUTH_JSON = codex.env.CODEX_AUTH_JSON!;
            chain.chainCodexAccountId = codex.accountId;
          }
        }
        return { ...credential, ...chain, env: { ...env, ...credential.env } };
      };
      // Every account cooling is no refusal while a chain entry can take the run: it starts and the engine moves to the chain
      // (as without stored accounts). The rule is run-funding's: `chainEntryFundable` per entry, and a lone entry the Engine
      // cannot pair with is dropped.
      const chainFunded = async (scope: Scope): Promise<boolean> => {
        const values: Record<string, string> = await store.values(scope).catch(() => ({}));
        const hostFunds = scope === 'instance';
        const funded = extra.filter((p) => p !== 'claude').map((p) => ({ provider: p })).filter((e) => chainEntryFundable(e, values, hostFunds ? hostEnv : undefined, customs));
        return funded.length > 0 && !isLoneEntryRefused(funded, 'claude', customs);
      };
      // One pick/cool/chain path for both scopes. Undefined: fall through to the plain env read (an unreadable store is
      // reported there, or the start-up env funds the run); `strict` (user-only) refuses an unreadable store instead.
      const accountProvider: AccountProvider = isAccountProvider(provider) ? provider : 'claude';
      const fromPool = async (scope: Scope, source: 'instance' | 'user', strict: boolean): Promise<RunCredential | undefined> => {
        try {
          const { credential, enabled, resets, soonest } = await poolFor(scope, source, accountProvider).pick();
          if (credential !== undefined) return await withChain(credential, scope);
          if (soonest !== undefined && (await chainFunded(scope))) return await withChain(soonest, scope);
          if (enabled > 0) throw allCooling(enabled, resets, accountProvider);
        } catch (error) {
          if (error instanceof BadRequestError && !(error instanceof CredentialStoreError)) throw error;
          if (strict) throw new BadRequestError(shownReason(error, STORE_UNREADABLE));
        }
        return undefined;
      };
      const instance = async (): Promise<RunCredential> => {
        if (isAccountProvider(provider)) {
          const funded = await fromPool('instance', 'instance', false);
          if (funded !== undefined) return funded;
        }
        let env: Record<string, string> = {};
        try {
          env = await store.values('instance');
        } catch (error) {
          // An unreadable store does not stop a run the hub's start-up environment can fund (as before the secret
          // keyed this store); with no key there either, the run needs the store and is refused with the reason.
          // Only names this provider can use count: a Claude key cannot fund a meridian run; a custom provider has none.
          const fundable = names ?? (provider === 'meridian' ? ['MERIDIAN_API_KEY'] : []);
          if (!fundable.some((n) => (hostEnv[n] ?? '') !== '')) throw new BadRequestError(shownReason(error, STORE_UNREADABLE));
        }
        return withClaudeVar({ source: 'instance', env: allNames === undefined ? env : pick(env, allNames) }, 'instance');
      };
      if (policy === 'off') return instance();
      if (user === undefined) {
        if (policy === 'user-only') throw new BadRequestError(SIGN_IN_REQUIRED);
        return instance();
      }
      if (isAccountProvider(provider)) {
        // The user's own accounts: never silently moved onto the instance's when they are all cooling (that spends the hub's money).
        const funded = await fromPool(USER_SCOPE(user), 'user', policy === 'user-only');
        if (funded !== undefined) return funded;
      }
      let own: Record<string, string> = {};
      try {
        own = await store.values(USER_SCOPE(user));
      } catch (error) {
        if (policy === 'user-only') throw new BadRequestError(shownReason(error, STORE_UNREADABLE));
      }
      // Meridian / custom providers (no `names`): any saved credential makes it a user run (credentialEnv refuses it if unusable).
      const mine = names === undefined ? own : pick(own, names);
      if (Object.keys(mine).length > 0) return withClaudeVar({ source: 'user', env: allNames === undefined ? mine : pick(own, allNames) }, USER_SCOPE(user));
      if (policy === 'user-only') {
        throw new BadRequestError(names === undefined ? USER_CREDENTIAL_REQUIRED : userCredentialRequiredFor(provider, names));
      }
      return instance();
    },
  };
  return service;
}

/** Validate a `{ name, value }` credential save: a known provider variable, a non-blank value. */
export function parseCredentialInput(args: Record<string, unknown>): { name: string; value: string } {
  const { name, value } = args;
  if (typeof name !== 'string' || !(CREDENTIAL_NAMES as readonly string[]).includes(name)) {
    throw new BadRequestError(`name must be one of: ${CREDENTIAL_NAMES.join(', ')}`);
  }
  if (typeof value !== 'string' || value.trim() === '') throw new BadRequestError('value is required and must be a non-blank string');
  return { name, value: value.trim() };
}

export function parseCredentialName(args: Record<string, unknown>): string {
  const { name } = args;
  if (typeof name !== 'string' || !(CREDENTIAL_NAMES as readonly string[]).includes(name)) {
    throw new BadRequestError(`name must be one of: ${CREDENTIAL_NAMES.join(', ')}`);
  }
  return name;
}
