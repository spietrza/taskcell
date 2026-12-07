import type { RefusedTarget } from './egress-allow.mjs';

/** One destination the egress proxy refused (`host:port`, never a path or query) and how often. */
export type EgressRefusal = RefusedTarget;

/** The refusals recorded since `base` (a snapshot taken at the run's start): a shared proxy serves several runs, each reports only its own. */
export function refusalsSince(now: readonly EgressRefusal[], base: readonly EgressRefusal[] = []): EgressRefusal[] {
  const before = new Map(base.map((r) => [r.target, r.count]));
  return now.flatMap((r) => {
    const was = before.get(r.target) ?? 0;
    // A count below the baseline means the proxy evicted the host and saw it again: all of it is new.
    const count = r.count >= was ? r.count - was : r.count;
    return count > 0 ? [{ target: r.target, count }] : [];
  });
}

/**
 * `{ egressRefused }` for a run's records: the destinations refused since `base`, read fresh from the proxy (the last
 * refusal is on disk before the command that triggered it returns, so this is the complete final snapshot). Empty
 * when there is no enclave, nothing was refused, or the proxy cannot be read.
 */
export async function runRefusals(
  ctx: { refusals?: () => Promise<EgressRefusal[]> } | undefined,
  base: readonly EgressRefusal[] | undefined,
): Promise<{ egressRefused?: EgressRefusal[] }> {
  const refused = ctx?.refusals === undefined ? [] : refusalsSince(await ctx.refusals().catch(() => []), base);
  if (refused.length === 0) return {};
  return { egressRefused: refused };
}
