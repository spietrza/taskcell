import { randomBytes } from 'node:crypto';
import { redactForPublish, redactInjectedSecretsLowercased } from '../core/secret-scan.js';
import type { RefusedTarget } from './egress-allow.mjs';
import type { SandboxWiring } from './sandbox-context.js';

/** One destination the egress proxy refused (`host:port`, never a path or query) and how often. */
export type EgressRefusal = RefusedTarget;

/** What a run's proxy URL carries: its username is the run id and its password is the run tag. */
export interface RunProxyCredential {
  runId: string;
  tag: string;
}

/**
 * The wiring for one run: its own proxy credential on the proxy URL, so the shared enclave proxy (one per `watch`
 * worker, serving runs concurrently) counts this run's refusals apart from every other run's, and `runRefusals`
 * reads only those. Unchanged without an enclave.
 */
export function scopeToRun(ctx: SandboxWiring): SandboxWiring {
  const { proxyUrl, egressRefusals, egressAllowRun, egressUsedHosts, egressReleaseRun } = ctx;
  if (proxyUrl === undefined || egressRefusals === undefined) return ctx;
  const run: RunProxyCredential = { runId: randomBytes(6).toString('hex'), tag: randomBytes(16).toString('hex') };
  const url = new URL(proxyUrl);
  url.username = run.runId;
  url.password = run.tag;
  return { ...ctx, proxyUrl: url.href.replace(/\/$/, ''), runRefusals: () => egressRefusals(run), ...(egressAllowRun !== undefined && egressUsedHosts !== undefined && egressReleaseRun !== undefined ? { runProject: { allow: (hosts) => egressAllowRun(run, hosts), used: () => egressUsedHosts(run), release: () => egressReleaseRun(run) } } : {}) };
}

/**
 * `{ egressRefused }` for a run's records and summary: the destinations refused for this run, read fresh from the
 * proxy, each masked with `redactForPublish` (the cell picks the hostname, and can put an injected credential in it).
 * Hostnames come back lowercased, so each plausible secret (judged on its original spelling) and every encoded variant
 * of it is also masked in lowercase form, before the generic mask. `{ incomplete }` with the reason when the proxy cannot give a complete
 * list (plus the hosts it did keep); `{}` without an enclave or refusals.
 */
export async function runRefusals(
  ctx: Pick<SandboxWiring, 'runRefusals'> | undefined,
  secretValues: readonly string[],
): Promise<{ egressRefused?: EgressRefusal[]; incomplete?: string }> {
  if (ctx?.runRefusals === undefined) return {};
  const mask = (list: readonly EgressRefusal[]): EgressRefusal[] => list.map(({ target, count }) => ({ target: redactForPublish(redactInjectedSecretsLowercased(target, secretValues), secretValues), count }));
  try {
    const refused = mask(await ctx.runRefusals());
    return refused.length > 0 ? { egressRefused: refused } : {};
  } catch (err) {
    // An incomplete answer may still carry the hosts the proxy kept (see egress-network): shown, labelled incomplete.
    const partial = (err as { partial?: unknown }).partial;
    const kept = Array.isArray(partial) ? mask(partial as EgressRefusal[]) : [];
    return { ...(kept.length > 0 ? { egressRefused: kept } : {}), incomplete: redactForPublish(err instanceof Error ? err.message : String(err), secretValues) };
  }
}
