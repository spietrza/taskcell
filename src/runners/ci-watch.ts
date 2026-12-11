import { failureReason } from '../core/errors.js';
import { parseMarkers } from '../core/comment-ledger.js';
import { hasInFlightLabel, hasLabel, NEEDS_REVISION_LABEL, resolveAdds, sameLabel } from '../core/labels.js';
import { GITHUB_RATE_LIMITED_LABEL, GITHUB_REVIEW_LABEL } from '../github-labels.js';
import { commentOnce } from '../approver/publish.js';
import { classifyAuthor, isBotLogin } from '../tasks/comment-trust.js';
import { isFactoryBranch } from '../worktree/manager.js';
import { escapeForComment } from '../approver/act.js';
import { UNKNOWN_RETRIES, UNKNOWN_RETRY_MS, realSleep } from '../approver/approve.js';
import { ciFailedMarker, ciRequestMarker, ciWatchCapMarker, conflictMarker, hasCiFailedMarker, hasConflictMarker, revisionCommits, triedLines } from './pr-feedback.js';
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
  /** The hub App's runner and login (`<slug>[bot]`): the stand-in when no user token exists. The reviser admits only this exact login's CI/conflict notes. */
  app?: { gh: GhRunner; login: string };
  /** The login the watch's runner writes as (set by `watchCiFailures`): only its own label events are bound to a head. */
  actor?: string;
  /** Test seam: the wait between re-reads of an `UNKNOWN` mergeStateStatus. */
  sleep?: (ms: number) => Promise<void>;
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

/** The PR's current head, its labels and the bodies of its comments from authors the reviser trusts. */
async function readComments(repoSlug: string, number: number, gh: GhRunner): Promise<{ head: string; labels: string[]; bodies: string[] }> {
  type C = { body?: string; author?: { login?: string } | null; authorAssociation?: string; viewerDidAuthor?: boolean };
  const view = JSON.parse(await gh(['pr', 'view', String(number), '--repo', repoSlug, '--json', 'headRefOid,labels,comments'])) as { headRefOid?: string; labels?: { name?: string }[]; comments?: C[] };
  return {
    head: view.headRefOid ?? '',
    labels: (view.labels ?? []).flatMap((l) => (l.name === undefined ? [] : [l.name])),
    bodies: (view.comments ?? []).filter((c) => c.viewerDidAuthor === true || classifyAuthor(c.author?.login ?? '', c.authorAssociation ?? '') !== 'untrusted').map((c) => c.body ?? ''),
  };
}

/** Bodies of the comments on the PR from authors the reviser trusts. */
const trustedBodies = async (repoSlug: string, number: number, gh: GhRunner): Promise<string[]> => (await readComments(repoSlug, number, gh)).bodies;

/** Heads a revise round already ran on (its `revision` marker names the head): re-labelling one would start a paid round for nothing. */
const handledHeads = (bodies: readonly string[]): Set<string> => new Set(bodies.flatMap((b) => parseMarkers<{ head: string }>('revision', b).map((m) => m.head)));

/** True when a trusted comment already carries `kind`'s marker for this head (the comment write of an earlier tick landed). */
const hasHeadMarker = (kind: 'ci-failed' | 'base-conflict', bodies: readonly string[], head: string): boolean => bodies.some((b) => parseMarkers<string>(kind, b).includes(head));

/** The PR's `labeled` events for `label`, oldest first, as event id and actor login. Throws when the events cannot be read. */
async function labelEvents(ctx: CiWatchContext, number: number, label: string): Promise<{ id: number; actor: string }[]> {
  const out = await ctx.gh(['api', `repos/${ctx.repoSlug}/issues/${number}/events`, '--paginate', '--jq', `.[] | select(.event == "labeled" and .label.name == ${JSON.stringify(label)}) | "\\(.id) \\(.actor.login)"`]);
  return out.trim().split('\n').flatMap((line) => {
    const [id = '', actor = ''] = line.trim().split(' ');
    return /^\d+$/.test(id) && actor !== '' ? [{ id: Number(id), actor }] : [];
  });
}

/**
 * Adds `needs revision`, creating the label when the repo lacks it. The edit goes by PR number, so the head, labels and revision markers
 * are re-read right before it: a revise round that finished meanwhile (new head, or a marker for this one) or a label someone else
 * already applied gets no label. Undefined when skipped.
 * The label event is then bound to the evaluated head (a `ci-request` comment), so the reviser's sweep rejects it once a push landed.
 * Only an event by the watch's own login newer than the edit is bound; a label someone else applied in between is their request and
 * stays unbound. When the binding cannot be written the label comes off again and the call throws: an unbound watch label would
 * skip the head check. The next tick re-evaluates the PR.
 */
async function addRevisionLabel(ctx: CiWatchContext, pr: GhPr, head: string): Promise<string | undefined> {
  const [label = NEEDS_REVISION_LABEL] = await resolveAdds([NEEDS_REVISION_LABEL], ctx.repoSlug, ctx.gh, [NEEDS_REVISION_LABEL]);
  const now = await readComments(ctx.repoSlug, pr.number, ctx.gh);
  if (now.head !== head || handledHeads(now.bodies).has(head) || hasLabel(now.labels, label)) return undefined;
  const before = (await labelEvents(ctx, pr.number, label)).at(-1)?.id ?? 0;
  await ctx.gh(['pr', 'edit', String(pr.number), '--repo', ctx.repoSlug, '--add-label', label]);
  try {
    const after = (await labelEvents(ctx, pr.number, label)).filter((e) => e.id > before);
    const own = after.filter((e) => e.actor === ctx.actor).at(-1);
    if (own === undefined) {
      // Someone else labelled in between: the request is theirs, unbound, and stays.
      if (after.length > 0) return label;
      throw new Error('no label event of the CI watch found');
    }
    await ctx.gh(['pr', 'comment', String(pr.number), '--repo', ctx.repoSlug, '--body', ciRequestMarker(String(own.id), head)]);
  } catch (error) {
    const removed = await ctx.gh(['pr', 'edit', String(pr.number), '--repo', ctx.repoSlug, '--remove-label', label]).then(() => true, () => false);
    throw new Error(`binding ${label} to ${head.slice(0, 7)} failed (${failureReason(error)}); ${removed ? 'label removed' : 'label removal failed too'}`);
  }
  return label;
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
  // Marker first, label second. With the marker already there, the label is added only if it was never applied: a failed
  // write is retried, while a human's removal (a `labeled` event exists) is left alone.
  if (!(await commentOnce(gh, repoSlug, pr.number, ciWatchCapMarker(which), body))) {
    // Only a label applied since the (trusted) cap comment belongs to this hand-off; an outsider's later copy of the marker does not move it.
    // an earlier add (e.g. a reviser hand-back) a maintainer cleared does not count.
    const marker = ciWatchCapMarker(which);
    const capAt = (await gh(['api', `repos/${repoSlug}/issues/${pr.number}/comments`, '--paginate', '--jq', `.[] | select((.body | contains(${JSON.stringify(marker)})) and ((.author_association | IN("OWNER", "MEMBER", "COLLABORATOR")) or .user.type == "Bot")) | .created_at`])).trim().split('\n').map(Date.parse).filter((t) => !Number.isNaN(t)).at(-1) ?? 0;
    const events = await gh(['api', `repos/${repoSlug}/issues/${pr.number}/events`, '--paginate', '--jq', '.[] | select(.event == "labeled") | "\\(.label.name) \\(.created_at)"']);
    const applied = events.split('\n').some((line) => {
      const cut = line.trim().lastIndexOf(' ');
      return cut > 0 && sameLabel(line.trim().slice(0, cut), GITHUB_REVIEW_LABEL) && Date.parse(line.trim().slice(cut + 1)) >= capAt;
    });
    if (applied) return false;
  }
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
  if (handledHeads(bodies).has(head)) {
    say('skip -> the reviser already handled this head');
    return true;
  }
  // This head's comment landed on an earlier tick but its label did not: retry the label before the cap is counted.
  const pending = hasHeadMarker('base-conflict', bodies, head);
  if (!pending && bodies.filter(hasConflictMarker).length >= MAX_CONFLICT_COMMENTS) {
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
  const posted = pending ? false : await commentOnce(gh, repoSlug, pr.number, conflictMarker(head), body);
  if (!posted) say('already commented on this head -> re-adding the label');
  const label = await addRevisionLabel(ctx, pr, head);
  if (label === undefined) {
    say('skip -> the head moved or was revised meanwhile, no label');
    return true;
  }
  log(`resume-rate-limited ${id}: ci-watch ${posted ? 'commented and ' : ''}added ${label}`);
  if (posted) report.conflicted.push(line);
  return true;
}

/**
 * Ask for a revision on open same-repo factory PRs that conflict with their base or whose required checks finished with a failure:
 * one comment per failing/conflicting head, then `needs revision`. A conflict goes first (the revise round is merge-only); CI is looked at again on the next head. Needs a user token (the reviser ignores bots).
 */
export async function watchCiFailures(input: CiWatchContext): Promise<void> {
  const budget = { left: SWEEP_UNKNOWN_RETRIES };
  const login = await input.gh(['api', 'user', '--jq', '.login']).then((out) => out.trim(), () => undefined);
  const noUser = login === undefined || login === '' || isBotLogin(login);
  // No user token: the hub App stands in (the reviser admits only its exact login's CI/conflict notes).
  if (noUser && input.app === undefined) {
    input.log('resume-rate-limited ci-watch: skipped -> ci-watch needs a user token whose comments the reviser trusts, or the hub App');
    return;
  }
  const ctx: CiWatchContext = noUser && input.app !== undefined ? { ...input, gh: input.app.gh, actor: input.app.login } : { ...input, actor: login ?? '' };
  const { repoSlug, dryRun, gh, log, report, sleep = realSleep } = ctx;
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
        say(`failed -> PR unreadable: ${failureReason(e)}`);
        report.failed.push(id);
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
        say(`failed -> checks unreadable: ${failureReason(e)}`);
        report.failed.push(id);
        return undefined;
      });
      if (checks === undefined) continue;
      if (checks.length === 0 || checks.some((c) => c.bucket === 'pending') || !checks.some((c) => c.bucket === 'fail')) {
        say('skip -> no finished failing required checks');
        continue;
      }
      const bodies = await trustedBodies(repoSlug, pr.number, gh);
      if (handledHeads(bodies).has(head)) {
        say('skip -> the reviser already handled this head');
        continue;
      }
      // This head's comment landed on an earlier tick but its label did not: retry the label before the cap is counted.
      const pending = hasHeadMarker('ci-failed', bodies, head);
      if (!pending && bodies.filter(hasCiFailedMarker).length >= MAX_CI_COMMENTS) {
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
      const posted = pending ? false : await commentOnce(gh, repoSlug, pr.number, ciFailedMarker(head), await commentBody(repoSlug, head, checks.filter((c) => c.bucket === 'fail'), gh));
      if (!posted) say('already commented on this head -> re-adding the label');
      const label = await addRevisionLabel(ctx, pr, head);
      if (label === undefined) {
        say('skip -> the head moved or was revised meanwhile, no label');
        continue;
      }
      log(`resume-rate-limited ${id}: ci-watch ${posted ? 'commented and ' : ''}added ${label}`);
      if (posted) report.ciFailed.push(line);
    } catch (error) {
      log(`resume-rate-limited ${id}: ci-watch failed -> ${failureReason(error)}`);
      report.failed.push(id);
    }
  }
}
