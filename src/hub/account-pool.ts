import { lstat, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { readCooldownFile, recordCooldownFile } from '../core/cooldowns.js';
import { BadRequestError } from '../sidecar/sidecar.js';
import type { CredentialAccountView, CredentialRotation, RunCredential } from '../wire.js';
import { accountEnvName, CredentialStoreError, toView, type AccountProvider, type Scope, type ScopedCredentialStore, type StoredAccount } from './credentials.js';

export interface AccountPick {
  credential?: RunCredential;
  enabled: number;
  resets?: Date;
  soonest?: RunCredential;
}

/** Codex accounts in use by a running run: cool-down key → the run's rotation token. In memory only (a hub restart kills its runs). */
export type AccountLeases = Map<string, symbol>;

export interface PickOptions {
  /** The caller's own lease: an account it holds is not "in use". */
  lease?: symbol;
  /** Never return an account another run holds (a run starting). Not strict (a run being queued): a leased account is the fallback, re-picked when the run starts. */
  strictLease?: boolean;
}

export interface AccountPool {
  /** The first enabled, non-cooling account (not in `skip`; Codex: not leased by another run), or why none: how many are enabled and when the first resets. */
  pick(skip?: ReadonlySet<string>, opts?: PickOptions): Promise<AccountPick>;
  cool(accountId: string, until: Date): Promise<void>;
  views(): Promise<CredentialAccountView[]>;
  rotation(first: RunCredential, chainEnv: Record<string, string>): CredentialRotation;
}

// Serialised per file, across pools: two runs hitting limits at once (any scope) must not lose each other's write.
const chains = new Map<string, Promise<unknown>>();

const coolKey = (scope: Scope, id: string): string => `credential:${scope}:${id}`;

export function accountPool(store: ScopedCredentialStore, scope: Scope, source: 'instance' | 'user', cooldownFile: string, provider: AccountProvider = 'claude', leases: AccountLeases = new Map()): AccountPool {
  const readCooling = (): Promise<Map<string, Date>> => readCooldownFile(cooldownFile);
  const cool = (accountId: string, until: Date): Promise<void> => {
    const next = (chains.get(cooldownFile) ?? Promise.resolve()).then(() => recordCooldownFile(cooldownFile, coolKey(scope, accountId), until, {
      prepare: async (path) => {
        await mkdir(dirname(cooldownFile), { recursive: true });
        const st = await lstat(path).catch(() => undefined);
        if (st?.isSymbolicLink()) throw new CredentialStoreError('credential-cooldowns.json is a symbolic link');
      },
    }));
    chains.set(cooldownFile, next.catch(() => undefined));
    return next;
  };
  const toCredential = (a: StoredAccount): RunCredential => ({ source, env: { [accountEnvName(a)]: a.value }, accountId: a.id, accountName: a.name, accountProvider: a.provider });
  const inUse = (id: string, lease: symbol | undefined): boolean => {
    const holder = leases.get(coolKey(scope, id));
    return holder !== undefined && holder !== lease;
  };
  const pick = async (skip: ReadonlySet<string> = new Set(), opts: PickOptions = {}): Promise<AccountPick> => {
    // Claude: only the types the provider authenticates with (`authFromEnv`): an auth-token (gateway) account is not rotated onto.
    // Codex: ChatGPT plans, one run at a time per credential (the refresh token is replaced on every use).
    const enabled = (await store.accounts(scope)).filter((a) => a.enabled && a.provider === provider && (provider === 'codex' ? a.type === 'subscription' : a.type !== 'auth-token'));
    const cooling = await readCooling();
    const live = enabled.filter((a) => !skip.has(a.id));
    const notCooling = live.filter((a) => !cooling.has(coolKey(scope, a.id)));
    const leased = provider === 'codex';
    const free = notCooling.find((a) => !leased || !inUse(a.id, opts.lease)) ?? (leased && opts.strictLease !== true ? notCooling[0] : undefined);
    if (free !== undefined) return { credential: toCredential(free), enabled: enabled.length };
    const byReset = live
      .map((a) => ({ a, until: cooling.get(coolKey(scope, a.id)) }))
      .filter((x): x is { a: StoredAccount; until: Date } => x.until !== undefined)
      .sort((x, y) => x.until.getTime() - y.until.getTime());
    const first = byReset[0];
    return { enabled: enabled.length, ...(first !== undefined ? { resets: first.until, soonest: toCredential(first.a) } : {}) };
  };
  return {
    pick,
    cool,
    async views() {
      const cooling = await readCooling();
      return (await store.accounts(scope)).map((a) => toView(a, cooling.get(coolKey(scope, a.id))));
    },
    rotation(first, chainEnv) {
      const exhausted = new Set<string>();
      let current = first.accountId;
      const token = Symbol('run');
      const codex = provider === 'codex';
      const lease = (id: string | undefined): void => {
        if (codex && id !== undefined) leases.set(coolKey(scope, id), token);
      };
      // A Codex account riding along as a chain/review key of a run funded by another provider's account is leased too.
      if (!codex && first.chainCodexAccountId !== undefined) leases.set(coolKey(scope, first.chainCodexAccountId), token);
      // The fallback chain's keys ride along on every account the run moves to; only the provider's own variable changes.
      const withChain = (c: RunCredential | undefined): RunCredential | undefined => (c === undefined ? undefined : { ...c, env: { ...chainEnv, ...c.env }, ...(first.chainCodexAccountId !== undefined ? { chainCodexAccountId: first.chainCodexAccountId } : {}) });
      const strict: PickOptions = { lease: token, strictLease: true };
      const inUseError = (): BadRequestError => new BadRequestError('all Codex credentials are in use by other runs or cooling down after a provider limit');
      return {
        provider,
        async hasNext() {
          try {
            return (await pick(new Set([...exhausted, ...(current !== undefined ? [current] : [])]), strict)).credential !== undefined;
          } catch {
            return false;
          }
        },
        async limited(accountId, until) {
          exhausted.add(accountId);
          if (codex && leases.get(coolKey(scope, accountId)) === token) leases.delete(coolKey(scope, accountId));
          await cool(accountId, until).catch(() => undefined);
          try {
            const next = (await pick(exhausted, strict)).credential;
            if (next?.accountId !== undefined) current = next.accountId;
            lease(next?.accountId);
            return withChain(next);
          } catch {
            return undefined;
          }
        },
        cool,
        async refresh(cur) {
          if (cur.accountId === undefined) return cur;
          const cooled = (await readCooling()).has(coolKey(scope, cur.accountId));
          if (!codex) {
            if (!cooled) return cur;
            const next = (await pick(exhausted)).credential;
            if (next?.accountId !== undefined) current = next.accountId;
            return withChain(next) ?? cur;
          }
          // Rebuilt from the store, not `cur`: a refreshed token saved since the run was queued must not be lost.
          const stored = (await store.accounts(scope)).find((a) => a.id === cur.accountId && a.enabled && a.provider === 'codex' && a.type === 'subscription');
          if (stored !== undefined && !cooled && !inUse(stored.id, token)) {
            lease(stored.id);
            return withChain(toCredential(stored))!;
          }
          const next = (await pick(exhausted, strict)).credential;
          if (next === undefined) throw inUseError();
          current = next.accountId;
          lease(current);
          return withChain(next)!;
        },
        release() {
          for (const [key, holder] of leases) if (holder === token) leases.delete(key);
        },
        async saveRotated(accountId, originalRefreshToken, authJson) {
          try {
            return await store.replaceAccountValue(scope, accountId, originalRefreshToken, authJson);
          } catch {
            console.error('taskcell: could not save the refreshed Codex credential to the hub store');
            return false;
          }
        },
      };
    },
  };
}
