// A blocking review of a factory PR hands the PR to revise by itself: the `needs revision` label, within the round cap.
import { appendFile } from 'node:fs/promises';
import { NEEDS_REVISION_LABEL, currentLabel, resolveAdds } from '../core/labels.js';
import { readEnv } from '../core/env.js';
import { isCiConfigPath } from '../sandbox/copy-back.js';
import { isFactoryBranch } from '../worktree/manager.js';
import { DEFAULT_MAX_ROUNDS, countRevisionRoundsFromFeedback, fetchPullRequestFeedback, revisionBudgetResetAt, revisionCapNoticeAt, reviewBlockingFindings } from './pr-feedback.js';
import { labelNames } from './review-prompt.js';
import { GITHUB_REVIEW_LABEL } from '../github-labels.js';
import { FACTORY_REVIEW_AUTHOR, parsePullRequestUrl, soleReviewMarkerSha } from './pr-review.js';
import { parseMarkers } from '../core/comment-ledger.js';
import type { PullRequestFeedback } from './pr-feedback.js';
import type { GhRunner } from '../tasks/github.js';
import type { GhPullRequestView, ReviewPullRequestResult } from './pr-review.js';

// A repo path: a token with a dot-extension (a root file such as package.json counts) or under `.github/` / `.gitlab`. Prose such as `CI/CD` or `push/pull` has no extension.
const REPO_PATH_RE = /^(?:\.github\/|\.gitlab)|^(?:[\w.-]+\/)*[\w.-]*\.[A-Za-z][A-Za-z0-9]*$/;

/** A factory-authored PR: a same-repo factory branch opened by a bot. */
export function isFactoryAuthored(pr: { author: string; headRefName: string; isCrossRepository: boolean }): boolean {
  return /\[bot\]$|^app\/|^github-actions$/.test(pr.author) && !pr.isCrossRepository && isFactoryBranch(pr.headRefName);
}

/** The opener App's slug(s) of a factory PR (`app/<slug>` in `gh pr view`): its reviews arrive under the bare slug. */
export function openerAppSlugs(author: string): string[] {
  return author.startsWith('app/') ? [author.slice(4).toLowerCase()] : [];
}

/**
 * The round cap the repo's own revise caller passes (`max-rounds: 'N'`), else the built-in default; undefined when the
 * workflow cannot be read. Revise stays the authority: this only spares a label (and a refusal notice) at a spent budget.
 */
export async function reviseMaxRounds(gh: GhRunner, repoSlug: string): Promise<number | undefined> {
  let readAny = false;
  for (const name of ['taskcell-revise.yml', 'vanguard-revise.yml', 'taskcell-revise.yaml', 'vanguard-revise.yaml']) {
    let text: string;
    try {
      text = await gh(['api', `repos/${repoSlug}/contents/.github/workflows/${name}`, '-H', 'Accept: application/vnd.github.raw']);
    } catch {
      continue;
    }
    readAny = true;
    const n = Number(/^\s*max-rounds:\s*['"]?(\d+)/m.exec(text)?.[1]);
    return n > 0 ? n : DEFAULT_MAX_ROUNDS;
  }
  return readAny ? DEFAULT_MAX_ROUNDS : undefined;
}

/** Repo paths a finding names (backticks, parentheses, `:line` suffixes and trailing punctuation dropped). */
function pathsOf(finding: string): string[] {
  return finding.split(/[\s`'"()[\],;]+/).map((t) => t.replace(/:\d+(?::\d+)?$/, '').replace(/[.:]+$/, '')).filter((t) => REPO_PATH_RE.test(t));
}

/** The text of the review's blocking section(s): from a `Blocking` heading to the next heading at its level or above. */
function blockingSectionText(body: string): string {
  const out: string[] = [];
  let level = 0;
  for (const line of body.split('\n')) {
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h !== null && h[1]!.length <= (level || 6)) level = /^(?:\d+[.)]\s*)?blocking\b/i.test(h[2]!.trim()) ? h[1]!.length : 0;
    else if (level > 0) out.push(line);
  }
  return out.join('\n');
}

/**
 * True when every blocking finding names CI-config paths only: a revision cannot change those, so it would only fail.
 * When no finding title names a path (each path sits in a detail line below), the blocking section's paths decide; a
 * pathless finding beside one that names its path has no evidence of its own and keeps the hand-off.
 */
export function blockingOnlyOnCiConfig(commentBody: string): boolean {
  const findings = reviewBlockingFindings(commentBody);
  if (findings.length === 0) return false;
  const onlyCi = (paths: string[]): boolean => paths.length > 0 && paths.every(isCiConfigPath);
  if (findings.every((f) => pathsOf(f).length === 0)) return onlyCi(pathsOf(blockingSectionText(commentBody)));
  return findings.every((f) => onlyCi(pathsOf(f)));
}

/** Capture routing labels before publication. Only run the returned edit after the verdict posts. */
export async function prepareBlockedHandoff(prUrl: string, commentBody: string, gh: GhRunner, log: (line: string) => void = console.log): Promise<(() => Promise<boolean>) | undefined> {
  try {
    const target = parsePullRequestUrl(prUrl);
    const fields = 'author,headRefName,headRefOid,isCrossRepository,isDraft,labels';
    const view = JSON.parse(await gh(['pr', 'view', String(target.number), '--repo', target.repoSlug, '--json', fields])) as GhPullRequestView;
    // The branch may already have moved before our first read. Incomplete reviews have no marker.
    if (!view.isDraft || !view.headRefOid || soleReviewMarkerSha(commentBody) !== view.headRefOid) return undefined;
    const pr = {
      ...target,
      author: view.author?.login ?? '',
      headRefName: view.headRefName ?? '',
      headRefOid: view.headRefOid,
      isCrossRepository: view.isCrossRepository !== false,
      labels: labelNames(view.labels),
    };
    return () => handOffBlockingReview({ pr, commentBody, verdict: 'blocking' }, gh, log, undefined, true);
  } catch (error) {
    log(`implement ${prUrl}: revise hand-off failed (${error instanceof Error ? error.message : String(error)}); left for a human`);
    return undefined;
  }
}

type HandoffReview = Pick<ReviewPullRequestResult, 'commentBody' | 'verdict' | 'skipped'> & {
  pr: Pick<ReviewPullRequestResult['pr'], 'repoSlug' | 'number' | 'author' | 'headRefName' | 'headRefOid' | 'isCrossRepository' | 'labels'>;
};

const isRouting = (label: string): boolean => /^(?:taskcell|vanguard):/.test(label) || label === NEEDS_REVISION_LABEL || currentLabel(label) !== label || label === 'ready for taskcell review';
const routingOf = (labels: readonly string[]): string => labels.filter(isRouting).map(currentLabel).sort().join('\n');

const DISAGREEMENT_NOTICE = 'The reviewer and the reviser disagree on the same head: a revision answered the blocking findings without pushing, and the re-review still blocks. Not handing this back to revise; a human must decide. A new push, or a manual `needs revision` label, starts another round.';
const bareLogin = (login: string): string => login.toLowerCase().replace(/\[bot\]$/, '');

/**
 * The reviewer and the reviser disagree on this head: a factory review of the head is followed by a no-change Revision
 * Summary (its revision marker names the head, which a pushed round's does not) by the factory's own identity, and this
 * re-review blocks again. `alreadyPosted`: the notice already follows that summary, so a forced re-review adds no second one.
 */
function disagreesOnHead(items: PullRequestFeedback['items'], pr: HandoffReview['pr']): { alreadyPosted: boolean } | undefined {
  const reviser = new Set(['github-actions', ...openerAppSlugs(pr.author)]);
  const factory = (i: PullRequestFeedback['items'][number]): boolean => i.authorIsBot === true && reviser.has(bareLogin(i.author));
  const reviews = items.filter((i) => i.source === 'review' && bareLogin(i.author) === FACTORY_REVIEW_AUTHOR && soleReviewMarkerSha(i.body) === pr.headRefOid);
  const summaries = items
    .filter((i) => i.source === 'comment' && factory(i) && i.body.includes('## Revision Summary') && parseMarkers<{ head: string }>('revision', i.body).some((m) => m.head === pr.headRefOid))
    .filter((i) => reviews.some((r) => r.createdAt <= i.createdAt));
  const last = summaries.map((i) => i.createdAt).sort().at(-1);
  if (last === undefined) return undefined;
  return { alreadyPosted: items.some((i) => i.source === 'comment' && factory(i) && i.body === DISAGREEMENT_NOTICE && i.createdAt >= last) };
}

/**
 * After a posted `Verdict: BLOCKING` on a factory PR (same-repo factory branch, bot author), adds `needs revision`.
 * Revise owns the round cap and budget (it hands an at-cap PR back with a notice); this skips a PR revise already
 * refused at this head (a cap notice newer than the head commit, no budget reset since) or whose budget is spent. Also not when the review was
 * not posted, every blocking finding is on CI config, or the head or routing labels changed since the review started.
 * The label is bound to the reviewed head by revise itself: it answers only the blocking review of the current head.
 * Records the PR in TASKCELL_HANDOFF_FILE when set, so a workflow step can re-fire the label with a workflow-triggering token.
 * `maxRounds`: the cap of the revise runner that will consume the label (the hub's own); omitted, the repo's Actions revise caller is read. `draftOnly` also requests human review.
 */
export async function handOffBlockingReview(result: HandoffReview, gh: GhRunner, log: (line: string) => void, maxRounds?: number, draftOnly = false): Promise<boolean> {
  const { pr } = result;
  const id = `${pr.repoSlug}#${pr.number}`;
  if (result.verdict !== 'blocking' || result.skipped === true || pr.headRefOid === '') return false;
  if (!isFactoryAuthored(pr)) return false;
  if (blockingOnlyOnCiConfig(result.commentBody)) {
    log(`review-pr ${id}: blocking findings are all on CI config -> no revise hand-off`);
    return false;
  }
  try {
    const fb = await fetchPullRequestFeedback({ repoSlug: pr.repoSlug, number: pr.number }, gh, log);
    const opts = { botLogins: [...openerAppSlugs(pr.author).map((slug) => `${slug}[bot]`), ...(pr.author.startsWith('app/') ? [] : [pr.author])] };
    const stop = disagreesOnHead(fb.items, pr);
    const capAt = revisionCapNoticeAt(fb, opts);
    const resetAt = revisionBudgetResetAt(fb, opts);
    if (!stop && capAt !== undefined && capAt > fb.headCommittedDate && resetAt === undefined) {
      log(`review-pr ${id}: revise already refused this head at its cap -> left for a human`);
      return false;
    }
    // A spent budget (counted as revise counts it, with the caller's cap) gets no label: revise would only refuse it.
    // Unreadable cap: label anyway, revise decides. A reset only revise's wider trust sees errs toward a human.
    const cap = maxRounds ?? (await reviseMaxRounds(gh, pr.repoSlug));
    if (!stop && cap !== undefined && countRevisionRoundsFromFeedback(fb, opts, resetAt) >= cap) {
      log(`review-pr ${id}: revision budget spent -> left for a human`);
      return false;
    }
    // Create the label first: the freshness check below must be the last read before the PR edit.
    const [label = NEEDS_REVISION_LABEL] = await resolveAdds([stop ? GITHUB_REVIEW_LABEL : NEEDS_REVISION_LABEL], pr.repoSlug, gh, [stop ? GITHUB_REVIEW_LABEL : NEEDS_REVISION_LABEL]);
    const extra = draftOnly ? await resolveAdds([GITHUB_REVIEW_LABEL], pr.repoSlug, gh, [GITHUB_REVIEW_LABEL]) : [];
    const now = JSON.parse(await gh(['pr', 'view', String(pr.number), '--repo', pr.repoSlug, '--json', 'headRefOid,labels,isDraft'])) as GhPullRequestView;
    if (draftOnly && !now.isDraft) return false;
    if (now.headRefOid !== pr.headRefOid || routingOf(labelNames(now.labels)) !== routingOf(pr.labels)) {
      log(`review-pr ${id}: head or routing labels changed during the review -> no revise hand-off`);
      return false;
    }
    if (stop) {
      await gh(['pr', 'edit', String(pr.number), '--repo', pr.repoSlug, '--add-label', label]);
      if (!stop.alreadyPosted) await gh(['pr', 'comment', String(pr.number), '--repo', pr.repoSlug, '--body', DISAGREEMENT_NOTICE]);
      log(`review-pr ${id}: blocking re-review on a head revise answered without a push -> needs-human-review`);
      return false;
    }
    await gh(['pr', 'edit', String(pr.number), '--repo', pr.repoSlug, '--add-label', [label, ...extra].join(',')]);
    const file = readEnv('TASKCELL_HANDOFF_FILE');
    // The reviewed head goes with the number: the re-fire step skips a PR whose head moved since.
    if (file) await appendFile(file, `${pr.number} ${pr.headRefOid}\n`);
    log(`review-pr ${id}: blocking review -> ${label}`);
    return true;
  } catch (error) {
    log(`review-pr ${id}: revise hand-off failed (${error instanceof Error ? error.message : String(error)}); left for a human`);
    return false;
  }
}
