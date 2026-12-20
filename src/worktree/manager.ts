import { execa } from 'execa';
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { assertSafeBaseBranch } from '../core/base-branch.js';
import { assertStatePath, isUnderStateDir, stateDir } from '../core/state-path.js';
import { WorktreeError } from '../core/errors.js';
import { hostGitArgs } from './host-git.js';

/** Largest changed file `outgoingDiff` will print; above this the diff would exceed execa's buffer. */
export const MAX_DIFF_FILE_BYTES = 50_000_000;

export interface Worktree {
  path: string;
  branch: string;
}

/**
 * Branch prefix for every Taskcell run. Conventional-Branch compliant (`<type>/<description>`, lowercase,
 * hyphens): the type is `chore` and `taskcell-` marks the namespace so `gc` reaps only Taskcell branches,
 * not humans' `chore/*`.
 */
export const TASKCELL_BRANCH_PREFIX = 'chore/taskcell-';

/** Prefix of runs minted before the rename; branches and open PRs under it are still recognised. */
export const LEGACY_BRANCH_PREFIX = 'chore/vanguard-';

/** Prefix new branches are minted under. Both prefixes are recognised everywhere (`--reuse`, gc, the approver). */
export const MINT_BRANCH_PREFIX = TASKCELL_BRANCH_PREFIX;

/** Both factory prefixes, new first. */
export const FACTORY_BRANCH_PREFIXES: readonly string[] = [TASKCELL_BRANCH_PREFIX, LEGACY_BRANCH_PREFIX];

/** True for a branch minted by the factory, under the current or the pre-rename prefix. */
export function isFactoryBranch(branch: string | null | undefined): boolean {
  return typeof branch === 'string' && FACTORY_BRANCH_PREFIXES.some((p) => branch.startsWith(p));
}

export interface CreateOptions {
  /** Reuse an existing <prefix><id>-* branch instead of minting a new run id. */
  reuse?: boolean;
  /** Override the branch prefix (default MINT_BRANCH_PREFIX). White-label mode uses e.g. `feat/`. */
  branchPrefix?: string;
  /** Override the branch/path id (default taskId). White-label mode uses the bare issue number. */
  branchId?: string;
}

/** Short, unique-per-run id so re-running the same task never collides on an existing branch/path. */
const defaultRunId = (): string => randomUUID().slice(0, 8);

function parseWorktreeList(output: string): Array<{ path: string; branch: string }> {
  const result: Array<{ path: string; branch: string }> = [];
  let cur: { path?: string; branch?: string } = {};
  for (const line of output.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice('worktree '.length) };
    } else if (line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length);
    } else if (line === '' && cur.path && cur.branch) {
      result.push({ path: cur.path, branch: cur.branch });
      cur = {};
    }
  }
  if (cur.path && cur.branch) result.push({ path: cur.path, branch: cur.branch });
  return result;
}

export class WorktreeManager {
  constructor(
    private readonly repoPath: string,
    private readonly baseDir: string = join(stateDir(repoPath), 'worktrees'),
    private readonly newRunId: () => string = defaultRunId,
  ) {}

  async create(taskId: string, baseBranch: string = 'main', opts: CreateOptions = {}): Promise<Worktree> {
    assertSafeBaseBranch(baseBranch);
    const prefix = opts.branchPrefix ?? MINT_BRANCH_PREFIX;
    const id = opts.branchId ?? taskId;
    if (opts.reuse) {
      const existing = await this.findExistingBranch(id, prefix);
      if (existing) return existing;
      // A factory prefix also reuses a branch minted under the other one, whichever is minted now.
      for (const other of FACTORY_BRANCH_PREFIXES.includes(prefix) ? FACTORY_BRANCH_PREFIXES.filter((p) => p !== prefix) : []) {
        const found = await this.findExistingBranch(id, other);
        if (found) return found;
      }
    }
    // Append a unique run id: disposeContext removes the worktree but not the branch, and a prior
    // run also leaves a remote branch, so reusing `<prefix><id>` collides on re-run.
    const name = `${id}-${this.newRunId()}`;
    const branch = `${prefix}${name}`;
    const path = join(this.baseDir, name);
    await this.assertInsideCheckout(path);
    try {
      await execa('git', hostGitArgs(['worktree', 'add', '-b', branch, path, baseBranch]), { cwd: this.repoPath });
      return { path, branch };
    } catch (cause) {
      throw new WorktreeError(`Failed to create worktree for ${taskId}`, { cause });
    }
  }

  /** The default baseDir is under `.taskcell`: a repo-committed symlink there must not place the
   * worktree (and every later copy-back write into it) outside the checkout. */
  private async assertInsideCheckout(path: string): Promise<void> {
    if (!isUnderStateDir(this.repoPath, path)) return; // a caller-chosen baseDir elsewhere
    try {
      await assertStatePath(this.repoPath, path);
    } catch (cause) {
      throw new WorktreeError(`Refusing to create worktree at ${path}`, { cause });
    }
  }

  private async findExistingBranch(id: string, prefix: string = MINT_BRANCH_PREFIX): Promise<Worktree | null> {
    let branchOut: string;
    let wtOut: string;
    try {
      [{ stdout: branchOut }, { stdout: wtOut }] = await Promise.all([
        execa('git', ['branch', '--list', `${prefix}${id}-*`], { cwd: this.repoPath }),
        execa('git', ['worktree', 'list', '--porcelain'], { cwd: this.repoPath }),
      ]);
    } catch (cause) {
      throw new WorktreeError(`Failed to query git state for ${id}`, { cause });
    }
    const branch = branchOut
      .split('\n')
      .map(b => b.trim().replace(/^[*+] /, ''))
      .find(Boolean);
    if (!branch) return null;

    // Use create()'s own path form: git reports a symlink-resolved path (e.g. /private/var on macOS),
    // which would not string-equal the join(baseDir, name) that create() returns.
    const name = branch.slice(prefix.length);
    const path = join(this.baseDir, name);

    // If a live worktree already uses this branch, reuse it.
    const live = parseWorktreeList(wtOut).find((w) => w.branch === `refs/heads/${branch}`);
    if (live) return { path, branch };

    // Branch exists but its worktree was removed — recreate the worktree on the existing branch.
    await this.assertInsideCheckout(path);
    try {
      await execa('git', hostGitArgs(['worktree', 'add', path, branch]), { cwd: this.repoPath });
      return { path, branch };
    } catch (cause) {
      throw new WorktreeError(`Failed to reuse worktree for ${id}`, { cause });
    }
  }

  async isDirty(worktreePath: string): Promise<boolean> {
    try {
      const { stdout } = await execa('git', hostGitArgs(['status', '--porcelain']), { cwd: worktreePath });
      return stdout.trim() !== '';
    } catch (cause) {
      throw new WorktreeError(`Failed to check worktree status ${worktreePath}`, { cause });
    }
  }

  async diff(worktreePath: string): Promise<string> {
    try {
      // -N (intent-to-add) so brand-new untracked files appear in `git diff HEAD`.
      await execa('git', hostGitArgs(['add', '-A', '-N']), { cwd: worktreePath });
      const { stdout } = await execa('git', hostGitArgs(['diff', 'HEAD']), { cwd: worktreePath });
      return stdout;
    } catch (cause) {
      throw new WorktreeError(`Failed to get worktree diff ${worktreePath}`, { cause });
    }
  }

  /**
   * The diff the secret gate scans: every file rendered as text, so no `.gitattributes` entry
   * (`-diff`, `binary`), textconv filter or external diff driver can hide content that `git add -A`
   * would still commit. `--text` also overrides git's own NUL-byte binary detection. Kept apart from
   * diff() so prompts, previews and run records keep their usual rendering.
   * `sinceBase`: diff from the merge-base with that ref instead of HEAD (every commit on the branch
   * plus the worktree); falls back to HEAD when the ref cannot be resolved.
   */
  async outgoingDiff(worktreePath: string, sinceBase?: string): Promise<string> {
    try {
      await execa('git', ['add', '-A', '-N'], { cwd: worktreePath });
      const from = sinceBase === undefined
        ? 'HEAD'
        : (await execa('git', hostGitArgs(['merge-base', sinceBase, 'HEAD']), { cwd: worktreePath, reject: false })).stdout.trim() || 'HEAD';
      // `--text` prints binaries in full, so one huge file blows execa's buffer with an opaque error.
      // lstat: git diffs a symlink's link text, not its target.
      // Refuse it by name instead of skipping it: the secret scan must see every changed file.
      // --numstat, not --name-only: a mode-only change or an exact rename (0 added, 0 deleted) renders as a small
      // patch at any file size. Renames stay on, as in the rendered diff below.
      // latin1 decodes every byte 1:1, so a non-UTF-8 path survives intact and can be turned back into bytes.
      const diffOut = async (...mode: string[]): Promise<string[]> => (await execa(
        'git',
        ['-c', 'core.attributesFile=/dev/null', 'diff', from, ...mode, '--no-textconv', '--no-ext-diff', '-z'],
        { cwd: worktreePath, encoding: 'latin1' },
      )).stdout.split('\0');
      // Base-side blob id per new path, from the raw records ":mode mode oldOid newOid status", then the path(s).
      const baseOid = new Map<string, string>();
      const rawFields = await diffOut('--raw', '--no-abbrev');
      for (let i = 0; i < rawFields.length; i += 1) {
        const m = /^:\d+ \d+ ([0-9a-f]+) [0-9a-f]+ ([A-Z])/.exec(rawFields[i]!);
        if (m === null) continue;
        const renamed = m[2] === 'R' || m[2] === 'C';
        if (renamed) i += 1;
        baseOid.set(rawFields[++i]!, m[1]!);
      }
      const contentChanged: string[] = [];
      const fields = await diffOut('--numstat');
      for (let i = 0; i < fields.length; i += 1) {
        const m = /^([^\t]*)\t([^\t]*)\t(.*)$/s.exec(fields[i]!);
        if (m === null) continue;
        // -z rename: "added\tdeleted\t" then the old and new paths as their own fields.
        const path = m[3] === '' ? fields[(i += 2)]! : m[3]!;
        if (!(m[1] === '0' && m[2] === '0')) contentChanged.push(path);
      }
      const name = (path: string): string => Buffer.from(path, 'latin1').toString();
      for (const path of contentChanged) {
        const size = await lstat(Buffer.concat([Buffer.from(`${worktreePath}/`), Buffer.from(path, 'latin1')])).then((s) => s.size, () => 0);
        if (size > MAX_DIFF_FILE_BYTES) {
          throw new WorktreeError(`Changed file ${name(path)} is ${Math.round(size / 1e6)} MB, over the ${MAX_DIFF_FILE_BYTES / 1e6} MB limit; remove it (e.g. a core dump) or add it to .gitignore`);
        }
      }
      // A deleted, shrunk or replaced file renders its whole base blob as removed lines: one batched size lookup by blob id.
      const oids = contentChanged.map((path) => baseOid.get(path)).filter((oid): oid is string => oid !== undefined && !/^0+$/.test(oid));
      if (oids.length > 0) {
        const { stdout: sizes } = await execa('git', ['cat-file', '--batch-check=%(objectsize) %(rest)'], { cwd: worktreePath, input: oids.map((oid) => `${oid} ${oid}\n`).join('') });
        const paths = contentChanged.filter((path) => { const oid = baseOid.get(path); return oid !== undefined && !/^0+$/.test(oid); });
        sizes.split('\n').forEach((line, i) => {
          const size = Number(line.split(' ')[0]) || 0;
          if (size > MAX_DIFF_FILE_BYTES) {
            throw new WorktreeError(`Base file ${name(paths[i]!)} is ${Math.round(size / 1e6)} MB, over the ${MAX_DIFF_FILE_BYTES / 1e6} MB limit; the removed content would overflow the diff`);
          }
        });
      }
      const { stdout } = await execa(
        'git',
        ['-c', 'core.attributesFile=/dev/null', 'diff', from, '--text', '--no-textconv', '--no-ext-diff', '--no-color'],
        { cwd: worktreePath },
      );
      return stdout;
    } catch (cause) {
      if (cause instanceof WorktreeError) throw cause;
      throw new WorktreeError(`Failed to get outgoing diff ${worktreePath}`, { cause });
    }
  }

  /**
   * Paths the worktree changes against HEAD, new files included and both sides of a rename listed.
   * NUL-separated, so no quoting, and unaffected by diff prefix or rename settings in the user's config.
   */
  async changedPaths(worktreePath: string): Promise<string[]> {
    try {
      await execa('git', hostGitArgs(['add', '-A', '-N']), { cwd: worktreePath });
      const { stdout } = await execa('git', hostGitArgs(['diff', 'HEAD', '--name-only', '--no-renames', '-z']), { cwd: worktreePath });
      return stdout.split('\0').filter((path) => path !== '');
    } catch (cause) {
      throw new WorktreeError(`Failed to list worktree changes ${worktreePath}`, { cause });
    }
  }

  /**
   * Commit messages in `<baseRef>..HEAD`, for the commit-message closing-keyword scan (a rebase
   * merge closes an issue per commit message, regardless of the PR body). Best-effort: returns []
   * (never throws) when `baseRef` can't be resolved locally.
   */
  async commitMessages(worktreePath: string, baseRef: string): Promise<string[]> {
    try {
      const { stdout } = await execa('git', hostGitArgs(['log', `${baseRef}..HEAD`, '--format=%B%x00']), { cwd: worktreePath });
      return stdout
        .split('\0')
        .map((m) => m.trim())
        .filter((m) => m !== '');
    } catch {
      return [];
    }
  }

  async remove(worktreePath: string, force: boolean = false): Promise<void> {
    try {
      await execa('git', ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath], { cwd: this.repoPath });
    } catch (cause) {
      throw new WorktreeError(`Failed to remove worktree ${worktreePath}`, { cause });
    }
  }
}
