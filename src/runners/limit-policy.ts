import { coolPoolEntries } from './agent-session.js';
import type { CredentialDeps } from './agent-session.js';
import type { StagePick } from './model-pool-routing.js';
import { cooldownUntil, entryKey, recordCooldown } from '../core/model-pool.js';
import { ProviderLimitError } from '../core/errors.js';
import { isStructuredProviderLimit } from '../core/rate-limit-marker.js';
import { tokenRotationFor } from '../agents/token-rotation.js';
import type { AgentAuth } from '../agents/auth.js';
import type { SandboxWiring } from '../sandbox/sandbox-context.js';

/** Thrown by one attempt when a pool entry hit a limit and another entry or fallback still has quota. */
export class PoolEntryLimited extends Error {
  constructor(readonly limit: unknown, readonly keys: readonly string[]) {
    super(`pool entries out of quota: ${keys.join(', ')}`);
  }
}

/** Thrown by one attempt when its stored credential hit a provider limit and another account of that provider has quota. */
export class CredentialLimited extends Error {
  constructor(readonly limit: unknown, readonly until: Date) {
    super('credential out of quota');
  }
}

/** A stage on the rotation's provider hit a limit and its fallback rescued it: cool the run's account until the limit resets, so the next run starts on the next one. A stage on another provider cools nothing. */
export async function coolRescuedCredential(
  outcomes: readonly { name: string; primaryLimitResetAt?: string }[],
  providerOf: (stage: string) => string,
  rotationProvider: string | undefined,
  onCooled: ((until: Date) => Promise<void>) | undefined,
): Promise<void> {
  if (rotationProvider === undefined) return;
  for (const o of outcomes) {
    if (o.primaryLimitResetAt !== undefined && providerOf(o.name) === rotationProvider) await onCooled?.(new Date(o.primaryLimitResetAt)).catch(() => undefined);
  }
}

/** What happens to pool entries and credentials when an issue run or a revise round meets a provider limit. */
export interface LimitPolicy {
  /** The pool entry a stage runs on (undefined = not pooled). */
  stagePick(stage: string): StagePick | undefined;
  /** Handle a run error (cooling what hit the limit): throws CredentialLimited or PoolEntryLimited when another credential or pool entry can take over; otherwise returns and the caller rethrows `error`. */
  onRunError(error: unknown, activeStage: string): Promise<void>;
  /** Rescued-limit cooldowns (pool entries, then the run's credential); call on every exit path. */
  afterRun(outcomes: readonly { name: string; primaryLimitResetAt?: string }[]): Promise<void>;
}

export interface LimitPolicyOptions {
  repoPath: string;
  picks: {
    /** The pool entry of a stage. */
    stage(stage: string): StagePick | undefined;
    /** The implementer's entry: a limit on it also cools its fallback. */
    implementer: StagePick | undefined;
    fallback: StagePick | undefined;
  };
  /** The provider a stage actually runs on. */
  stageProvider(stage: string): string;
  /** Entries every tier would land on once `exhausted` is out; absent = never re-route. */
  reroute?: (exhausted: ReadonlySet<string>) => readonly (StagePick | undefined)[];
  rotation?: CredentialDeps['credentialRotation'];
  onCredentialCooled?: CredentialDeps['onCredentialCooled'];
  /** Pool entries that hit a limit during the whole run: filled here, read by the next attempt. */
  exhausted: Set<string>;
  /** Persist where the run stopped when its limit escapes or is handed to another credential. */
  persistStop?: (() => Promise<void>) | undefined;
}

export function limitPolicy(opts: LimitPolicyOptions): LimitPolicy {
  const { picks, rotation, exhausted } = opts;
  // Best effort: a failed write must not replace the limit error the caller parks the task on.
  const persist = async (): Promise<void> => {
    await opts.persistStop?.().catch(() => undefined);
  };
  return {
    stagePick: picks.stage,
    async onRunError(error, activeStage): Promise<void> {
      if (!isStructuredProviderLimit(error)) return;
      // The provider's accounts are exhausted before its pool entry moves on: while another account has quota, the
      // limited one is cooled by the caller and the run restarts on it. A local usage cap is per provider: rotating cannot help.
      if (rotation !== undefined && error instanceof ProviderLimitError && opts.stageProvider(activeStage) === rotation.provider && await rotation.hasNext()) {
        await persist();
        throw new CredentialLimited(error, cooldownUntil(error.message));
      }
      // A pooled stage cools down the entry that hit the limit (and the implementer's fallback: a limit
      // only escapes the stage once its fallback is out too), so new runs skip it until the named reset
      // or the default hour. Then this task moves on to the next entry, then the fallback chain.
      const pick = picks.stage(activeStage);
      if (pick !== undefined) {
        const out = [pick, ...(pick === picks.implementer && picks.fallback !== undefined ? [picks.fallback] : [])];
        for (const key of await coolPoolEntries(opts.repoPath, out, error)) exhausted.add(key);
        // Re-route with those entries out: a tier still landing on an exhausted entry means every entry and fallback is out.
        if (opts.reroute !== undefined) {
          const stuck = opts.reroute(exhausted).some((p) => p !== undefined && exhausted.has(entryKey(p)));
          if (!stuck) throw new PoolEntryLimited(error, out.map(entryKey));
        }
      }
      await persist();
    },
    async afterRun(outcomes): Promise<void> {
      // A stage whose own provider hit a limit and was rescued by its fallback: cool that stage's pool entry
      // until the limit resets, so new runs skip it. An outage, or a healthy stage, cools nothing.
      for (const o of outcomes) {
        const pick = o.primaryLimitResetAt !== undefined ? picks.stage(o.name) : undefined;
        if (pick !== undefined) await recordCooldown(opts.repoPath, pick, new Date(o.primaryLimitResetAt!)).catch(() => undefined);
      }
      await coolRescuedCredential(outcomes, opts.stageProvider, rotation?.provider, opts.onCredentialCooled);
    },
  };
}

type RetryDeps = CredentialDeps & { auth?: AgentAuth; sandboxContext?: SandboxWiring };

/**
 * Run `attempt` until it stops hitting a limit another credential or pool entry can absorb.
 * Several subscription tokens outside the hub and outside an LLM proxy (which rotates them itself): a limit on
 * one restarts the run on the next, and only when every token is out does the limit reach the fallback chain.
 * With a single token (or any other auth) there is no rotation. A PoolEntryLimited re-runs on the next pool
 * entry; anything else (a hub CredentialLimited too) goes to the caller.
 */
export async function withLimitRetries<D extends RetryDeps, T>(ref: string, configuredDeps: D, attempt: (deps: D) => Promise<T>): Promise<T> {
  const onPool = async (deps: D): Promise<T> => {
    for (;;) {
      try {
        return await attempt(deps);
      } catch (error) {
        if (!(error instanceof PoolEntryLimited)) throw error;
        console.log(`taskcell: ${ref} ${error.message}; retrying on the next pool entry`);
      }
    }
  };
  const rotation = configuredDeps.credentialRotation === undefined && configuredDeps.sandboxContext?.llmProxy === undefined ? tokenRotationFor(configuredDeps.auth) : undefined;
  if (rotation === undefined) return onPool(configuredDeps);
  for (;;) {
    try {
      return await onPool({
        ...configuredDeps,
        auth: rotation.auth(),
        credentialName: rotation.name(),
        credentialRotation: { provider: rotation.provider, hasNext: async () => rotation.hasNext() },
        onCredentialCooled: async (until) => rotation.cool(until),
      });
    } catch (error) {
      if (!(error instanceof CredentialLimited)) throw error;
      const from = rotation.name();
      if (!rotation.limited(error.until)) throw error.limit;
      console.log(`taskcell: ${ref} ${from} hit a plan limit; continuing on ${rotation.name()}`);
    }
  }
}
