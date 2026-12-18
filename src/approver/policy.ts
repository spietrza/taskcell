import { createHash } from 'node:crypto';
import { z } from 'zod';
import { resolveRemoteBaseRef } from '../core/base-branch.js';
import type { ApproverPolicy } from './types.js';
import { showStateFile } from '../core/state-path.js';
import { LEGACY_BRANCH_PREFIX } from '../worktree/manager.js';

/**
 * `.taskcell/approver.json`, read from the base branch only (never the working tree or the PR
 * head) — see `loadPolicy` below. Unknown extra keys are tolerated (forward-compat); every field
 * other than schemaVersion/enabled/requiredChecks/reviewAuthors/pathRules/shape/ledger/auditSample
 * has a default so a minimal policy still validates. Security-relevant fields have no default.
 */
export const approverPolicySchema = z.object({
  schemaVersion: z.literal(1),
  enabled: z.boolean(),
  factoryBranchPrefix: z.string().default(LEGACY_BRANCH_PREFIX),
  requiredChecks: z.array(z.object({ name: z.string(), appId: z.number().int() })),
  /** Login allow-list for the review that carries the marker. Required and non-empty: a missing list fails closed (policy-unreadable). */
  reviewAuthors: z.array(z.string().min(1)).min(1),
  testGlobs: z.array(z.string()).default(['**/*.test.ts']),
  /** Opt-in rule `existing-tests-modified`: fires when more than `max` test files that exist at the merge base have removed or changed lines AND a changed path matches `sourceGlobs` (and is not a test). Absent = rule off. */
  existingTestsModified: z.object({ max: z.number().int().min(0).default(0), sourceGlobs: z.array(z.string()).min(1) }).optional(),
  /** `suppressions-added` rule: on by default (max 0); `excludeGlobs` paths are not scanned for suppressions. */
  suppressions: z.object({ max: z.number().int().min(0).default(0), excludeGlobs: z.array(z.string()).default([]) }).optional(),
  pathRules: z.record(z.string(), z.array(z.string())),
  shape: z.object({ maxLines: z.number().int().positive(), maxFiles: z.number().int().positive(), maxDependents: z.number().int().min(0).optional() }),
  ledger: z.object({ windowDays: z.number().int().positive(), maxLines: z.number().int().positive() }),
  auditSample: z.object({ p: z.number().min(0).max(1) }),
  /** Act mode: off by default; `taskcell approve --mode act` only acts when this is true on the base branch. */
  act: z.boolean().optional(),
  /** Act mode: a PR with this label is left for a human (default `taskcell:hold`). */
  holdLabel: z.string().min(1).optional(),
  /** Act mode: the PR author logins (as `gh pr view --json author` reports them) the factory opens PRs as. Empty = act on nothing. */
  factoryAuthors: z.array(z.string().min(1)).optional(),
  /** Act mode: other repos (`owner/name`) whose issues may be read as dependencies of a task here. Default: this repo only. */
  dependencyRepos: z.array(z.string().regex(/^[\w.-]+\/[\w.-]+$/).refine((r) => r.split('/').every((part) => !/^\.+$/.test(part)), 'no dot-only path segments')).optional(),
  /** Act mode: the login the approver's own comments come back under (an App's bare name, as `gh pr view --json comments` reports it), so its markers dedupe. */
  approverLogins: z.array(z.string().min(1)).optional(),
  /** Review rounds on one PR after which only security findings, regressions and failing CI block; the rest become follow-up issues (default 3). GitHub PRs only. */
  reviewRoundCap: z.number().int().min(1).optional(),
});

export interface LoadedPolicy {
  policy: ApproverPolicy;
  policyHash: string;
  raw: string;
}

/** Sentinel hash recorded when the policy could not be loaded or validated. */
export const POLICY_HASH_NONE = 'none';

function sha256hex(bytes: string): string {
  return createHash('sha256').update(bytes, 'utf8').digest('hex');
}

/**
 * Read `.taskcell/approver.json` (or the legacy `.vanguard/approver.json`) from `origin/<base>` via `git show` — never the working tree, never
 * the PR head. `requireRemote` makes a failed fetch of the base unreadable instead of falling back to a stale local copy. Returns `undefined` when the file is missing, not JSON, or fails schema validation;
 * the caller then records `rulesFired: ['policy-unreadable']` and still writes a decision record.
 */
export async function loadPolicy(repoPath: string, base: string, opts: { requireRemote?: boolean } = {}): Promise<LoadedPolicy | undefined> {
  let raw: string;
  try {
    await resolveRemoteBaseRef(repoPath, base, { label: 'approver', keepLocalIfAhead: false, ...(opts.requireRemote === true ? { requireRemote: true } : {}) });
    raw = await showStateFile(repoPath, `refs/remotes/origin/${base}`, 'approver.json');
  } catch {
    return undefined;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = approverPolicySchema.safeParse(json);
  if (!parsed.success) return undefined;
  return { policy: parsed.data as ApproverPolicy, policyHash: `sha256:${sha256hex(raw)}`, raw };
}

function escapeRegExpChar(c: string): string {
  return /[.*+?^${}()|[\]\\]/.test(c) ? `\\${c}` : c;
}

/**
 * Compile a small, git-pathspec-like glob to a RegExp:
 *  - `**\/` at the start: zero or more leading path segments.
 *  - `**` elsewhere: any characters, `/` included (so a trailing `/**` matches anything under the
 *    directory, but not the bare directory name itself).
 *  - `*`: any characters except `/`. `?`: one character except `/`. Everything else: literal.
 * Matching is case-sensitive, against the repo-relative POSIX path git prints.
 */
export function compileGlob(pattern: string): RegExp {
  let rest = pattern;
  let prefix = '';
  if (rest.startsWith('**/')) {
    prefix = '(?:.*/)?';
    rest = rest.slice(3);
  }
  let body = '';
  let i = 0;
  while (i < rest.length) {
    if (rest[i] === '*' && rest[i + 1] === '*') {
      body += '.*';
      i += 2;
      continue;
    }
    const c = rest[i]!;
    if (c === '*') body += '[^/]*';
    else if (c === '?') body += '[^/]';
    else body += escapeRegExpChar(c);
    i += 1;
  }
  return new RegExp(`^${prefix}${body}$`, 's');
}

/** All path-rule keys whose globs match `path`. */
export function matchingPathRuleKeys(pathRules: Record<string, string[]>, path: string): string[] {
  return Object.keys(pathRules).filter((key) => pathRules[key]!.some((glob) => matchGlob(glob, path)));
}

export function matchGlob(pattern: string, path: string): boolean {
  return compileGlob(pattern).test(path);
}
