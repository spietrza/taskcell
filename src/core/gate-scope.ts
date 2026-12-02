// Decides which app verifications the lighter `verify:gate` script must run for a set of changed paths.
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
  'pnpm-workspace.yaml',
  'scripts/gen-desktop-wire.ts',
  'scripts/verify-gate.ts',
  'src/core/gate-scope.ts',
];
// The desktop integration test boots `src/hub/server.js`, which transitively imports most of `src/`.
const DESKTOP = ['apps/desktop/', 'src/'];
const MOBILE = ['apps/mobile/'];

const touches = (changed: readonly string[], prefixes: readonly string[]): boolean =>
  changed.some((f) => prefixes.some((p) => f === p || (p.endsWith('/') && f.startsWith(p))));

export function gateScope(changed: readonly string[]): GateScope {
  const shared = touches(changed, SHARED);
  return { desktop: shared || touches(changed, DESKTOP), mobile: shared || touches(changed, MOBILE) };
}

export type Git = (args: readonly string[]) => Promise<{ exitCode: number; stdout: string }>;

const BASE_REFS = ['origin/main', 'main'];

/**
 * Files changed against the merge base with main (committed, staged, unstaged and untracked), or
 * undefined when no trustworthy base exists: shallow clone, no main ref, or any git failure.
 */
export async function changedFiles(git: Git): Promise<string[] | undefined> {
  try {
    const shallow = await git(['rev-parse', '--is-shallow-repository']);
    // A shallow history can yield a wrong merge base (or none), so the diff can't be trusted.
    if (shallow.exitCode !== 0 || shallow.stdout.trim() !== 'false') return undefined;
    for (const ref of BASE_REFS) {
      const base = await git(['merge-base', ref, 'HEAD']);
      if (base.exitCode !== 0) continue;
      // --no-renames: a file moved out of an app dir must still list its old path.
      const [diff, untracked] = await Promise.all([
        git(['diff', '--name-only', '--no-renames', base.stdout.trim()]),
        git(['ls-files', '--others', '--exclude-standard']),
      ]);
      if (diff.exitCode !== 0 || untracked.exitCode !== 0) return undefined;
      return `${diff.stdout}\n${untracked.stdout}`.split('\n').filter(Boolean);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Scope for the current checkout; fails open (both apps) whenever the diff can't be determined. */
export async function resolveGateScope(git: Git): Promise<GateScope> {
  const changed = await changedFiles(git);
  return changed ? gateScope(changed) : ALL;
}
