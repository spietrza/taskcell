// The Hub's fallback chain (Settings → Line → Cell): the ordered providers/models a run moves to when the Engine hits a
// provider limit. Resolved server-side at every Hub start point and handed to the engine as `--fallback-provider` /
// `--fallback-model` values — the engine's own routing, cooldowns and park logic do the rest (no second mechanism).
import { PROVIDER_NAMES as REGISTRY_PROVIDERS } from '../agents/registry.js';
import { loadCustomProviders } from '../agents/custom.js';
import { FALLBACK_CHAIN_MAX, fallbackChainErrors, type FallbackEntry } from '../wire.js';
import type { AppConfig } from './app-config.js';
import { listTeams } from './teams.js';

export type { FallbackEntry };

/** The team default of the repository: the one team that lists it and sets a chain (none when two teams disagree). */
async function teamChain(configDir: string | undefined, repoPath: string): Promise<FallbackEntry[] | undefined> {
  if (configDir === undefined) return undefined;
  const holding = (await listTeams(configDir).catch(() => [])).filter((t) => t.repositories.includes(repoPath) && Array.isArray(t.fallbackChain));
  return holding.length === 1 ? holding[0]!.fallbackChain : undefined;
}

/**
 * The chain a run of this project uses: the project's own `fallbackChain` (including `[]` = none), else the team default.
 * Malformed or unknown entries are dropped silently — a hand-edited `app.json` must never fail a run. A lone entry the
 * Engine cannot pair with stays: the run drops it with a warning (see `isLoneEntryRefused` in run-funding.ts).
 */
export async function resolveFallbackChain(configDir: string | undefined, repoPath: string, cfg: AppConfig): Promise<{ chain: FallbackEntry[]; source: 'project' | 'team' | 'none' }> {
  const own = Array.isArray(cfg.fallbackChain) ? cfg.fallbackChain : undefined;
  const raw = own ?? (await teamChain(configDir, repoPath));
  if (raw === undefined || raw.length === 0) return { chain: [], source: own !== undefined ? 'project' : 'none' };
  const primary = typeof cfg.provider === 'string' && cfg.provider.trim() !== '' ? cfg.provider : 'claude';
  const customs = (await loadCustomProviders(repoPath).catch(() => [])).filter((c) => c.error === undefined && c.name !== undefined).map((c) => c.name!);
  const providers = [...REGISTRY_PROVIDERS, ...customs];
  const { rows } = fallbackChainErrors(raw, { primary, providers });
  const chain = raw.length > FALLBACK_CHAIN_MAX ? [] : raw.filter((_, i) => rows[i] === undefined).map((e) => ({ provider: e.provider, ...(typeof e.model === 'string' && e.model !== '' ? { model: e.model } : {}) }));
  return { chain, source: chain.length === 0 ? (own !== undefined ? 'project' : 'none') : own !== undefined ? 'project' : 'team' };
}

/** `--fallback-provider` / `--fallback-model` values for a chain (a model slot may be empty; all-empty models are omitted). */
export function fallbackFlags(chain: readonly FallbackEntry[]): { fallbackProvider?: string; fallbackModel?: string } {
  if (chain.length === 0) return {};
  const models = chain.map((e) => e.model ?? '');
  return { fallbackProvider: chain.map((e) => e.provider).join(','), ...(models.some((m) => m !== '') ? { fallbackModel: models.join(',') } : {}) };
}
