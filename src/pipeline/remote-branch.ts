import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { redactTokens } from '../core/secret-scan.js';
import { isAppToken, releaseToken } from '../core/push-token.js';
import { assertSafeBaseBranch } from '../core/base-branch.js';
import { neutralizeQuickActions } from '../tasks/gitlab.js';
import type { RunContext } from '../core/taskcell.js';
import { hostGitArgs, hostGitEnv } from '../worktree/host-git.js';

/**
 * The git write path to the remote: push an existing PR branch, rebase a new branch onto the moved
 * base, push it and open the review (gh / glab). Everything a run does to a remote branch after
 * commitStage lives here; pipeline.ts keeps stages, prompts, budget and assembly.
 */

/** `env` is merged over the process env for this one command. */
export type CommandRunner = (file: string, args: string[], cwd: string, env?: Record<string, string>) => Promise<string>;

/** Every command here runs in the run worktree: git gets the hook-free config, gh/glab pass it to the git they spawn. */
const defaultRunner: CommandRunner = async (file, args, cwd, env): Promise<string> =>
  file === 'git'
    ? (await execa(file, hostGitArgs(args), { cwd, ...(env !== undefined ? { env } : {}) })).stdout
    : (await execa(file, args, { cwd, env: { ...hostGitEnv(), ...env } })).stdout;

export interface PublishOptions {
  title: string;
  body?: string;
  /** Git identity for the pre-push rebase (same default as commitStage). */
  authorName?: string;
  authorEmail?: string;
  /** `'factory'`: a draft only when opened with a minted App token (the revise hand-off); any other credential opens it ready. */
  draft?: boolean | 'factory';
  remote?: string;
  /** CLI tool to use for PR/MR creation. Default 'gh' (GitHub). Use 'glab' for GitLab MRs. */
  cli?: 'gh' | 'glab';
  /**
   * gh only: open the PR as this token's owner (GH_TOKEN for `gh pr create`). A PR opened with the
   * workflow's GITHUB_TOKEN fires no `pull_request` workflows (recursion guard), so it sits with no CI
   * until someone pushes. Refused (e.g. no Pull requests: write) → opens with the ambient credential.
   */
  prToken?: string;
  /**
   * Resolved right before the PR is opened, so a short-lived token is fresh at that use. Overrides prToken. A failure falls back to the ambient credential.
   * glab: the token pushes the branch instead (GitLab CI's job token usually may not push).
   */
  tokenProvider?: () => Promise<string | undefined>;
  /**
   * A section that needs the PR's own URL (links into "Files changed"): appended to the body in a
   * second step once the PR exists. Best-effort — a failed edit leaves the PR as opened, never fails the run.
   */
  appendAfterOpen?: (prUrl: string) => string | undefined;
  /** Injected for tests; defaults to running git/gh via execa. */
  runner?: CommandRunner;
}

export interface PublishOutcome {
  branch: string;
  prUrl: string;
  /** The pushed head (after the pre-push rebase, if any); undefined when rev-parse was unavailable. */
  headSha?: string;
}

export interface PushToExistingBranchOptions {
  /** The PR head branch name on the remote (e.g. 'fix-auth'). */
  prHeadRef: string;
  remote?: string;
  /**
   * When set (non-empty), the push authenticates with this token instead of the ambient
   * credential — this is what makes the push fire a `synchronize` event instead of being
   * suppressed by GitHub's GITHUB_TOKEN recursion guard.
   */
  pushToken?: string;
  /** GitHub host for the credential scope; default 'github.com'. */
  host?: string;
  /** Resolved right before the push (overrides pushToken). */
  tokenProvider?: () => Promise<string | undefined>;
  /** The remote branch tip the caller last saw: push with `--force-with-lease` on it (a rebased factory branch). */
  forceWithLease?: string;
  /** Injected for tests; defaults to running git via execa. */
  runner?: CommandRunner;
}

function encodeBasicAuthToken(token: string): string {
  return Buffer.from(`x-access-token:${token}`).toString('base64');
}

/**
 * `GIT_CONFIG_*` env entries that override the ambient credential for one push. Env, not a `-c` argv
 * pair, so the base64 credential is not visible in the host process list. Appended after any entries
 * `base` already carries (same scheme as hostGitEnv).
 */
export function pushAuthEnv(token: string, host = 'github.com', base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const parsed = Number.parseInt(base['GIT_CONFIG_COUNT'] ?? '', 10);
  const i = Number.isNaN(parsed) || parsed < 0 ? 0 : parsed;
  return {
    GIT_CONFIG_COUNT: String(i + 1),
    [`GIT_CONFIG_KEY_${i}`]: `http.https://${host}/.extraheader`,
    [`GIT_CONFIG_VALUE_${i}`]: `AUTHORIZATION: basic ${encodeBasicAuthToken(token)}`,
  };
}

/** Strip a leaked basic-auth credential (base64 of x-access-token:<PAT>) from an error message. */
function redactPushAuthError(err: unknown, token: string): Error {
  const message = err instanceof Error ? err.message : String(err);
  const redacted = message.split(encodeBasicAuthToken(token)).join('***');
  return new Error(redacted);
}

/**
 * Resolve the credential for one use. A provider failure (e.g. the App token could not be minted)
 * must not lose the run's work: warn and fall back to the ambient credential (undefined).
 */
export async function resolveToken(
  provider: (() => Promise<string | undefined>) | undefined,
  fallback: string | undefined,
  warn: (msg: string) => void,
): Promise<string | undefined> {
  if (!provider) return fallback;
  try {
    return await provider();
  } catch (cause) {
    warn(`push token unavailable, using the ambient credential: ${errorMessage(cause)}`);
    return undefined;
  }
}

/** Run a git push, authenticated with `token` when given; the token is scrubbed from any error. */
async function gitPush(run: CommandRunner, args: string[], cwd: string, token: string | undefined, host?: string): Promise<void> {
  try {
    if (token) await run('git', args, cwd, pushAuthEnv(token, host));
    else await run('git', args, cwd);
  } catch (err) {
    throw token ? redactPushAuthError(err, token) : err;
  }
}

/**
 * Push the worktree's current HEAD to an existing remote branch (the PR head ref), updating
 * the PR in place. Unlike publishForReview, this never creates a new PR.
 * Runs: `git push <remote> HEAD:refs/heads/<prHeadRef>` in ctx.worktreePath.
 */
export async function pushToExistingBranch(ctx: RunContext, opts: PushToExistingBranchOptions): Promise<void> {
  const run = opts.runner ?? defaultRunner;
  // Fully qualified destination: an unqualified one could resolve to a same-named tag on the remote.
  const lease = opts.forceWithLease !== undefined ? [`--force-with-lease=refs/heads/${opts.prHeadRef}:${opts.forceWithLease}`] : [];
  const args = ['push', '--no-verify', ...lease, opts.remote ?? 'origin', `HEAD:refs/heads/${opts.prHeadRef}`];
  const pushToken = await resolveToken(opts.tokenProvider, opts.pushToken, (m) => ctx.log.warn({ branch: ctx.branch }, m));
  try {
    await gitPush(run, args, ctx.worktreePath, pushToken, opts.host);
  } finally {
    await releaseToken(pushToken);
  }
}

const DROPPED_CI_LISTED = 20;

/**
 * PR/MR body (and revision summary) note for CI config the agent changed but copy-back dropped, so the
 * review does not look complete. Brand-neutral for white-label runs. Paths come from the sandbox, so
 * they are reduced to a plain charset that cannot add markdown or HTML.
 */
export function droppedCiPathsNote(paths: Iterable<string> = []): string {
  return droppedNote('changes to CI config or flows', paths);
}

/** Same as droppedCiPathsNote, for rule files dropped under gate-config `ruleFiles: "drop"`. */
export function droppedRulePathsNote(paths: Iterable<string> = []): string {
  return droppedNote('rule files (`ruleFiles: "drop"` in gate-config.json)', paths);
}

/** Disclosure for a `ruleFiles: "drop"` that could not be honoured: the config was unreadable, so rule files were kept and disclosed instead. */
export function ruleFilesFallbackNote(reason?: string): string {
  return reason === undefined ? '' : `> ⚠️ \`ruleFiles\` fell back from "drop" to "disclose": ${reason.replace(/[^\w./ :"'(),-]/g, '?')}. Rule files in this change were kept and disclosed, not dropped.`;
}

function droppedNote(what: string, paths: Iterable<string>): string {
  const sorted = [...paths].sort();
  if (sorted.length === 0) return '';
  const shown = sorted.slice(0, DROPPED_CI_LISTED).map((p) => `\`${p.replace(/[^\w./ -]/g, '?')}\``);
  const more = sorted.length > DROPPED_CI_LISTED ? ` and ${sorted.length - DROPPED_CI_LISTED} more` : '';
  return `**Not included:** ${what} are never copied into this branch: ${shown.join(', ')}${more}. Apply them by hand if this change needs them.`;
}

export interface RebaseOntoRemoteBaseOptions {
  remote: string;
  base: string;
  /** The task branch; the rebase is skipped when it already exists on the remote. */
  branch: string;
  authorName?: string;
  authorEmail?: string;
  log?: (line: string) => void;
}

/**
 * Rebase the task branch onto the remote base when the branch is behind it. The worktree is cut from
 * RunContext.startRef (the base as origin had it when the run began, or the local copy), so a commit
 * that lands on the remote base mid-run — typically a Dependabot workflow bump — leaves the branch
 * behind. GitHub compares a NEW branch's workflow files against the default branch, so a stale
 * `.github/workflows/*` is then rejected as a workflow update the token may not make (#423), even
 * though the agent never touched those files. Never worse than pushing as-is: every git failure here
 * is logged and the push proceeds unchanged (only the stale-workflow case is then still rejected by
 * GitHub, exactly as before). Compares HEAD, not startRef, against FETCH_HEAD: a reused branch was
 * cut from an older base than the one its run resolved, and it is the branch's own distance that
 * decides whether the push would be stale. FETCH_HEAD is what `git fetch <remote> <base>` always
 * writes (a single-branch clone creates no `refs/remotes/<remote>/<base>` for another base). Returns
 * true when the branch was rebased.
 */
export async function rebaseOntoRemoteBase(run: CommandRunner, cwd: string, opts: RebaseOntoRemoteBaseOptions): Promise<boolean> {
  assertSafeBaseBranch(opts.base);   // `main:refs/heads/x` or `+main` would make the fetch a writing refspec
  const log = opts.log ?? ((line: string): void => console.log(line));
  const target = `${opts.remote}/${opts.base}`;
  // GitHub compares workflow files with the default branch only for a NEW branch. An existing remote
  // branch (a --reuse re-run) was already pushed: rebasing it would make the plain push non-fast-forward.
  try {
    await run('git', ['ls-remote', '--exit-code', '--heads', '--end-of-options', opts.remote, opts.branch], cwd);
    return false;
  } catch {
    // exit 2: no such remote branch — proceed; any other failure surfaces at the fetch below.
  }
  try {
    await run('git', ['fetch', '--end-of-options', opts.remote, opts.base], cwd);
  } catch (cause) {
    log(`publish: could not fetch ${target}, pushing as-is (${errorMessage(cause)})`);
    return false;
  }
  let behind: string;
  try {
    // Last non-empty line: a stray warning ahead of the count must not disable the fix.
    behind = (await run('git', ['rev-list', '--count', 'HEAD..FETCH_HEAD'], cwd)).trim().split('\n').at(-1) ?? '';
  } catch (cause) {
    log(`publish: could not compare the branch with ${target}, pushing as-is (${errorMessage(cause)})`);
    return false;
  }
  const behindCount = Number.parseInt(behind, 10);
  if (Number.isNaN(behindCount) || behindCount <= 0) return false;
  // The host worktree has no git identity; rebase replays commits and needs one (same as commitStage).
  const name = opts.authorName ?? 'Taskcell';
  const email = opts.authorEmail ?? 'vanguard@local';
  try {
    await run('git', ['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'rebase', '--no-verify', 'FETCH_HEAD'], cwd);
  } catch (cause) {
    await run('git', ['rebase', '--abort'], cwd).catch(() => undefined);
    log(`publish: ${opts.base} moved during the run (${behind} new commit(s) on ${target}) but the branch does not rebase onto it, pushing as-is: ${errorMessage(cause)}`);
    return false;
  }
  log(`publish: rebased onto ${target} (${behind} new commit(s) on the base since the run started)`);
  return true;
}

/** First lines of a git error (enough for a conflict's file list), URL userinfo (`https://user:token@host`) masked. */
function errorMessage(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  return redactTokens(text).split('\n').slice(0, 3).join(' | ').replace(/\/\/[^/@\s]+@/g, '//***@');
}

/** PR body note when the branch was rebased before the push. Brand-neutral: white-label bodies carry it too. */
export function rebasedNote(remote: string, base: string): string {
  return `Rebased onto \`${remote}/${base}\` before publishing: the base moved while this change was being prepared.`;
}

/** Open the PR/MR. With a prToken (gh only) try as the token's owner first: a refused token must not lose the run's work. */
async function openReview(run: CommandRunner, tool: string, args: string[], ctx: RunContext, opts: PublishOptions): Promise<string> {
  const prToken = tool === 'gh' ? await resolveToken(opts.tokenProvider, opts.prToken, (m) => ctx.log.warn({ branch: ctx.branch }, `publish: ${m}`)) : undefined;
  // A review-driven draft is for the factory's revise hand-off: a PR opened as a human keeps its ready state.
  const humanArgs = opts.draft === 'factory' ? args.filter((a) => a !== '--draft') : args;
  if (tool !== 'gh' || prToken === undefined || prToken === '') return run(tool, humanArgs, ctx.worktreePath);
  try {
    return await run(tool, isAppToken(prToken) ? args : humanArgs, ctx.worktreePath, { GH_TOKEN: prToken });
  } catch (cause) {
    ctx.log.warn({ branch: ctx.branch }, `publish: opening the PR with the push token failed, using the ambient credential (the PR gets no CI until a push): ${errorMessage(cause)}`);
    return run(tool, humanArgs, ctx.worktreePath);
  } finally {
    // A minted App token is revoked right after its one use; a PAT is left alone.
    await releaseToken(prToken);
  }
}

/**
 * GitLab: push with the provided token (GITLAB_TOKEN) to the remote's URL stripped of its userinfo. In CI
 * that URL embeds the job token (`gitlab-ci-token:…@`), which usually may not push, and a userinfo
 * credential plus the token's header would send two. No token or a non-https remote → ambient push.
 */
async function tokenPushTarget(run: CommandRunner, ctx: RunContext, remote: string, opts: PublishOptions): Promise<{ url: string; host: string; token: string } | undefined> {
  const token = await resolveToken(opts.tokenProvider, undefined, (m) => ctx.log.warn({ branch: ctx.branch }, `publish: ${m}`));
  if (token === undefined || token === '') return undefined;
  const raw = (await run('git', ['remote', 'get-url', remote], ctx.worktreePath).catch(() => '')).trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  url.username = '';
  url.password = '';
  return { url: url.toString(), host: url.host, token };
}

/**
 * Merger review output: push the worktree branch and open a GitHub PR for human/CI review.
 * Outward-facing and opt-in — call after commitStage and before disposeContext. GitHub is the
 * review surface only; the task source of truth (e.g. Linear) is separate.
 */
export async function publishForReview(ctx: RunContext, opts: PublishOptions): Promise<PublishOutcome> {
  const run = opts.runner ?? defaultRunner;
  const tool = opts.cli ?? 'gh';
  // --no-verify skips the target repo's pre-push hook (e.g. a branch-name check that rejects the
  // factory's `chore/taskcell-…` branch, or a test run). The remote enforces no such rule; this is a
  // local husky gate, redundant with Taskcell's own review + the PR's CI.
  const remote = opts.remote ?? 'origin';
  // The base comes from the context: the same branch the worktree was prepared for, no default here.
  const base = ctx.baseBranch;
  const rebased = await rebaseOntoRemoteBase(run, ctx.worktreePath, {
    remote,
    base,
    branch: ctx.branch,
    log: (line) => ctx.log.info({ branch: ctx.branch }, line),
    ...(opts.authorName !== undefined ? { authorName: opts.authorName } : {}),
    ...(opts.authorEmail !== undefined ? { authorEmail: opts.authorEmail } : {}),
  });
  // A rebase rewrites the commit: callers must use this SHA (review marker, verdict header), not the
  // one commitStage returned. The branch ref, not HEAD: after a failed `rebase --abort` HEAD may be
  // detached mid-rebase while the push still sends the branch.
  const headSha = (await run('git', ['rev-parse', `refs/heads/${ctx.branch}`], ctx.worktreePath).catch(() => '')).trim();
  if (rebased && headSha === '') {
    ctx.log.warn({ branch: ctx.branch }, 'publish: rebased but could not resolve the branch head; the review marker will name the pre-rebase commit');
  }
  const refspec = `refs/heads/${ctx.branch}:refs/heads/${ctx.branch}`;
  const glabPush = tool === 'glab' ? await tokenPushTarget(run, ctx, remote, opts) : undefined;
  if (glabPush !== undefined) {
    await gitPush(run, ['push', '--no-verify', glabPush.url, refspec], ctx.worktreePath, glabPush.token, glabPush.host);
  } else {
    // Ambient credential on purpose: the checkout's persisted extraheader plus an env extraheader sends
    // two Authorization headers (HTTP 400). The PR itself is opened with the token below.
    await gitPush(run, ['push', '--no-verify', '-u', remote, refspec], ctx.worktreePath, undefined);
  }
  const body = [opts.body, droppedCiPathsNote(ctx.droppedCiPaths), droppedRulePathsNote(ctx.droppedRulePaths), ruleFilesFallbackNote(ctx.ruleFilesFallback), rebased ? rebasedNote(remote, base) : undefined]
    .filter((part) => part !== undefined && part !== '').join('\n\n');
  // gh reads the body from a file: one argv string is capped (128 KiB on Linux) and the branch is already pushed.
  const bodyDir = tool === 'gh' ? await mkdtemp(join(tmpdir(), 'vg-pr-body-')) : undefined;
  let out: string;
  try {
    let args: string[];
    if (bodyDir === undefined) {
      args = [
        'mr', 'create',
        '--source-branch', ctx.branch,
        '--target-branch', base,
        '--title', opts.title,
        '--description', neutralizeQuickActions(body),
      ];
    } else {
      const bodyFile = join(bodyDir, 'body.md');
      await writeFile(bodyFile, body);
      args = [
        'pr', 'create',
        '--head', ctx.branch,
        '--base', base,
        '--title', opts.title,
        '--body-file', bodyFile,
      ];
    }
    if (opts.draft !== undefined && opts.draft !== false) args.push('--draft');
    out = await openReview(run, tool, args, ctx, opts);
  } catch (cause) {
    // The push is done: name the branch, since nothing local will once the worktree is removed.
    throw new Error(`Opening the review failed after pushing ${remote}/${ctx.branch}: ${errorMessage(cause)}`, { cause });
  } finally {
    if (bodyDir !== undefined) await rm(bodyDir, { recursive: true, force: true });
  }
  const prUrl =
    out
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('http'))
      .pop() ?? out.trim();
  const extra = opts.appendAfterOpen?.(prUrl);
  if (extra !== undefined && extra !== '') await appendToBody(run, tool, prUrl, `${body}\n\n${extra}`, ctx, opts);
  return { branch: ctx.branch, prUrl, ...(headSha !== '' ? { headSha } : {}) };
}

async function appendToBody(run: CommandRunner, tool: string, prUrl: string, body: string, ctx: RunContext, opts: PublishOptions): Promise<void> {
  let token: string | undefined;
  let dir: string | undefined;
  try {
    if (tool === 'gh') {
      dir = await mkdtemp(join(tmpdir(), 'vg-pr-body-'));
      const file = join(dir, 'body.md');
      await writeFile(file, body);
      token = await resolveToken(opts.tokenProvider, opts.prToken, () => undefined);
      await run('gh', ['pr', 'edit', prUrl, '--body-file', file], ctx.worktreePath, token !== undefined && token !== '' ? { GH_TOKEN: token } : undefined);
    } else {
      await run('glab', ['mr', 'update', prUrl, '--description', neutralizeQuickActions(body)], ctx.worktreePath);
    }
  } catch (cause) {
    ctx.log.warn({ branch: ctx.branch }, `publish: adding the guided review to the PR body failed, leaving the body as opened: ${errorMessage(cause)}`);
  } finally {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    await releaseToken(token);
  }
}
