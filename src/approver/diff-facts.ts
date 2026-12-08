import { diffFilesWithPatches, gateConfigPaths, loadGateConfigExtraGlobs } from '../context/gate-config.js';
import { posix } from 'node:path';
import { execa } from 'execa';
import { resolveRemoteBaseRef } from '../core/base-branch.js';
import { matchGlob } from './policy.js';
import { countSuppressionsAdded, isScannedPath, isSuppressionExcluded } from './suppressions.js';
import type { ApproverPolicy, DiffFacts } from './types.js';

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execa('git', args, { cwd })).stdout;
}
async function gitOk(cwd: string, args: string[], input?: string): Promise<{ stdout: string; exitCode: number }> {
  const r = await execa('git', args, { cwd, reject: false, ...(input !== undefined ? { input } : {}) });
  // A signal-killed git has no exit code; -1 keeps it apart from git's "no match"/conflict exit 1.
  return { stdout: r.stdout, exitCode: r.exitCode ?? -1 };
}

/** The decision's facts when the git plumbing could not run far enough to compute them (fails closed). */
export function emptyDiffFacts(headSha: string, baseSha = '', mergeBase = ''): DiffFacts {
  return {
    files: 0,
    lines: 0,
    paths: [],
    testFilesDeleted: 0,
    testCasesDelta: 0,
    existingTestsModified: null, // unknown, not "none modified": no diff was read
    exportsRemoved: 0,
    newDependency: false,
    dependentsOfChanged: null,
    suppressionsAdded: null,
    baseSha,
    headSha,
    mergeBase,
    headPatchId: undefined,
    reviewedPatchId: undefined,
    reviewedIsAncestor: undefined,
    mergeTreeHeadClean: undefined,
    mergeTreeReviewedClean: undefined,
    headMoved: false,
    gitFactsFailed: true,
  };
}

function parseNumstat(out: string): { files: number; lines: number; paths: string[]; removed: Map<string, number> } {
  const entries = out.split('\0').filter((e) => e !== '');
  let lines = 0;
  const paths: string[] = [];
  const removedByPath = new Map<string, number>();
  for (const entry of entries) {
    // added \t removed \t path: the path may itself contain tabs, so keep everything after the second delimiter.
    const first = entry.indexOf('\t');
    const second = first === -1 ? -1 : entry.indexOf('\t', first + 1);
    const added = first === -1 ? entry : entry.slice(0, first);
    const removed = second === -1 ? undefined : entry.slice(first + 1, second);
    const path = second === -1 ? '' : entry.slice(second + 1);
    paths.push(path);
    const removedLines = removed === '-' ? 0 : Number(removed ?? 0);
    lines += (added === '-' ? 0 : Number(added)) + removedLines;
    removedByPath.set(path, removed === '-' ? 1 : removedLines); // binary: no line counts, treat as changed
  }
  return { files: entries.length, lines, paths, removed: removedByPath };
}

interface NameStatusEntry {
  status: string;
  path: string;
}
/** `--name-status -z` separates the status from the path with a NUL, not a tab: read the fields in pairs. */
function parseNameStatus(out: string): NameStatusEntry[] {
  const fields = out.split('\0').filter((e) => e !== '');
  const entries: NameStatusEntry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) entries.push({ status: fields[i]!, path: fields[i + 1]! });
  return entries;
}

// Language-local heuristic over this repo's own Vitest style (see risk R8 in the tech spec): over-counts
// `it(` inside a string/comment, under-counts tagged-template forms — the unsafe direction is covered by
// the size/path rules independently.
const TEST_CASE_RE = /^[ \t]*(?:it|test)(?:\.(?:each|only|skip|todo|concurrent|sequential|fails|for)\b[^\n(]*)*[ \t]*\(/gm;
function countTestCases(text: string): number {
  return [...text.matchAll(TEST_CASE_RE)].length;
}

/** A blob that should exist but cannot be read throws: the caller fails closed instead of reading it as empty. */
async function showFile(cwd: string, sha: string, path: string): Promise<string> {
  const r = await gitOk(cwd, ['show', `${sha}:${path}`]);
  if (r.exitCode !== 0) throw new Error(`git show ${sha}:${path} failed`);
  return r.stdout;
}

function countExportsRemoved(diff: string, testGlobs: string[]): number {
  const blocks = diff.split(/(?<=\n)(?=diff --git )/);
  let count = 0;
  for (const block of blocks) {
    const nl = block.indexOf('\n');
    const header = nl === -1 ? block : block.slice(0, nl);
    const match = /^diff --git a\/.+? b\/(.+)$/.exec(header);
    const path = match?.[1];
    if (path === undefined || testGlobs.some((g) => matchGlob(g, path))) continue;
    for (const line of block.split('\n')) if (/^-[ \t]*export\b/.test(line)) count += 1;
  }
  return count;
}

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
function manifestDepKeys(pkg: unknown): Set<string> {
  const keys = new Set<string>();
  if (typeof pkg !== 'object' || pkg === null) return keys;
  for (const field of DEP_FIELDS) {
    const deps = (pkg as Record<string, unknown>)[field];
    if (typeof deps === 'object' && deps !== null) for (const k of Object.keys(deps)) keys.add(k);
  }
  return keys;
}

/** `null` = unknown: an empty or unparseable manifest (the caller fails closed to both `new-dependency` and `facts-unknown`). */
async function detectNewDependency(cwd: string, statuses: NameStatusEntry[], mergeBase: string, headSha: string): Promise<boolean | null> {
  const manifests = statuses.filter((s) => matchGlob('**/package.json', s.path));
  for (const m of manifests) {
    if (m.status === 'D') continue;
    const headText = await showFile(cwd, headSha, m.path);
    const baseText = m.status === 'A' ? undefined : await showFile(cwd, mergeBase, m.path);
    try {
      const headKeys = manifestDepKeys(JSON.parse(headText));
      const baseKeys = baseText === undefined ? new Set<string>() : manifestDepKeys(JSON.parse(baseText));
      for (const k of headKeys) if (!baseKeys.has(k)) return true;
    } catch {
      return null;
    }
  }
  return false;
}

const SOURCE_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const SPECIFIER_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
const stemOf = (path: string): string => path.replace(SOURCE_RE, '');

/** Stem a relative or `@/` specifier points at (`@/*` maps to the importing file's own `src/`, as in apps/desktop/tsconfig.json); other bare specifiers are packages. */
function resolveSpecifier(file: string, spec: string): string | undefined {
  if (spec.startsWith('.')) return stemOf(posix.join(posix.dirname(file), spec));
  if (!spec.startsWith('@/')) return undefined;
  const at = file.startsWith('src/') ? 0 : file.indexOf('/src/') + 1;
  return at < 0 || (at === 0 && !file.startsWith('src/')) ? undefined : stemOf(posix.join(file.slice(0, at), 'src', spec.slice(2)));
}

/**
 * Non-test TS/JS files at the merge base that directly import any changed non-test TS/JS file
 * (relative and `@/` specifiers; a `.js` import extension maps to its `.ts` source; a changed `dir/index.*`
 * is also reached as `dir`). `null` = unknown: git failed.
 */
async function countDependents(cwd: string, mergeBase: string, changed: string[], isTest: (p: string) => boolean): Promise<number | null> {
  const stems = changed.filter((p) => SOURCE_RE.test(p) && !isTest(p)).map(stemOf);
  if (stems.length === 0) return 0;
  const targets = new Set([...stems, ...stems.filter((t) => posix.basename(t) === 'index').map((t) => posix.dirname(t))]);
  const names = [...new Set([...targets].map((t) => posix.basename(t)))];
  const grep = await gitOk(cwd, ['grep', '-l', '-z', '-F', ...names.flatMap((n) => ['-e', n]), mergeBase, '--', '*.ts', '*.tsx', '*.js', '*.jsx', '*.mjs', '*.cjs', '*.mts', '*.cts']);
  if (grep.exitCode === 1) return 0;
  if (grep.exitCode !== 0) return null;
  const prefix = `${mergeBase}:`;
  const dependents = new Set<string>();
  for (const hit of grep.stdout.split('\0').filter((e) => e !== '')) {
    const file = hit.startsWith(prefix) ? hit.slice(prefix.length) : hit;
    if (!SOURCE_RE.test(file) || isTest(file)) continue;
    const shown = await gitOk(cwd, ['show', `${mergeBase}:${file}`]);
    if (shown.exitCode !== 0) return null;
    const self = stemOf(file);
    for (const m of shown.stdout.matchAll(SPECIFIER_RE)) {
      const resolved = resolveSpecifier(file, m[1]!);
      if (resolved !== undefined && resolved !== self && `${resolved}/index` !== self && targets.has(resolved)) {
        dependents.add(file);
        break;
      }
    }
  }
  return dependents.size;
}

/** `undefined` = a successful empty diff (nothing to identify); `null` = unknown: a git command failed. */
async function patchId(cwd: string, from: string, to: string): Promise<string | undefined | null> {
  const diff = await gitOk(cwd, ['diff', '--no-renames', '--full-index', from, to]);
  if (diff.exitCode !== 0) return null;
  if (diff.stdout.trim() === '') return undefined;
  const pid = await gitOk(cwd, ['patch-id', '--stable'], diff.stdout);
  if (pid.exitCode !== 0) return null;
  const first = pid.stdout.trim().split(/\s+/)[0];
  return first === undefined || first === '' ? null : first;
}

async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean | undefined> {
  const r = await gitOk(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (r.exitCode === 0) return true;
  if (r.exitCode === 1) return false;
  return undefined;
}

/** `git merge-tree --write-tree a b`: whether it merges cleanly (undefined on failure) and, when clean, the merged tree oid. */
export async function mergeTree(cwd: string, a: string, b: string): Promise<{ clean: boolean | undefined; tree: string | undefined }> {
  const r = await gitOk(cwd, ['merge-tree', '--write-tree', '--name-only', a, b]);
  if (r.exitCode !== 0) return { clean: r.exitCode === 1 ? false : undefined, tree: undefined };
  const tree = r.stdout.split('\n')[0]?.trim() ?? '';
  return { clean: true, tree: tree !== '' ? tree : undefined };
}

export async function mergeTreeClean(cwd: string, a: string, b: string): Promise<boolean | undefined> {
  return (await mergeTree(cwd, a, b)).clean;
}

export interface CollectDiffFactsInput {
  repoPath: string;
  prNumber: number;
  baseRefName: string;
  apiHeadSha: string;
  reviewedSha: string | null;
  policy: ApproverPolicy;
  /** Act mode: a failed fetch of the base is `git-facts-failed`, never a stale local base. */
  requireRemoteBase?: boolean;
}

/**
 * Git-sourced facts. The PR head is only ever read, never checked out: `git fetch` into FETCH_HEAD,
 * then `git show`/`git diff`/`git patch-id`/`git merge-tree` against SHAs. Any failure fails closed
 * into `gitFactsFailed: true`, which the rules engine escalates.
 */
export async function collectDiffFacts(input: CollectDiffFactsInput): Promise<DiffFacts> {
  const { repoPath, prNumber, baseRefName, apiHeadSha, reviewedSha, policy } = input;

  let baseTip: string;
  try {
    // Same as loadPolicy: the remote base always wins, so a local branch that is ahead (a dev box,
    // the backtest) cannot shrink or grow the diff the decision is about.
    const ref = await resolveRemoteBaseRef(repoPath, baseRefName, { label: 'approver', keepLocalIfAhead: false, ...(input.requireRemoteBase === true ? { requireRemote: true } : {}) });
    baseTip = (await git(repoPath, ['rev-parse', ref])).trim();
  } catch {
    return emptyDiffFacts(apiHeadSha);
  }

  try {
    await execa('git', ['fetch', '--no-tags', '--quiet', 'origin', `refs/pull/${prNumber}/head`], { cwd: repoPath });
  } catch {
    return emptyDiffFacts(apiHeadSha, baseTip);
  }
  const headSha = (await git(repoPath, ['rev-parse', 'FETCH_HEAD'])).trim();
  const headMoved = headSha !== apiHeadSha;

  const mergeBaseResult = await gitOk(repoPath, ['merge-base', baseTip, headSha]);
  if (mergeBaseResult.exitCode !== 0) return { ...emptyDiffFacts(headSha, baseTip), headMoved };
  const mergeBase = mergeBaseResult.stdout.trim();

  const numstat = await gitOk(repoPath, ['diff', '--numstat', '--no-renames', '-z', mergeBase, headSha]);
  const nameStatus = await gitOk(repoPath, ['diff', '--name-status', '--no-renames', '-z', mergeBase, headSha]);
  if (numstat.exitCode !== 0 || nameStatus.exitCode !== 0) return { ...emptyDiffFacts(headSha, baseTip, mergeBase), headMoved };

  const { files, lines, paths, removed: removedByPath } = parseNumstat(numstat.stdout);
  const statuses = parseNameStatus(nameStatus.stdout);

  const isTest = (path: string): boolean => policy.testGlobs.some((g) => matchGlob(g, path));
  const testFilesDeleted = statuses.filter((s) => s.status === 'D' && isTest(s.path)).length;

  const existingTestsModified = statuses.filter(
    (s) => s.status !== 'A' && isTest(s.path) && (s.status !== 'M' || (removedByPath.get(s.path) ?? 0) > 0),
  ).length;

  let testCasesDelta = 0;
  let newDependency: boolean | null;
  let exportsRemoved: number;
  try {
  for (const s of statuses) {
    if (!isTest(s.path)) continue;
    const before = s.status === 'A' ? 0 : countTestCases(await showFile(repoPath, mergeBase, s.path));
    const after = s.status === 'D' ? 0 : countTestCases(await showFile(repoPath, headSha, s.path));
    testCasesDelta += after - before;
  }

  const tsDiff = await gitOk(repoPath, ['diff', '--no-renames', '-U0', mergeBase, headSha, '--', '*.ts']);
  if (tsDiff.exitCode !== 0) throw new Error('git diff failed');
  exportsRemoved = countExportsRemoved(tsDiff.stdout, policy.testGlobs);
  newDependency = await detectNewDependency(repoPath, statuses, mergeBase, headSha);
  } catch {
    return { ...emptyDiffFacts(headSha, baseTip, mergeBase), headMoved };
  }
  const dependentsOfChanged = await countDependents(repoPath, mergeBase, statuses.map((s) => s.path), isTest);

  const configDiff = await gitOk(repoPath, ['diff', '--no-renames', mergeBase, headSha]);
  if (configDiff.exitCode !== 0) return { ...emptyDiffFacts(headSha, baseTip, mergeBase), headMoved };
  const configPaths = gateConfigPaths(diffFilesWithPatches(configDiff.stdout), await loadGateConfigExtraGlobs(repoPath, baseRefName));
  // Whole files at both ends (paths from the NUL-separated name-status, so quoted names are exact); an unreadable blob is unknown, never 0.
  let suppressionsAdded: number | null = 0;
  try {
    const excludeGlobs = policy.suppressions?.excludeGlobs ?? [];
    for (const s of statuses) {
      // Excluded paths are skipped before reading, so an unreadable excluded blob cannot make the fact unknown.
      if (s.status === 'D' || !isScannedPath(s.path) || isSuppressionExcluded(s.path, excludeGlobs)) continue;
      const head = await showFile(repoPath, headSha, s.path);
      const base = s.status === 'A' ? '' : await showFile(repoPath, mergeBase, s.path);
      suppressionsAdded += countSuppressionsAdded(s.path, base, head, isTest, excludeGlobs);
    }
  } catch {
    suppressionsAdded = null;
  }
  const headPatchId = await patchId(repoPath, mergeBase, headSha);
  let reviewedPatchId: string | undefined | null;
  let reviewedIsAncestor: boolean | undefined;
  let mergeTreeReviewedClean: boolean | undefined;
  let reviewedMergedTree: string | undefined;
  if (reviewedSha !== null && reviewedSha === headSha) {
    reviewedIsAncestor = true;
  } else if (reviewedSha !== null) {
    // From the reviewed commit's own merge-base: after a base move (update-branch) the head's merge-base is newer, and diffing from it would include the inverse of the base's new commits.
    const reviewedBase = await gitOk(repoPath, ['merge-base', baseTip, reviewedSha]);
    reviewedPatchId = reviewedBase.exitCode === 0 ? await patchId(repoPath, reviewedBase.stdout.trim(), reviewedSha) : undefined;
    reviewedIsAncestor = await isAncestor(repoPath, reviewedSha, headSha);
    ({ clean: mergeTreeReviewedClean, tree: reviewedMergedTree } = await mergeTree(repoPath, baseTip, reviewedSha));
  }
  const headTreeResult = await gitOk(repoPath, ['rev-parse', `${headSha}^{tree}`]);
  const headTree = headTreeResult.exitCode === 0 ? headTreeResult.stdout.trim() : undefined;
  const mergeTreeHeadClean = await mergeTreeClean(repoPath, baseTip, headSha);
  // A merge-tree error other than a conflict, an unreadable manifest, or a failed head-tree/patch-id command; a failed dependent scan is already `null`.
  const factsUnknown = newDependency === null || mergeTreeHeadClean === undefined || headTreeResult.exitCode !== 0 || headPatchId === null || reviewedPatchId === null;

  return {
    gateConfigPaths: configPaths,
    files, lines, paths, testFilesDeleted, testCasesDelta, existingTestsModified, exportsRemoved, newDependency: newDependency ?? true, dependentsOfChanged, suppressionsAdded,
    ...(factsUnknown ? { factsUnknown } : {}),
    baseSha: baseTip, headSha, mergeBase,
    headPatchId: headPatchId ?? undefined, reviewedPatchId: reviewedPatchId ?? undefined, reviewedIsAncestor, mergeTreeHeadClean, mergeTreeReviewedClean,
    ...(headTree !== undefined ? { headTree } : {}),
    ...(reviewedMergedTree !== undefined ? { reviewedMergedTree } : {}),
    headMoved, gitFactsFailed: false,
  };
}
