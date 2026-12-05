import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { MAX_RESET_HORIZON_MS, withUtilizationObserver, type Observation, type UsageWindow } from '../core/usage-cap.js';
import type { AccountUsage, CredentialRotation } from '../wire.js';

/**
 * Plan-window utilization per stored credential account, from what the CLIs already report during runs (no extra
 * API calls). One JSON file in the hub config dir (`account-usage.json`, `{ "<accountId>": { five_hour?, weekly? } }`),
 * so it survives a hub restart. The values were bounded by `recordUtilization` (pct 0..100, reset at most 8 days
 * ahead); a file read back is bounded again.
 */
export interface AccountUsageStore {
  record(accountId: string, window: UsageWindow, observation: Observation): void;
  usage(accountId: string): Promise<AccountUsage | undefined>;
  /** Resolves once every write queued so far has landed (tests, shutdown). */
  flush(): Promise<void>;
}

const WINDOWS: readonly UsageWindow[] = ['five_hour', 'weekly'];

function parseWindow(raw: unknown, now: number): AccountUsage[UsageWindow] | undefined {
  const w = raw as { pct?: unknown; resetsAt?: unknown; observedAt?: unknown } | null;
  if (w === null || typeof w !== 'object' || typeof w.pct !== 'number' || !Number.isFinite(w.pct) || typeof w.observedAt !== 'string') return undefined;
  const observed = new Date(w.observedAt).getTime();
  if (Number.isNaN(observed)) return undefined;
  const reset = typeof w.resetsAt === 'string' ? new Date(w.resetsAt).getTime() : NaN;
  return {
    pct: Math.min(100, Math.max(0, w.pct)),
    observedAt: new Date(observed).toISOString(),
    ...(Number.isFinite(reset) ? { resetsAt: new Date(Math.min(reset, now + MAX_RESET_HORIZON_MS)).toISOString() } : {}),
  };
}

export function createAccountUsageStore(file: string, now: () => number = Date.now): AccountUsageStore {
  let data: Promise<Map<string, AccountUsage>> | undefined;
  const loaded = (): Promise<Map<string, AccountUsage>> =>
    (data ??= readFile(file, 'utf8').then(
      (text) => {
        const map = new Map<string, AccountUsage>();
        const raw = JSON.parse(text) as unknown;
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return map;
        for (const [id, entry] of Object.entries(raw)) {
          const usage: AccountUsage = {};
          for (const window of WINDOWS) {
            const w = parseWindow((entry as Record<string, unknown> | null)?.[window], now());
            if (w !== undefined) usage[window] = w;
          }
          if (Object.keys(usage).length > 0) map.set(id, usage);
        }
        return map;
      },
      () => new Map<string, AccountUsage>(),
    ));
  let lastPersist = 0;
  let chain: Promise<unknown> = Promise.resolve();
  const persist = (): void => {
    chain = chain
      .then(async () => {
        const map = await loaded();
        await mkdir(dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
        await writeFile(tmp, `${JSON.stringify(Object.fromEntries(map), null, 2)}\n`, { mode: 0o600 });
        await rename(tmp, file);
      })
      .catch(() => undefined);
  };
  return {
    record(accountId, window, observation) {
      void loaded().then((map) => {
        const prior = map.get(accountId)?.[window];
        const next = {
          pct: observation.pct,
          observedAt: observation.observedAt.toISOString(),
          ...(observation.resetsAt !== undefined ? { resetsAt: observation.resetsAt.toISOString() } : {}),
        };
        // Every observation updates memory; an unchanged value only moves `observedAt`, so its disk write is throttled.
        map.set(accountId, { ...map.get(accountId), [window]: next });
        const unchanged = prior !== undefined && prior.pct === next.pct && prior.resetsAt === next.resetsAt;
        if (!unchanged || Date.parse(next.observedAt) - lastPersist >= 60_000) {
          lastPersist = Date.parse(next.observedAt);
          persist();
        }
      });
    },
    usage: async (accountId) => (await loaded()).get(accountId),
    flush: async () => {
      await loaded();
      await chain;
    },
  };
}

/**
 * Run `work` so plan-window observations of `rotation.provider` land on `accountId`. A different provider's
 * observation (a fallback-chain Codex run riding with a Claude account) is not that account's and is ignored.
 */
export function withAccountUsage<T>(rotation: Pick<CredentialRotation, 'provider' | 'recordUsage'> | undefined, accountId: string | undefined, work: () => T): T {
  const record = rotation?.recordUsage;
  if (rotation === undefined || record === undefined || accountId === undefined) return work();
  return withUtilizationObserver((window, obs, provider) => {
    if (provider === rotation.provider) record.call(rotation, accountId, window, obs);
  }, work);
}
