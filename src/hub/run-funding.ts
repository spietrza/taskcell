// One place for "what funds this run": the credential, its rotation and the fallback chain trimmed to the entries that
// credential can fund. Every Hub start point calls {@link planRunFunding}; the sandbox side (sidecar/deps.ts) receives
// the result as `fallbackProvider` / `fallbackModel` / `fundingWarnings` and does not re-derive it.
import { assertEgressCompatible, claudeCliKeyEnv, validateProviderChoice } from '../agents/registry.js';
import { loadCustomProviders, type CustomProviderEntry } from '../agents/custom.js';
import type { CredentialRotation, RunCredential } from '../wire.js';
import type { AppConfig } from './app-config.js';
import { runAppSettings } from './app-config.js';
import type { HubUser } from './auth.js';
import { ACCOUNT_ENV, PROVIDER_NAMES, type CredentialService } from './credentials.js';
import { fallbackFlags, resolveFallbackChain, type FallbackEntry } from './fallback-chain.js';

export interface RunFunding {
  credential: RunCredential | undefined;
  rotation: CredentialRotation | undefined;
  /** Already trimmed to what the credential can fund. */
  chain: FallbackEntry[];
  /** Dropped / unreachable / lone entries, phrased for the run view. */
  warnings: string[];
}

/** A repo custom's key env names; none for an unknown name or a keyless custom. */
const keyEnvOf = (name: string, customs: readonly CustomProviderEntry[]): readonly string[] => {
  try {
    return claudeCliKeyEnv(name, customs) ?? [];
  } catch {
    return [];
  }
};

/** A chain entry's key env names: a built-in's, else a repo custom's `keyEnv`. */
export const namesOf = (provider: string, customs: readonly CustomProviderEntry[]): readonly string[] => PROVIDER_NAMES[provider] ?? keyEnvOf(provider, customs);

/** False for a plain-http custom: a Hub run is always-egress, and its CONNECT-only proxy cannot reach one. */
const egressOk = (provider: string, customs: readonly CustomProviderEntry[]): boolean => {
  try {
    assertEgressCompatible({ provider, ...(customs.length > 0 ? { customProviders: [...customs] } : {}) });
    return true;
  } catch {
    return false;
  }
};

const hasKey = (entry: FallbackEntry, env: Record<string, string>, hostEnv: NodeJS.ProcessEnv | undefined, customs: readonly CustomProviderEntry[]): boolean =>
  namesOf(entry.provider, customs).some((n) => (env[n] ?? '') !== '' || (hostEnv?.[n] ?? '') !== '');

/**
 * The one rule for "this run can fund the entry": a key for it in `env` (the run's credential) or, when `hostEnv` is given
 * (an instance credential or none), in the hub's own environment, and an endpoint the egress proxy can reach.
 */
export function chainEntryFundable(entry: FallbackEntry, env: Record<string, string>, hostEnv: NodeJS.ProcessEnv | undefined, customs: CustomProviderEntry[]): boolean {
  return hasKey(entry, env, hostEnv, customs) && egressOk(entry.provider, customs);
}

/**
 * The one "lone entry refused" rule: a lone entry one sandbox cannot host next to the Engine (the Engine itself, or a
 * provider on its transport slot: claude → zai / openrouter). The engine pairs a single fallback in-run and refuses those;
 * a list of two or more is routed per run.
 */
export function isLoneEntryRefused(chain: readonly FallbackEntry[], provider: string | undefined, customs: CustomProviderEntry[]): boolean {
  if (chain.length !== 1) return false;
  try {
    validateProviderChoice({ ...(provider !== undefined ? { provider } : {}), fallbackProvider: chain[0]!.provider, ...(customs.length > 0 ? { customProviders: customs } : {}) });
    return false;
  } catch {
    return true;
  }
}

/** {@link isLoneEntryRefused} against the repo's customs. */
export async function loneEntryRefused(chain: readonly FallbackEntry[], repoPath: string, provider: string | undefined): Promise<boolean> {
  return chain.length === 1 && isLoneEntryRefused(chain, provider, await loadCustomProviders(repoPath).catch(() => []));
}

const labelOf = (e: FallbackEntry): string => (e.model !== undefined ? `${e.provider}/${e.model}` : e.provider);

/** The credential without the stored keys of chain entries the run drops (a key another used provider reads stays). */
function withoutDroppedKeys(credential: RunCredential | undefined, chain: readonly FallbackEntry[], kept: readonly FallbackEntry[], used: readonly string[], customs: readonly CustomProviderEntry[]): RunCredential | undefined {
  if (credential === undefined || kept.length === chain.length) return credential;
  const keep = new Set([...Object.values(ACCOUNT_ENV), ...used.flatMap((p) => namesOf(p, customs)), ...kept.flatMap((e) => namesOf(e.provider, customs))]);
  const drop = new Set(chain.filter((e) => !kept.includes(e)).flatMap((e) => namesOf(e.provider, customs)).filter((n) => !keep.has(n)));
  return drop.size === 0 ? credential : { ...credential, env: Object.fromEntries(Object.entries(credential.env).filter(([n]) => !drop.has(n))) };
}

/**
 * What a Hub start point needs for one run: the credential (the chain providers' stored keys ride along; the source is
 * still the primary's), its rotation, and the fallback chain trimmed to what that credential can fund — a `user` run never
 * borrows the instance's keys. A chain entry never refuses a run: an unfunded, unreachable or lone-unpairable entry is
 * dropped with a warning, and so is its stored key.
 */
export async function planRunFunding(opts: { configDir: string; repoPath: string; cfg: AppConfig; user: HubUser | undefined; provider?: string; credentials?: CredentialService; hostEnv: NodeJS.ProcessEnv }): Promise<RunFunding> {
  const { hostEnv } = opts;
  // The Engine is the provider this run starts with: a client may pick one other than the saved default.
  const cfg = opts.provider !== undefined ? { ...opts.cfg, provider: opts.provider } : opts.cfg;
  const { chain } = await resolveFallbackChain(opts.configDir, opts.repoPath, cfg);
  const customs = await loadCustomProviders(opts.repoPath).catch(() => []);
  const first = opts.credentials !== undefined ? await opts.credentials.resolveForRun(opts.user, opts.provider, chain.map((e) => e.provider), customs) : undefined;
  const funds = first === undefined || first.source === 'instance' ? hostEnv : undefined;
  const kept: FallbackEntry[] = [];
  const unfunded: string[] = [];
  const unreachable: string[] = [];
  for (const e of chain) {
    if (chainEntryFundable(e, first?.env ?? {}, funds, customs)) kept.push(e);
    else if (hasKey(e, first?.env ?? {}, funds, customs)) unreachable.push(`fallback entry ${labelOf(e)} skipped: its http:// endpoint cannot traverse the egress proxy`);
    else unfunded.push(`fallback entry ${labelOf(e)} skipped: no stored credential for it`);
  }
  // Unfunded entries first, then unreachable ones, as the run view has always listed them.
  const warnings = [...unfunded, ...unreachable];
  if (isLoneEntryRefused(kept, opts.provider, customs)) {
    warnings.push(`fallback entry ${labelOf(kept[0]!)} skipped: it cannot take over from the Engine alone (same provider or transport); add another entry`);
    kept.length = 0;
  }
  const review = runAppSettings(opts.cfg).reviewProvider;
  const credential = withoutDroppedKeys(first, chain, kept, [opts.provider ?? 'claude', ...(review !== undefined ? [review] : [])], customs);
  const rotation = credential !== undefined ? opts.credentials?.rotationFor(opts.user, opts.provider, credential) : undefined;
  return { credential, rotation, chain: kept, warnings };
}

/** The `CreateRunParams` fields that carry a plan into the run: the chain flags and the warnings to show. */
export function fundingParams(funding: RunFunding): { fallbackProvider?: string; fallbackModel?: string; fundingWarnings?: string[] } {
  return { ...fallbackFlags(funding.chain), ...(funding.warnings.length > 0 ? { fundingWarnings: funding.warnings } : {}) };
}
