import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, lstat, open, readdir, readFile, readlink, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { RULE_PATH } from '../context/instruction-files.js';
import { SandboxError } from '../core/errors.js';
import type { IsolatedSandboxProvider } from './provider.js';

/**
 * One path policy drives everything that leaves the sandbox: the copy-back ceiling (what `find`
 * prunes before anything is copied), the `copyFileOut` tar excludes (what the sandbox never streams
 * out at all), and the host-side filter that decides what lands in the worktree. Each rule is a
 * single line; a skip that needs adding goes here and nowhere else.
 *
 * `name`: a bare directory/file name, matched at any depth by GNU/busybox `find -prune` and `tar
 * --exclude` alike (as a case-folding glob when `ignoreCase` is set — see `prunedPatterns`), so the
 * entry is pruned at the *source* — it never reaches staging. Omit it for a
 * skip that can only be recognised by path shape (e.g. nested CI YAML under `.gitlab/`), which can
 * only be filtered host-side, after it has already been staged.
 *
 * Every rule drops silently except CI_CONFIG_RULE, whose matches are tracked and diffed against the
 * worktree — see `exportWorkspace`'s `dropped` result — and the `.git` rule's case variants (`.GIT`,
 * `.Git/`), which are reported in `gitCaseVariants`.
 */
export interface PathSkipRule {
  readonly name?: string;
  /** Match `name` case-insensitively at the source (glob classes), for names a case-insensitive host would alias. */
  readonly ignoreCase?: boolean;
  readonly match: { test(path: string): boolean };
}

const CI_CONFIG_RE = /(^|[\\/])\.github[\\/]workflows([\\/]|$)|(^|[\\/])\.github[\\/]actions([\\/]|$)|(^|[\\/])\.gitlab-ci\.yml$|^\.(?:taskcell|vanguard)[\\/].*\.[cm]?[jt]sx?$|^\.(?:taskcell|vanguard)[\\/]flows([\\/]|$)/i;
const GITLAB_DIR_RE = /(^|[\\/])\.gitlab[\\/]/i;
const YAML_EXT_RE = /\.ya?ml$/i;

/**
 * Any .yml/.yaml under `.gitlab/` at any depth. Two linear scans instead of one
 * `\.gitlab[\\/].*\.ya?ml$` regex, which retries `.*` from every `/.gitlab/` in the path (quadratic).
 */
function isGitlabYaml(path: string): boolean {
  const m = GITLAB_DIR_RE.exec(path);
  return m !== null && YAML_EXT_RE.test(path.slice(m.index + m[0].length));
}

/**
 * Hard security boundary (see CLAUDE.md): an agent must never be able to write CI config that gets
 * committed and pushed. Case-insensitive, so nothing slips past on a case-insensitive filesystem or
 * via a crafted name. Also covers any JS/TS under `.taskcell/` (a flow `ref` target is `import()`ed
 * into the controller process with its tokens) and the repo's flows (`.taskcell/flows/`: a factory run must
 * not rewrite the flow that governs later runs — see docs/flows.md). The one rule whose drops are
 * reported rather than silent, and the one `isCiConfigPath` answers for the final-diff backstop.
 */
export const CI_CONFIG_RULE: PathSkipRule = {
  match: { test: (path: string): boolean => CI_CONFIG_RE.test(path) || isGitlabYaml(path) },
};

const NTFS_SHORT_GIT_RE = /^git~\d+$/i;
// Code points HFS+ ignores when comparing names (git's next_hfs_char): U+200C-200F, U+202A-202E, U+206A-206F, U+FEFF.
const HFS_IGNORABLE_RE = /[‌-‏‪-‮⁪-⁯﻿]/g;

function isDotGitAlias(name: string): boolean {
  return NTFS_SHORT_GIT_RE.test(name) || name.replace(HFS_IGNORABLE_RE, '').toLowerCase() === '.git';
}

export const PATH_POLICY: readonly PathSkipRule[] = [
  // A linked worktree's .git is a file pointer; copying it corrupts the worktree.
  // Case-insensitive: `.GIT` would replace the pointer on a case-insensitive host filesystem.
  { name: '.git', ignoreCase: true, match: /(^|[\\/])\.git([\\/]|$)/i },
  // Host-filesystem aliases of `.git`, as git's is_ntfs_dotgit / is_hfs_dotgit: NTFS 8.3 short name
  // `GIT~1`, and HFS+ names with ignorable code points (`.g<ZWNJ>it`). Host-side only: no glob can express them.
  { match: { test: (path: string): boolean => path.split(/[\\/]/).some(isDotGitAlias) } },
  // Gitignored, huge, and its .bin symlinks make fs.cp throw EINVAL.
  { name: 'node_modules', match: /(^|[\\/])node_modules([\\/]|$)/ },
  // Under a read-only rootfs /workspace is its own tmpfs, so pnpm puts its content store at the
  // mount root, /workspace/.pnpm-store — the whole store would otherwise land in the PR.
  { name: '.pnpm-store', match: /(^|[\\/])\.pnpm-store([\\/]|$)/ },
  // Plugin-installed symlinks pointing at absolute paths inside the sandbox — copying them yields
  // dangling symlinks that make fs.cp throw ENOENT via stat.
  { match: /(^|[\\/])\.claude[\\/]skills([\\/]|$)/ },
  // Injected .mdc skill rules — load-bearing exclusion, these must not land in PRs.
  { match: /(^|[\\/])\.cursor[\\/]rules([\\/]|$)/ },
  // Skill bodies copied in as pointer targets for codex/cursor providers.
  { match: /(^|[\\/])\.(?:taskcell|vanguard)[\\/]skills([\\/]|$)/ },
  CI_CONFIG_RULE,
];

/** A `.github` or `.gitlab` entry that is not a real directory (symlink or file) could stand in for the
 * directory and point at CI files kept elsewhere. A symlink inside one of those directories could do
 * the same for a subdirectory. Checked only for CI_CONFIG_RULE: this is specifically about
 * impersonating a CI config directory, not a generic skip. */
const CI_DIR_NAME = /(^|[\\/])\.git(hub|lab)$/i;
const IN_CI_DIR = /(^|[\\/])\.git(hub|lab)[\\/]/i;
/** The repo's state dir or anything in it: a symlink there could point a flow `ref` (or one of its
 * imports) at factory-writable code outside the state dir, so it is held like CI config (docs/flows.md). */
const STATE_DIR_OR_IN = /^\.(?:taskcell|vanguard)(?:[\\/]|$)/i;

async function standsInForCiDir(stagingRoot: string, rel: string): Promise<boolean> {
  const isCiDirItself = CI_DIR_NAME.test(rel);
  if (isCiDirItself || IN_CI_DIR.test(rel)) {
    const info = await lstat(join(stagingRoot, rel));
    return isCiDirItself ? !info.isDirectory() : info.isSymbolicLink();
  }
  if (!STATE_DIR_OR_IN.test(rel)) return false;
  // An absent state-dir path is not a symlink; only the CI-dir checks keep failing on a missing entry.
  return (await lstat(join(stagingRoot, rel)).catch(() => undefined))?.isSymbolicLink() === true;
}

/** Which policy rule (if any) drops `rel`. `rel` is relative to `stagingRoot`, forward or back slash. */
export async function classifyPath(stagingRoot: string, rel: string): Promise<PathSkipRule | undefined> {
  if (CI_CONFIG_RULE.match.test(rel) || (await standsInForCiDir(stagingRoot, rel))) return CI_CONFIG_RULE;
  return PATH_POLICY.find((rule) => rule.match.test(rel));
}

/** The rules' bare names as written (`.git`, not its case variants), for messages. What is actually
 * pruned at the source, case variants included, is `prunedPatterns()`. */
export function prunedNames(): string[] {
  return PATH_POLICY.flatMap((rule) => (rule.name !== undefined ? [rule.name] : []));
}

/** `prunedNames()` as globs for `find -name` / `tar --exclude`: `ignoreCase` names become `.[gG][iI][tT]`. */
export function prunedPatterns(): string[] {
  const caseFold = (name: string): string => name.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
  return PATH_POLICY.flatMap(({ name, ignoreCase }) => (name === undefined ? [] : [ignoreCase === true ? caseFold(name) : name]));
}

/** The `find`+`awk` ceiling measurement, with every `prunedPatterns()` glob pruned — the same globs copyFileOut excludes. */
export function ceilingFindCommand(workdir: string): string {
  const prune = prunedPatterns()
    .map((name) => `-name '${name}'`)
    .join(' -o ');
  return `find ${workdir} \\( ${prune} \\) -prune -o -type f -printf '%s\\n' | awk '{n++; s+=$1} END {printf "%d %d\\n", n, s}'`;
}

// ponytail: copy-back ceiling of 2 GiB / 200,000 files (pruned names not counted). Far above any real
// change; it exists so a sandbox cannot fill the host disk through staging and the worktree.
export const COPY_BACK_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const COPY_BACK_MAX_FILES = 200_000;
// The stream cap counts tar bytes: up to ~1 KiB of header and padding per member on top of the file
// bytes the ceiling measured, so a workspace that passes the ceiling never trips the stream cap.
const STREAM_OVERHEAD_PER_FILE_BYTES = 1024;

function copyBackCeilingError(maxBytes: number, maxFiles: number): SandboxError {
  return new SandboxError(
    `copy-back: sandbox workspace exceeds the copy-back ceiling (${maxFiles} files / ${Math.round(maxBytes / 1024 / 1024)} MiB, ${prunedNames().join('/')} excluded); the run stops and nothing is committed — remove build output or large generated files from the workspace`,
  );
}

/**
 * First check, before anything leaves the sandbox: count files and bytes under the workspace (pruned
 * names skipped) and refuse when over the ceiling. Output that does not parse (an image without GNU
 * find) skips this check; the staging-to-worktree budget below still applies.
 */
export async function assertWorkspaceWithinCeiling(
  sandbox: Pick<IsolatedSandboxProvider, 'exec'>,
  workdir: string,
  maxBytes = COPY_BACK_MAX_BYTES,
  maxFiles = COPY_BACK_MAX_FILES,
): Promise<void> {
  const res = await sandbox.exec(ceilingFindCommand(workdir));
  const m = /^(\d+) (\d+)\s*$/.exec(res.stdout);
  if (res.exitCode !== 0 || m === null) return;
  if (Number(m[1]) > maxFiles || Number(m[2]) > maxBytes) throw copyBackCeilingError(maxBytes, maxFiles);
}

/**
 * Second check: a running total over the entries copy-back syncs into the worktree; throws a SandboxError
 * as soon as the total size or file count passes the ceiling. Directories count toward neither. A throw
 * mid-copy leaves the worktree partly written, but the error ends the run before anything is committed.
 */
export function copyBackBudget(maxBytes = COPY_BACK_MAX_BYTES, maxFiles = COPY_BACK_MAX_FILES): (entry: { isDirectory: () => boolean; size: number }) => void {
  let bytes = 0;
  let files = 0;
  return (entry) => {
    if (entry.isDirectory()) return;
    bytes += entry.size;
    files += 1;
    if (bytes > maxBytes || files > maxFiles) throw copyBackCeilingError(maxBytes, maxFiles);
  };
}

/** Larger dropped files are reported as changed unread: CI YAML is small, and the sandbox chose the size. */
const MAX_COMPARED_BYTES = 4 * 1024 * 1024;

/**
 * Collect the files under a dropped CI config path whose sandbox copy is new or differs from the
 * worktree. Unchanged files are dropped on every copy-back; only these mean the agent's work is
 * missing from the diff. A file the agent deleted is not in staging, so it is not reported — except
 * a deleted CI config path, which `syncDeletions` adds to `dropped` and the failed lstat here reports.
 * The walk is sequential: the sandbox chose how many files there are, and a parallel walk can run out
 * of file descriptors.
 */
async function collectChangedFiles(staging: string, worktree: string, rel: string, changed: string[]): Promise<void> {
  const src = join(staging, rel);
  const dest = join(worktree, rel);
  const info = await lstat(src);
  if (info.isDirectory()) {
    for (const name of await readdir(src)) await collectChangedFiles(staging, worktree, join(rel, name), changed);
    return;
  }
  // Compare a symlink by its target and never read through it: the sandbox chose where it points.
  if (info.isSymbolicLink()) {
    if ((await readlink(src)) !== (await readlink(dest).catch(() => undefined))) changed.push(rel);
    return;
  }
  if (!info.isFile() || !(await sameFileContent(src, dest))) changed.push(rel);
}

/** Opened without following a link, and without blocking should a FIFO have replaced the file. */
const COMPARE_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** Size and content are both read through one handle per file, so what is checked is what is read
 * (no lstat-then-readFile race). A missing or non-regular `dest` counts as different. */
async function sameFileContent(src: string, dest: string): Promise<boolean> {
  const a = await open(src, COMPARE_OPEN_FLAGS);
  try {
    const b = await open(dest, COMPARE_OPEN_FLAGS).catch(() => undefined);
    if (b === undefined) return false;
    try {
      const [sa, sb] = await Promise.all([a.stat(), b.stat()]);
      if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size || sa.size > MAX_COMPARED_BYTES) return false;
      const [ca, cb] = await Promise.all([a.readFile(), b.readFile()]);
      return ca.equals(cb);
    } finally {
      await b.close();
    }
  } finally {
    await a.close();
  }
}

export interface CopyBackReport {
  /** CI config paths (see CI_CONFIG_RULE) whose sandbox copy is new or differs from what was already
   * in the worktree — dropped, but worth a human's attention. What synced is the worktree itself. */
  dropped: string[];
  /** Rule files (RULE_PATH) dropped because `dropRuleFiles` was set, limited like `dropped` to ones that differ. Empty otherwise. */
  droppedRules: string[];
  /** Deletion paths the sandbox listed that were not relative paths inside the worktree — ignored. */
  ignoredDeletions: string[];
  /** Why the deletion sync did not run (no baseline commit, or the listing failed); absent when it ran. */
  deletionsSkipped?: string;
  /** Case variants of `.git` (`.GIT`, `sub/.Git`) in the sandbox workspace — never synced back: on a
   * case-insensitive host they would replace the worktree's own `.git`. */
  gitCaseVariants: string[];
}

export interface ExportWorkspaceOptions {
  maxBytes?: number;
  maxFiles?: number;
  /** Drop rule files (RULE_PATH) too, reporting them in `droppedRules` (gate-config.json `ruleFiles: "drop"`). */
  dropRuleFiles?: boolean;
  /** Rule files the factory itself put in the sandbox (path -> git blob hash, e.g. injected `.cursor/rules/<id>.mdc`): not reported in `droppedRules` while unchanged. */
  provisionedRules?: ReadonlyMap<string, string>;
}

/** Exit code of DELETED_FILES_COMMAND when the sandbox has no "vanguard baseline" commit. */
const NO_BASELINE_EXIT = 3;

/** Lists, NUL-separated, the baseline files (`seedSandboxGit`'s root commit) that no longer exist in
 * the sandbox workspace. `--no-renames`: a renamed file's old path must still be listed as deleted. */
const DELETED_FILES_COMMAND =
  `git rev-list --max-parents=0 HEAD | tail -n 1 | { read -r base && [ "$(git log -1 --format=%s "$base")" = 'vanguard baseline' ] || exit ${NO_BASELINE_EXIT}; git diff --no-renames --name-only -z --diff-filter=D "$base"; }`;

/** Remove the empty directories left above a deleted file, so a directory the agent replaced with a
 * file does not block the copy. Stops at the first non-empty one (or the worktree root). */
async function pruneEmptyParents(root: string, abs: string): Promise<void> {
  for (let dir = dirname(abs); dir !== root; dir = dirname(dir)) {
    try {
      await rmdir(dir);
    } catch {
      return;
    }
  }
}

/**
 * Apply the sandbox's file deletions to the worktree, before the copy so a file that became a
 * directory (or the reverse) does not abort it. The list comes from the sandbox, so it is untrusted:
 * only relative paths that stay inside the worktree are removed, never `.git`, and never a path the
 * policy drops (CI config is added to `dropped`, pruned names are left alone).
 */
async function syncDeletions(
  sandbox: Pick<IsolatedSandboxProvider, 'exec'>,
  workdir: string,
  stagingDir: string,
  worktreePath: string,
  dropped: string[],
  droppedRules?: string[],
): Promise<Pick<CopyBackReport, 'ignoredDeletions' | 'deletionsSkipped'>> {
  const ignoredDeletions: string[] = [];
  const res = await sandbox.exec(`cd ${workdir} && ${DELETED_FILES_COMMAND}`).catch((err: unknown) => ({ exitCode: -1, stdout: '', stderr: String(err) }));
  if (res.exitCode !== 0) {
    const reason = res.exitCode === NO_BASELINE_EXIT ? 'sandbox baseline commit not found' : `listing deleted files failed (${res.exitCode}): ${res.stderr.trim()}`;
    return { ignoredDeletions, deletionsSkipped: reason };
  }
  const root = await realpath(worktreePath);
  for (const rel of res.stdout.split('\0').filter((p) => p !== '')) {
    const segments = rel.split(/[\\/]/);
    // `.git` case-insensitively: a case-insensitive host filesystem would resolve `.GIT` to it.
    if (isAbsolute(rel) || segments.includes('..') || segments.some((s) => s.toLowerCase() === '.git')) {
      ignoredDeletions.push(rel);
      continue;
    }
    const abs = join(root, rel);
    // A parent that is gone means the file is already gone; one that resolves elsewhere is a symlink escape.
    const realParent = await realpath(dirname(abs)).catch(() => undefined);
    if (realParent === undefined) continue;
    if (realParent !== root && !realParent.startsWith(root + sep)) {
      ignoredDeletions.push(rel);
      continue;
    }
    if (isCiConfigPath(rel)) {
      dropped.push(rel);
      continue;
    }
    if (droppedRules !== undefined && RULE_PATH.test(rel)) {
      droppedRules.push(rel);
      continue;
    }
    // The file is gone from staging, so a stand-in lstat there can fail: treat that as no rule.
    if ((await classifyPath(stagingDir, rel).catch(() => undefined)) !== undefined) continue;
    await rm(abs, { force: true });
    await pruneEmptyParents(root, abs);
  }
  return { ignoredDeletions };
}

/** True for a case variant of `.git` other than `.git` itself. */
const isGitCaseVariant = (name: string): boolean => name !== '.git' && name.toLowerCase() === '.git';

/** Lists, NUL-separated, every `.git` case variant in the workspace other than `.git` itself, without
 * descending into `.git` or a variant. */
const GIT_CASE_VARIANTS_COMMAND = `find . \\( -name '.git' -prune \\) -o \\( -iname '.git' -prune -print0 \\)`;

/** The `.git` case variants in the sandbox workspace. They are pruned at the source, so only the
 * sandbox can list them; a listing that fails lists none (the host-side filter still drops them). */
async function listGitCaseVariants(sandbox: Pick<IsolatedSandboxProvider, 'exec'>, workdir: string): Promise<string[]> {
  const res = await sandbox.exec(`cd ${workdir} && ${GIT_CASE_VARIANTS_COMMAND}`).catch(() => undefined);
  if (res === undefined || res.exitCode !== 0) return [];
  return res.stdout
    .split('\0')
    .map((p) => p.replace(/^\.\//, ''))
    .filter((p) => isGitCaseVariant(basename(p)));
}

/** The worktree's own `.git` entry by content: a linked worktree's pointer file by its bytes, a symlink
 * by its target, a directory (too large to snapshot) by identity. */
type GitEntry = { kind: 'missing' } | { kind: 'file'; bytes: Buffer } | { kind: 'symlink'; target: string } | { kind: 'other'; id: string };

async function snapshotGitEntry(path: string): Promise<GitEntry> {
  const info = await lstat(path).catch(() => undefined);
  if (info === undefined) return { kind: 'missing' };
  if (info.isFile()) return { kind: 'file', bytes: await readFile(path) };
  if (info.isSymbolicLink()) return { kind: 'symlink', target: await readlink(path) };
  return { kind: 'other', id: `${info.mode}:${info.dev}:${info.ino}` };
}

function sameGitEntry(a: GitEntry, b: GitEntry): boolean {
  if (a.kind === 'file' && b.kind === 'file') return a.bytes.equals(b.bytes);
  if (a.kind === 'symlink' && b.kind === 'symlink') return a.target === b.target;
  if (a.kind === 'other' && b.kind === 'other') return a.id === b.id;
  return a.kind === b.kind;
}

/** Put the snapshot `.git` back before refusing, so host git run afterwards (disposeContext's worktree
 * cleanup) acts on the real repository, not one the sandbox planted. A directory cannot be restored. */
async function restoreGitEntry(path: string, entry: GitEntry): Promise<void> {
  if (entry.kind === 'other') return;
  await rm(path, { recursive: true, force: true });
  if (entry.kind === 'file') await writeFile(path, entry.bytes);
  if (entry.kind === 'symlink') await symlink(entry.target, path);
}

/**
 * The one interface for what leaves the sandbox: export the workspace at `workdir` into `worktreePath`
 * via `stagingDir`, then report the CI config and `.git` case variants that were dropped. The worktree's
 * own `.git` must come out of the copy byte-identical; if it does not, it is restored and the copy-back
 * refused. The ceiling, copyFileOut's source excludes and the host-side filter all come from the same
 * PATH_POLICY, so they can never disagree.
 */
export async function exportWorkspace(
  sandbox: Pick<IsolatedSandboxProvider, 'exec' | 'copyFileOut'>,
  workdir: string,
  stagingDir: string,
  worktreePath: string,
  { maxBytes = COPY_BACK_MAX_BYTES, maxFiles = COPY_BACK_MAX_FILES, dropRuleFiles = false, provisionedRules }: ExportWorkspaceOptions = {},
): Promise<CopyBackReport> {
  await assertWorkspaceWithinCeiling(sandbox, workdir, maxBytes, maxFiles);
  const gitEntry = join(worktreePath, '.git');
  const gitBefore = await snapshotGitEntry(gitEntry);
  const gitCaseVariants = new Set(await listGitCaseVariants(sandbox, workdir));
  const dropped: string[] = [];
  const droppedRules: string[] = [];
  let deletions: Awaited<ReturnType<typeof syncDeletions>>;
  try {
    // Skipped at the source too: pruned names never sync back and can dwarf the workspace.
    await sandbox.copyFileOut(workdir, stagingDir, {
      exclude: prunedPatterns(),
      maxBytes: maxBytes + maxFiles * STREAM_OVERHEAD_PER_FILE_BYTES,
    });

    const charge = copyBackBudget(maxBytes, maxFiles);
    deletions = await syncDeletions(sandbox, workdir, stagingDir, worktreePath, dropped, dropRuleFiles ? droppedRules : undefined);
    await cp(stagingDir, worktreePath, {
      recursive: true,
      force: true,
      verbatimSymlinks: true,
      filter: async (src) => {
        const rel = relative(stagingDir, src);
        if (rel === '') return true;
        const rule = await classifyPath(stagingDir, rel);
        if (rule === undefined && dropRuleFiles && RULE_PATH.test(rel)) {
          droppedRules.push(rel);
          return false;
        }
        if (rule !== undefined) {
          if (rule === CI_CONFIG_RULE) dropped.push(rel);
          else if (isGitCaseVariant(basename(rel))) gitCaseVariants.add(rel);
          return false;
        }
        charge(await lstat(src));
        return true;
      },
    });
  } finally {
    // Also on a failed copy, since the run's cleanup still runs host git in the worktree; this refusal
    // outranks any copy error.
    if (!sameGitEntry(await snapshotGitEntry(gitEntry), gitBefore)) {
      await restoreGitEntry(gitEntry, gitBefore);
      throw new SandboxError("copy-back: the worktree's .git entry changed during the copy; it was restored and the copy-back refused, nothing is committed");
    }
  }

  // A comparison that fails reports the whole dropped path, so an edit is never hidden.
  const changedOf = async (paths: string[]): Promise<string[]> => {
    const changed: string[] = [];
    for (const rel of paths) {
      await collectChangedFiles(stagingDir, worktreePath, rel, changed).catch(() => changed.push(rel));
    }
    return changed;
  };
  return { dropped: await changedOf(dropped), droppedRules: await withoutProvisioned(stagingDir, await changedOf(droppedRules), provisionedRules), ...deletions, gitCaseVariants: [...gitCaseVariants] };
}

/** The git blob hash of the file at `path`; undefined when it is not a readable regular file. */
async function blobHash(path: string): Promise<string | undefined> {
  if (!(await lstat(path).catch(() => undefined))?.isFile()) return undefined;
  const content = await readFile(path).catch(() => undefined);
  return content === undefined ? undefined : createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

/** `paths` minus the files the factory provisioned that the sandbox left byte-identical: those are not an agent change. */
async function withoutProvisioned(stagingDir: string, paths: string[], provisioned: ReadonlyMap<string, string> | undefined): Promise<string[]> {
  if (provisioned === undefined || provisioned.size === 0) return paths;
  const kept: string[] = [];
  for (const rel of paths) {
    const expected = provisioned.get(rel);
    if (expected === undefined || (await blobHash(join(stagingDir, rel))) !== expected) kept.push(rel);
  }
  return kept;
}

/** True when `path` is CI config by CI_CONFIG_RULE (`.github/workflows`, `.github/actions`,
 * `.gitlab-ci.yml`, `.gitlab/` YAML) or a `.github`/`.gitlab` entry standing in for that directory —
 * the same question `classifyPath` asks while copying, asked here against a plain path string
 * (no lstat), for the final-diff backstop in core/taskcell.ts. */
export function isCiConfigPath(path: string): boolean {
  return CI_CONFIG_RULE.match.test(path) || CI_DIR_NAME.test(path);
}
