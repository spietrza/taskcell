// Decides which app verifications the lighter `verify:gate` script must run for a set of changed paths.
import { execa } from 'execa';
import { hostGitArgs } from '../worktree/host-git.js';

/** Env var the host sets for a sandbox gate: a JSON array of the changed paths (the sandbox's own .git cannot tell). */
export const GATE_CHANGED_FILES_ENV = 'TASKCELL_GATE_CHANGED_FILES';
// An env value past this would risk the exec's argument limit: leave it unset (both apps run).
const MAX_ENV_BYTES = 100_000;
export interface GateScope {
  desktop: boolean;
  mobile: boolean;
}

const ALL: GateScope = { desktop: true, mobile: true };

// Paths both apps depend on: the shared client package, the workspace manifests, the wire generator
// (its output is the `packages/hub-client` wire both import) and the gate itself.
const SHARED = [
  'packages/',
  'package.json',
  'pnpm-lock.yaml',
  'scripts/gen-desktop-wire.ts',
  'scripts/verify-gate.ts',
  'src/core/gate-scope.ts',
];
// Root toolchain config (tsconfig, vitest, eslint, npm/pnpm/node settings) changes how both apps build and test.
const ROOT_CONFIG = /^(tsconfig[^/]*\.json|vitest\.[^/]*|eslint\.config\.[^/]*|\.npmrc|\.nvmrc|\.node-version|\.tool-versions|\.pnpmfile\.cjs|pnpm-workspace\.yaml)$/;
// Unsure -> include: when a new cross-dependency appears (another shared root, a new root config), add it above.
// The desktop integration test boots `src/hub/server.js`, which transitively imports most of `src/`.
const DESKTOP = ['apps/desktop/', 'src/'];
const MOBILE = ['apps/mobile/'];

const touches = (changed: readonly string[], prefixes: readonly string[]): boolean =>
  changed.some((f) => prefixes.some((p) => f === p || (p.endsWith('/') && f.startsWith(p))));

export function gateScope(changed: readonly string[]): GateScope {
  const shared = touches(changed, SHARED) || changed.some((f) => ROOT_CONFIG.test(f));
  return { desktop: shared || touches(changed, DESKTOP), mobile: shared || touches(changed, MOBILE) };
}

export type Git = (args: readonly string[]) => Promise<{ exitCode: number; stdout: string }>;

// Only origin/main: a sandbox re-seeds .git as one baseline commit with no remote, where a local `main` would equal HEAD and hide commits.
const BASE_REFS = ['origin/main'];

/**
 * Files changed against the merge base with main (committed, staged, unstaged and untracked), or
 * undefined when no trustworthy base exists: shallow clone, no main ref, or any git failure.
 */
export async function changedFiles(git: Git, baseRefs: readonly string[] = BASE_REFS): Promise<string[] | undefined> {
  try {
    const shallow = await git(['rev-parse', '--is-shallow-repository']);
    // A shallow history can yield a wrong merge base (or none), so the diff can't be trusted.
    if (shallow.exitCode !== 0 || shallow.stdout.trim() !== 'false') return undefined;
    for (const ref of baseRefs) {
      const base = await git(['merge-base', ref, 'HEAD']);
      if (base.exitCode !== 0) continue;
      // --no-renames: a moved file lists both its old and new path. -z: git would otherwise quote non-ASCII names.
      const [diff, untracked] = await Promise.all([
        git(['diff', '--name-only', '--no-renames', '-z', base.stdout.trim()]),
        git(['ls-files', '--others', '--exclude-standard', '-z']),
      ]);
      if (diff.exitCode !== 0 || untracked.exitCode !== 0) return undefined;
      return `${diff.stdout}\0${untracked.stdout}`.split('\0').filter(Boolean);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** The host's changed-file list for a worktree, as the env a sandbox gate reads; `{}` (both apps) when it is unknown, empty or too big. */
export async function gateChangedFilesEnv(worktreePath: string, baseBranch: string): Promise<Record<string, string>> {
  const files = await changedFiles(async (args) => {
    const r = await execa('git', hostGitArgs(args), { cwd: worktreePath, reject: false });
    return { exitCode: r.exitCode ?? 1, stdout: r.stdout };
  }, [`origin/${baseBranch}`]);
  if (files === undefined || files.length === 0) return {};
  const value = JSON.stringify(files);
  return Buffer.byteLength(value) > MAX_ENV_BYTES ? {} : { [GATE_CHANGED_FILES_ENV]: value };
}

/** The host-provided list: undefined when unset, null when set but empty or unreadable. */
function hostChangedFiles(raw: string | undefined): string[] | null | undefined {
  if (raw === undefined) return undefined;
  try {
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) && list.length > 0 && list.every((f) => typeof f === 'string' && f !== '') ? (list as string[]) : null;
  } catch {
    return null;
  }
}

/**
 * Scope for the current checkout. The host's list (`raw`, from GATE_CHANGED_FILES_ENV) wins; without it
 * the checkout's own git decides. Fails open (both apps) whenever the diff can't be determined.
 */
export async function resolveGateScope(git: Git, raw?: string): Promise<GateScope> {
  const host = hostChangedFiles(raw);
  if (host === null) return ALL;
  const changed = host ?? await changedFiles(git);
  return changed ? gateScope(changed) : ALL;
}
