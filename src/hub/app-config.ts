// Hub-side project/config logic (ported from the removed desktop Rust module).
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isModelOrPool, MAX_RUN_BUDGET_USD, type FallbackEntry } from '../wire.js';
import { assertStatePath, readStateFileNoSymlink, ensureStateDir, stateDir } from '../core/state-path.js';

/** The app's per-project config (`.taskcell/app.json`, spec §6). All optional; the CLI reads only `baseBranch`/`baseBranches`
 * (core/base-branch.ts); a hub-launched run also reads `verifyCmd`, `reviewProvider`, `budgetUsd`, `maxRepairIterations`, `escalateModel` and `plan` (sidecar/deps.ts) — the app
 * translates the rest into flags / a launch command. `.taskcell/*` is git-ignored by default, so a run in CI sees `baseBranch` only if the repo commits `.taskcell/app.json`. */
export interface AppConfig {
  source?: string;
  /** Per-project task source: github | github-project | gitlab | linear | hub. Unset = github. */
  taskSource?: string;
  /** Per-project run location: github-actions | gitlab-ci | watch | local. Unset = github-actions. */
  runLocation?: string;
  label?: string;
  /** The loop-v1 spec trigger label, shared by `watch` (when `--spec-label` is not given) and `stats`; unset = ready for spec. */
  specLabel?: string;
  /** Linear team key (e.g. `DEV`) — selects which team's issues the board lists. Linear-only;
   * GitHub/GitLab scope by repo + `label`. */
  team?: string;
  /** Per-project identity color (`#rrggbb`). When unset the app derives one from the repo path. */
  color?: string;
  provider?: string;
  reviewProvider?: string;
  /** Flow the Hub runs this project with (`--flow`); unset = the standard flow. */
  flow?: string;
  verifyCmd?: string;
  /** `--max-repair-iterations`: the gate repair loop-back cap; unset = 2. */
  maxRepairIterations?: number;
  /** `--escalate-model`: the model for the 2nd and later gate repairs; unset = the implementer's. */
  escalateModel?: string;
  /** `--plan`: run a planner stage first; a Custom flow overrides it. */
  plan?: boolean;
  /** `--spec-model`: the tech-spec stage's model, emitted on the `taskcell watch` command (src/cli/commands.ts); unset = haiku, or the provider's own. */
  specModel?: string;
  concurrency?: number;
  budgetUsd?: number;
  /** Stop starting tasks/stages at this % (1-100) of the provider's plan window; unset = no cap. */
  usageCapPct?: number;
  runCommand?: string;
  /** Doc-editor chat model (Subsystem 3), e.g. `claude-sonnet-5`. Non-secret; the API key is never
   * stored here (env only). Optional Anthropic-compatible base URL for a self-hosted proxy. */
  chatModel?: string;
  chatBaseUrl?: string;
  /** Default target branch for pull requests when a card names none; unset = `main`. */
  baseBranch?: string;
  /** Branches a card's `taskcell:base=` label may select besides `baseBranch` (core/base-branch.ts readAllowedBases). Unset = none. */
  baseBranches?: string[];
  /** Ordered providers/models a run moves to on a provider limit, after `provider` (the Engine). Absent = the team default; `[]` = none (src/hub/fallback-chain.ts). */
  fallbackChain?: FallbackEntry[];
  /** Opaque pass-through — deliberately `unknown`, NOT a typed array/shape. A typed field would
   * silently strip unknown entry keys on every settings save. Round-trip byte-for-byte. */
  customProviders?: unknown;
}

/** The project's chosen flow (`--flow` name), or undefined for the source default. A blank value counts as unset; an invalid name is passed on so the run fails with the flow error instead of falling back. */
export function configuredFlow(cfg: AppConfig): string | undefined {
  return typeof cfg.flow === 'string' && cfg.flow.trim() !== '' ? cfg.flow : undefined;
}

/** The app.json settings a hub-launched run uses (sidecar/deps.ts); each absent when unset or unusable. */
export interface RunAppSettings {
  verifyCmd?: string;
  reviewProvider?: string;
  /** From `budgetUsd`. */
  maxCostUsd?: number;
  maxRepairIterations?: number;
  escalateModel?: string;
  plan?: true;
}

/** Normalise the run settings: `verifyCmd` / `reviewProvider` count when a non-blank string (trimmed); `budgetUsd` when finite,
 * > 0 — clamped to MAX_RUN_BUDGET_USD (an over-the-ceiling value must not fail open to no cap); 0 is the editor's
 * placeholder, so it falls back to the pipeline's default cap. */
export function runAppSettings(cfg: AppConfig | null): RunAppSettings {
  if (cfg === null || typeof cfg !== 'object') return {};
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
  const verifyCmd = text(cfg.verifyCmd);
  const reviewProvider = text(cfg.reviewProvider);
  const budget = cfg.budgetUsd;
  const escalateModel = text(cfg.escalateModel);
  const repairs = Number(cfg.maxRepairIterations);
  return {
    ...(verifyCmd !== undefined ? { verifyCmd } : {}),
    ...(reviewProvider !== undefined ? { reviewProvider } : {}),
    ...(typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? { maxCostUsd: Math.min(budget, MAX_RUN_BUDGET_USD) } : {}),
    ...(Number.isInteger(repairs) && repairs >= 1 ? { maxRepairIterations: repairs } : {}),
    ...(escalateModel !== undefined && isModelOrPool(escalateModel) ? { escalateModel } : {}),
    ...(cfg.plan === true ? { plan: true as const } : {}),
  };
}

/** A configured label (app.json is raw JSON): a nonblank string, trimmed; anything else is unset. */
export function configuredLabel(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

function configPath(repoPath: string): string {
  return join(stateDir(repoPath), 'app.json');
}

/** Passive read: ANY failure (missing file, unparseable, directory, permission) collapses to `{}`
 * (all-defaults). Used by board/chat/projects consumers that must never block on a bad file. */
export async function readAppConfig(repoPath: string): Promise<AppConfig> {
  try {
    const raw = await readStateFileNoSymlink(repoPath, 'app.json');
    return JSON.parse(raw) as AppConfig;
  } catch {
    return {};
  }
}

/** Strict read (Settings' write-guard): a file that EXISTS but cannot be read/parsed is an error —
 * collapsing it to defaults would let a later Save silently replace the user's hand-edited file.
 * Genuine absence (ENOENT) still returns `{}`. Any other failure (parse error, EISDIR, EACCES,
 * any non-ENOENT error) throws an Error whose message starts with `.taskcell/app.json is unreadable: `. */
export async function readAppConfigStrict(repoPath: string): Promise<AppConfig> {
  let raw: string;
  try {
    raw = await readStateFileNoSymlink(repoPath, 'app.json');
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') {
      return {};
    }
    throw new Error(`.taskcell/app.json is unreadable: ${String(e)}`);
  }
  try {
    return JSON.parse(raw) as AppConfig;
  } catch (e) {
    throw new Error(`.taskcell/app.json is unreadable: ${String(e)}`);
  }
}

/** Create `.taskcell/` if needed and write the config as pretty JSON (2-space indent) to
 * `.taskcell/app.json`. Overwrite fully (not a merge) — write exactly the object passed in. */
export async function writeAppConfig(repoPath: string, cfg: AppConfig): Promise<void> {
  // A repo-committed `.taskcell` (or `app.json`) symlink must not redirect the write out of the checkout.
  await ensureStateDir(repoPath, stateDir(repoPath));
  await assertStatePath(repoPath, configPath(repoPath));
  await writeFile(configPath(repoPath), JSON.stringify(cfg, null, 2));
}
