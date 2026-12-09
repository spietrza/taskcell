import { failureReason } from '../core/errors.js';
import { hasInFlightLabel, hasLabel, NEEDS_REVISION_LABEL, resolveAdds } from '../core/labels.js';
import { GITHUB_RATE_LIMITED_LABEL, GITHUB_REVIEW_LABEL } from '../github-labels.js';
import { commentOnce } from '../approver/publish.js';
import { classifyAuthor, isBotLogin } from '../tasks/comment-trust.js';
import { isFactoryBranch } from '../worktree/manager.js';
import { escapeForComment } from '../approver/act.js';
import { UNKNOWN_RETRIES, UNKNOWN_RETRY_MS, realSleep } from '../approver/approve.js';
import { ciFailedMarker, ciWatchCapMarker, conflictMarker, hasCiFailedMarker, hasConflictMarker, revisionCommits, triedLines } from './pr-feedback.js';
import { requiredChecks } from '../tasks/github.js';
import type { GhRunner } from '../tasks/github.js';

/** Labels meaning the PR is parked (in-flight labels are checked separately; needs-human-review is the reviser's hand-back): a CI-failure comment would pile on. */
const SKIP_LABELS = [NEEDS_REVISION_LABEL, GITHUB_RATE_LIMITED_LABEL, GITHUB_REVIEW_LABEL];
/** CI-failure comments per PR; the next failing head is left to a human. */
const MAX_CI_COMMENTS = 2;
/** Base-conflict comments per PR; the next conflicting head is left to a human. */
const MAX_CONFLICT_COMMENTS = 2;
const MAX_LOG_LINES = 80;
const MAX_LOG_CHARS = 8000;
const LIST_LIMIT = '100';
/** GitHub reports `UNKNOWN` while it computes mergeability: re-reads across the whole sweep (per PR: `UNKNOWN_RETRIES`). */
const SWEEP_UNKNOWN_RETRIES = 6;

interface MergeRead {
  headRefOid: string;
  baseRefName: string;
  mergeStateStatus: string;
}

/** Narrow read of the merge state; `UNKNOWN` is re-read while the PR and the sweep budgets allow. */
async function readMerge(gh: GhRunner, repoSlug: string, number: number, sleep: (ms: number) => Promise<void>, budget: { left: number }): Promise<MergeRead> {
  const read = async (): Promise<MergeRead> => {
    const v = JSON.parse(await gh(['pr', 'view', String(number), '--repo', repoSlug, '--json', 'headRefOid,baseRefName,mergeStateStatus'])) as Partial<MergeRead>;
    return { headRefOid: v.headRefOid ?? '', baseRefName: v.baseRefName ?? '', mergeStateStatus: v.mergeStateStatus ?? 'UNKNOWN' };
  };
  let current = await read();
  for (let i = 0; i < UNKNOWN_RETRIES && budget.left > 0 && current.mergeStateStatus === 'UNKNOWN'; i += 1) {
    budget.left -= 1;
    await sleep(UNKNOWN_RETRY_MS);
    current = await read();
  }
  return current;
}

interface GhPr {
  number: number;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  isCrossRepository: boolean;
  labels?: { name?: string }[];
}

export interface CiWatchContext {
  repoSlug: string;
  dryRun: boolean;
  gh: GhRunner;
  log: (line: string) => void;
  /** Records a per-PR line (`ciFailed`, `conflicted`, `escalated`) or a failure (`failed`). */
  report: { ciFailed: string[]; conflicted: string[]; escalated: string[]; failed: string[] };
  /** Test seam: the wait between re-reads of an `UNKNOWN` mergeStateStatus. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * The bot `gh` acts as, when the caller's reviser trusts its `needs revision` (the Local hub's App, which it lists as a
   * factory bot). An App token has no `api user`, so this replaces the user-token check. Default: a user token is required.
   */
  trustedBot?: string;
}

/** Log text is agent-influenced: neutralise HTML comments and fence breaks, then keep the tail. */
export function ciLogTail(log: string): string {
  const escaped = log.replaceAll('<!--', '<\\!--').replaceAll('```', '``​`');
  const tail = escaped.split('\n').slice(-MAX_LOG_LINES).join('\n');
  const sliced = tail.slice(-MAX_LOG_CHARS);
  // A cut mid-line leaves a partial first line (possibly a bare fence opener): drop it.
  return sliced.length < tail.length && tail[tail.length - sliced.length - 1] !== '\n' ? sliced.slice(sliced.indexOf('\n') + 1) : sliced;
}

const runIdOf = (link: string | undefined): string | undefined => /\/actions\/runs\/(\d+)(?:\/|$)/.exec(link ?? '')?.[1];

async function failedLog(repoSlug: string, id: string, gh: GhRunner): Promise<string | undefined> {
  try {
    const out = await gh(['run', 'view', id, '--repo', repoSlug, '--log-failed']);
    return out.trim() === '' ? undefined : ciLogTail(out);
  } catch {
    return undefined;
  }
}

async function commentBody(repoSlug: string, sha: string, failed: { name: string; link?: string }[], gh: GhRunner): Promise<string> {
  const parts = [`## CI failed on ${sha.slice(0, 7)}`, '', 'Required checks failed on the current head:', ''];
  for (const check of failed) parts.push(check.link ? `- ${check.name}: ${check.link}` : `- ${check.name}`);
  const logs: string[] = [];
  const seen = new Set<string>();
  for (const check of failed) {
    const id = runIdOf(check.link);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const tail = await failedLog(repoSlug, id, gh);
    if (tail !== undefined) logs.push(`Failed log of ${check.name}:\n\n\`\`\`\n${tail}\n\`\`\``);
  }
  return [...parts, ...(logs.length > 0 ? ['', ...logs] : []), '', ciFailedMarker(sha)].join('\n');
}

/**
 * Add `needs revision`, creating it first when the repo lacks it (`--add-label` fails on a missing label, and
 * resolveAdds creates only labels with a legacy twin). No `--force`: an existing label keeps its colour.
 */
async function addNeedsRevision(gh: GhRunner, repoSlug: string, number: number): Promise<string> {
  const [label = NEEDS_REVISION_LABEL] = await resolveAdds([NEEDS_REVISION_LABEL], repoSlug, gh);
  const add = (): Promise<string> => gh(['pr', 'edit', String(number), '--repo', repoSlug, '--add-label', label]);
  await add().catch(async (error: unknown) => {
    if (!/not found/i.test(failureReason(error))) throw error;
    await gh(['label', 'create', label, '--repo', repoSlug]).catch(() => undefined);
    await add();
  });
  return label;
}

/** Bodies of the comments on the PR from authors the reviser trusts. */
async function trustedBodies(repoSlug: string, number: number, gh: GhRunner): Promise<string[]> {
  type C = { body?: string; author?: { login?: string } | null; authorAssociation?: string; viewerDidAuthor?: boolean };
  const view = JSON.parse(await gh(['pr', 'view', String(number), '--repo', repoSlug, '--json', 'comments'])) as { comments?: C[] };
  return (view.comments ?? []).filter((c) => c.viewerDidAuthor === true || classifyAuthor(c.author?.login ?? '', c.authorAssociation ?? '') !== 'untrusted').map((c) => c.body ?? '');
}

/**
 * The CI watch's cap was reached: one comment per cap (`ci` or `base`) listing what was tried, then `taskcell:needs-human-review`
 * (never `needs revision`). The comment is posted once; later ticks add nothing. The prose avoids the word the reviser reads as a merge-only ask.
 */
async function escalate(ctx: CiWatchContext, pr: GhPr, bodies: string[], which: 'ci' | 'base', head: string, found: string[]): Promise<boolean> {
  const { repoSlug, dryRun, gh, log, report } = ctx;
  const id = `${repoSlug}#${pr.number}`;
  const line = `${id}: CI watch gave up on ${head.slice(0, 7)} (${which})`;
  if (dryRun) {
    log(`resume-rate-limited ${id}: would comment "${line}" and add ${GITHUB_REVIEW_LABEL} (dry-run)`);
    report.escalated.push(`${line} (dry-run)`);
    return true;
  }
  const [max, what, heading] = which === 'ci'
    ? [MAX_CI_COMMENTS, 'CI-failure comments', 'Failing required checks:']
    : [MAX_CONFLICT_COMMENTS, 'base-merge comments', 'Base:'];
  const body = [
    `## CI watch stopped on ${head.slice(0, 7)}`,
    '',
    `This PR already got ${max} ${what}, so the CI watch will not ask for another revision. A human needs to take over.`,
    '',
    heading,
    '',
    ...found.map((f) => `- ${f}`),
    '',
    'What was tried:',
    '',
    ...triedLines(revisionCommits(bodies)),
    '',
    ciWatchCapMarker(which),
  ].join('\n');
  if (!(await commentOnce(gh, repoSlug, pr.number, ciWatchCapMarker(which), body))) return false;
  const [label = GITHUB_REVIEW_LABEL] = await resolveAdds([GITHUB_REVIEW_LABEL], repoSlug, gh);
  await gh(['pr', 'edit', String(pr.number), '--repo', repoSlug, '--add-label', label]);
  log(`resume-rate-limited ${id}: ci-watch commented and added ${label} (cap reached)`);
  report.escalated.push(line);
  return true;
}

/**
 * A DIRTY PR: one comment per conflicting head, then `needs revision` (re-added when the comment exists without it).
 * Returns false once the conflict cap is reached, so the caller can still look at CI.
 */
async function reviseConflict(ctx: CiWatchContext, pr: GhPr, head: string, base: string): Promise<boolean> {
  const { repoSlug, dryRun, gh, log, report } = ctx;
  const id = `${repoSlug}#${pr.number}`;
  const say = (line: string): void => log(`resume-rate-limited ${id}: ci-watch ${line}`);
  const bodies = await trustedBodies(repoSlug, pr.number, gh);
  if (bodies.filter(hasConflictMarker).length >= MAX_CONFLICT_COMMENTS) {
    say(`skip -> already ${MAX_CONFLICT_COMMENTS} conflict comments, left to a human`);
    // Escalated this tick: the PR is now handed to a human, so CI is not looked at (no `needs revision` after the hand-off).
    return await escalate(ctx, pr, bodies, 'base', head, [escapeForComment(base)]);
  }
  const short = head.slice(0, 7);
  const safeBase = escapeForComment(base);
  const line = `${id}: conflicts with ${safeBase} on ${short}`;
  if (dryRun) {
    log(`resume-rate-limited ${id}: would comment "${line}" and add ${NEEDS_REVISION_LABEL} (dry-run)`);
    report.conflicted.push(`${line} (dry-run)`);
    return true;
  }
  const body = [`## Conflicts with ${safeBase} on ${short}`, '', `This branch conflicts with ${safeBase}. Merge the base into it and resolve the conflicts.`, '', conflictMarker(head)].join('\n');
  const posted = await commentOnce(gh, repoSlug, pr.number, conflictMarker(head), body);
  if (!posted) say('already commented on this head -> re-adding the label');
  const label = await addNeedsRevision(gh, repoSlug, pr.number);
  log(`resume-rate-limited ${id}: ci-watch ${posted ? 'commented and ' : ''}added ${label}`);
  if (posted) report.conflicted.push(line);
  return true;
}

/**
 * Ask for a revision on open same-repo factory PRs that conflict with their base or whose required checks finished with a failure:
 * one comment per failing/conflicting head, then `needs revision`. A conflict goes first (the revise round is merge-only); CI is looked at again on the next head. Needs a user token (the reviser ignores bots).
 */
export async function watchCiFailures(ctx: CiWatchContext): Promise<void> {
  const { repoSlug, dryRun, gh, log, report, sleep = realSleep } = ctx;
  const budget = { left: SWEEP_UNKNOWN_RETRIES };
  const login = ctx.trustedBot ?? (await gh(['api', 'user', '--jq', '.login']).then((out) => out.trim(), () => undefined));
  if (ctx.trustedBot === undefined && (login === undefined || login === '' || isBotLogin(login))) {
    log('resume-rate-limited ci-watch: skipped -> ci-watch needs a user token whose comments the reviser trusts');
    return;
  }
  const prs = (JSON.parse(await gh(['pr', 'list', '--repo', repoSlug, '--state', 'open', '--limit', LIST_LIMIT, '--json', 'number,headRefName,headRefOid,isDraft,isCrossRepository,labels'])) as GhPr[]).filter(
    (pr) => isFactoryBranch(pr.headRefName) && pr.isCrossRepository === false,
  );
  for (const pr of prs) {
    const id = `${repoSlug}#${pr.number}`;
    const say = (line: string): void => log(`resume-rate-limited ${id}: ci-watch ${line}`);
    const labels = (pr.labels ?? []).flatMap((l) => (l.name === undefined ? [] : [l.name]));
    const lower = labels.map((n) => n.toLowerCase());
    if (pr.isDraft || hasInFlightLabel(labels) || SKIP_LABELS.some((l) => hasLabel(lower, l))) continue;
    try {
      const facts = await readMerge(gh, repoSlug, pr.number, sleep, budget).catch((e: unknown) => {
        say(`skip -> PR unreadable: ${failureReason(e)}`);
        return undefined;
      });
      if (facts === undefined) continue;
      if (facts.headRefOid !== '' && facts.headRefOid !== pr.headRefOid) {
        say('skip -> head moved since the list');
        continue;
      }
      const head = facts.headRefOid;
      // UNKNOWN: the conflict state is not known, but red CI can still be handled below.
      if (facts.mergeStateStatus === 'UNKNOWN') say('mergeStateStatus still UNKNOWN, checking CI only');
      else if (facts.mergeStateStatus === 'DIRTY' && (await reviseConflict(ctx, pr, head, facts.baseRefName !== '' ? facts.baseRefName : 'the base'))) continue;
      const checks = await requiredChecks(repoSlug, String(pr.number), gh).catch((e: unknown) => {
        say(`skip -> checks unreadable: ${failureReason(e)}`);
        return undefined;
      });
      if (checks === undefined) continue;
      if (checks.length === 0 || checks.some((c) => c.bucket === 'pending') || !checks.some((c) => c.bucket === 'fail')) {
        say('skip -> no finished failing required checks');
        continue;
      }
      const bodies = await trustedBodies(repoSlug, pr.number, gh);
      if (bodies.filter(hasCiFailedMarker).length >= MAX_CI_COMMENTS) {
        say(`skip -> already ${MAX_CI_COMMENTS} CI-failure comments`);
        await escalate(ctx, pr, bodies, 'ci', head, checks.filter((c) => c.bucket === 'fail').map((c) => c.link ? `${escapeForComment(c.name)}: ${c.link}` : escapeForComment(c.name)));
        continue;
      }
      const line = `${id}: CI failed on ${head.slice(0, 7)}`;
      if (dryRun) {
        log(`resume-rate-limited ${id}: would comment "${line}" and add ${NEEDS_REVISION_LABEL} (dry-run)`);
        report.ciFailed.push(`${line} (dry-run)`);
        continue;
      }
      // A marked head is never labelled again (a revise round that pushed nothing must not be re-run every tick).
      if (bodies.some((b) => b.includes(ciFailedMarker(head)))) {
        say('skip -> already commented on this head');
        continue;
      }
      const body = await commentBody(repoSlug, head, checks.filter((c) => c.bucket === 'fail'), gh);
      // Label first, marker second: a failed label write leaves no marker, so the next tick retries the head.
      const label = await addNeedsRevision(gh, repoSlug, pr.number);
      await commentOnce(gh, repoSlug, pr.number, ciFailedMarker(head), body);
      log(`resume-rate-limited ${id}: ci-watch added ${label} and commented`);
      report.ciFailed.push(line);
    } catch (error) {
      log(`resume-rate-limited ${id}: ci-watch failed -> ${failureReason(error)}`);
      report.failed.push(id);
    }
  }
}
