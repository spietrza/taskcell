// A blocking review of a factory PR hands the PR to revise by itself: the `needs revision` label, within the round cap.
import { appendFile } from 'node:fs/promises';
import { NEEDS_REVISION_LABEL, currentLabel, resolveAdds } from '../core/labels.js';
import { readEnv } from '../core/env.js';
import { isCiConfigPath } from '../sandbox/copy-back.js';
import { isFactoryBranch } from '../worktree/manager.js';
import { fetchPullRequestFeedback, revisionBudgetResetAt, revisionCapNoticeAt, reviewBlockingFindings } from './pr-feedback.js';
import { labelNames } from './review-prompt.js';
import type { GhRunner } from '../tasks/github.js';
import type { ReviewPullRequestResult } from './pr-review.js';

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

/** Repo paths a finding names (backticks, parentheses, `:line` suffixes and trailing punctuation dropped). */
function pathsOf(finding: string): string[] {
  return finding.split(/[\s`'"()[\],;]+/).map((t) => t.replace(/:\d+(?::\d+)?$/, '').replace(/[.:]+$/, '')).filter((t) => REPO_PATH_RE.test(t));
}

/** True when every blocking finding names CI-config paths only: a revision cannot change those, so it would only fail. */
export function blockingOnlyOnCiConfig(commentBody: string): boolean {
  const findings = reviewBlockingFindings(commentBody);
  return findings.length > 0 && findings.every((f) => {
    const paths = pathsOf(f);
    return paths.length > 0 && paths.every(isCiConfigPath);
  });
}

const isRouting = (label: string): boolean => /^(?:taskcell|vanguard):/.test(label) || label === NEEDS_REVISION_LABEL || currentLabel(label) !== label || label === 'ready for taskcell review';
const routingOf = (labels: readonly string[]): string => labels.filter(isRouting).map(currentLabel).sort().join('\n');

/**
 * After a posted `Verdict: BLOCKING` on a factory PR (same-repo factory branch, bot author), adds `needs revision`.
 * Revise owns the round cap and budget (it hands an at-cap PR back with a notice); this only skips a PR revise already
 * refused at this head (a cap notice newer than the head commit, no budget reset since). Also not when the review was
 * not posted, every blocking finding is on CI config, or the head or routing labels changed since the review started.
 * The label is bound to the reviewed head by revise itself: it answers only the blocking review of the current head.
 * Records the PR in TASKCELL_HANDOFF_FILE when set, so a workflow step can re-fire the label with a workflow-triggering token.
 */
export async function handOffBlockingReview(result: ReviewPullRequestResult, gh: GhRunner, log: (line: string) => void): Promise<boolean> {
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
    const capAt = revisionCapNoticeAt(fb, opts);
    if (capAt !== undefined && capAt > fb.headCommittedDate && revisionBudgetResetAt(fb, opts) === undefined) {
      log(`review-pr ${id}: revise already refused this head at its cap -> left for a human`);
      return false;
    }
    // Create the label first: the freshness check below must be the last read before the PR edit.
    const [label = NEEDS_REVISION_LABEL] = await resolveAdds([NEEDS_REVISION_LABEL], pr.repoSlug, gh, [NEEDS_REVISION_LABEL]);
    const now = JSON.parse(await gh(['pr', 'view', String(pr.number), '--repo', pr.repoSlug, '--json', 'headRefOid,labels'])) as { headRefOid?: string; labels?: Array<{ name?: string }> };
    if (now.headRefOid !== pr.headRefOid || routingOf(labelNames(now.labels)) !== routingOf(pr.labels)) {
      log(`review-pr ${id}: head or routing labels changed during the review -> no revise hand-off`);
      return false;
    }
    await gh(['pr', 'edit', String(pr.number), '--repo', pr.repoSlug, '--add-label', label]);
    const file = readEnv('TASKCELL_HANDOFF_FILE');
    if (file) await appendFile(file, `${pr.number}\n`);
    log(`review-pr ${id}: blocking review -> ${label}`);
    return true;
  } catch (error) {
    log(`review-pr ${id}: revise hand-off failed (${error instanceof Error ? error.message : String(error)}); left for a human`);
    return false;
  }
}
