import { lstat, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AccountUsageStore } from './account-usage.js';
import { readCooldownFile, recordCooldownFile } from '../core/cooldowns.js';
import type { CredentialAccountView, CredentialRotation, RunCredential } from '../wire.js';
import { ACCOUNT_ENV, CredentialStoreError, toView, type Scope, type ScopedCredentialStore, type StoredAccount } from './credentials.js';

export interface AccountPick {
  credential?: RunCredential;
  enabled: number;
  resets?: Date;
  soonest?: RunCredential;
}

export interface AccountPool {
  /** The first enabled, non-cooling account (not in `skip`), or why none: how many are enabled and when the first resets. */
  pick(skip?: ReadonlySet<string>): Promise<AccountPick>;
  cool(accountId: string, until: Date): Promise<void>;
  views(): Promise<CredentialAccountView[]>;
  rotation(first: RunCredential, chainEnv: Record<string, string>): CredentialRotation;
}

// Serialised per file, across pools: two runs hitting limits at once (any scope) must not lose each other's write.
const chains = new Map<string, Promise<unknown>>();

const coolKey = (scope: Scope, id: string): string => `credential:${scope}:${id}`;

export function accountPool(store: ScopedCredentialStore, scope: Scope, source: 'instance' | 'user', cooldownFile: string, usage?: AccountUsageStore): AccountPool {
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
  const toCredential = (a: StoredAccount): RunCredential => ({ source, env: { [ACCOUNT_ENV[a.type]]: a.value }, accountId: a.id, accountName: a.name });
  const pick = async (skip: ReadonlySet<string> = new Set()): Promise<AccountPick> => {
    // Only the types the claude provider authenticates with (`authFromEnv`): an auth-token (gateway) account is not rotated onto.
    const enabled = (await store.accounts(scope)).filter((a) => a.enabled && a.provider === 'claude' && a.type !== 'auth-token');
    const cooling = await readCooling();
    const live = enabled.filter((a) => !skip.has(a.id));
    const free = live.find((a) => !cooling.has(coolKey(scope, a.id)));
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
      return Promise.all((await store.accounts(scope)).map(async (a) => toView(a, cooling.get(coolKey(scope, a.id)), await usage?.usage(a.id))));
    },
    rotation(first, chainEnv) {
      const exhausted = new Set<string>();
      let current = first.accountId;
      // The fallback chain's keys ride along on every account the run moves to; only the Anthropic variable changes.
      const withChain = (c: RunCredential | undefined): RunCredential | undefined => (c === undefined ? undefined : { ...c, env: { ...chainEnv, ...c.env } });
      return {
        provider: 'claude',
        async hasNext() {
          try {
            return (await pick(new Set([...exhausted, ...(current !== undefined ? [current] : [])]))).credential !== undefined;
          } catch {
            return false;
          }
        },
        async limited(accountId, until) {
          exhausted.add(accountId);
          await cool(accountId, until).catch(() => undefined);
          try {
            const next = (await pick(exhausted)).credential;
            if (next?.accountId !== undefined) current = next.accountId;
            return withChain(next);
          } catch {
            return undefined;
          }
        },
        cool,
        recordUsage: (accountId, window, observation) => usage?.record(accountId, window, observation),
        async refresh(cur) {
          if (cur.accountId === undefined || !(await readCooling()).has(coolKey(scope, cur.accountId))) return cur;
          const next = (await pick(exhausted)).credential;
          if (next?.accountId !== undefined) current = next.accountId;
          return withChain(next) ?? cur;
        },
      };
    },
  };
}
