import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NEEDS_REVISION_LABEL, hasLabel, hasInFlightLabel, sameLabel } from '../core/labels.js';
import { workflowPaths } from '../core/taskcell.js';
import type { GhRunner } from '../tasks/github.js';
import { editPullRequestLabels } from './pr-watch.js';
import { countRevisionRoundsFromFeedback, fetchPullRequestFeedback, reviewBlockingFindings, revisionBudgetResetAt } from './pr-feedback.js';
import { isFactoryPullRequest } from './pr-review.js';
import { hasBlockingFinding, VERDICT_WITHOUT_COMPLETION_NOTE } from './review-prompt.js';
import type { PullRequestForReview } from './pr-review.js';
import { DEFAULT_MAX_ROUNDS } from './revise-pr.js';

const REVIEWING_LABEL = 'taskcell:reviewing'; // the review's own claim, set by the watcher around this very call

const stripToken = (t: string): string => t.replace(/:\d+(?::\d+)?$/, '').replace(/^\.\//, '');
const looksLikePath = (t: string): boolean => t.includes('/') || /^[\w.-]+\.[A-Za-z][\w]{0,5}$/.test(t);

/**
 * True when every blocking finding is on CI config: it names a CI-config path and no other file, so the reviser would drop
 * the edit and no-op. A finding that names a source file as well (e.g. one that breaks a workflow) still has an edit to make.
 */
export function onlyCiConfigFindings(findings: readonly string[]): boolean {
  return findings.length > 0 && findings.every((f) => {
    const paths = f.split(/[\s`'"()[\],;]+/).map(stripToken).filter((t) => t !== '' && looksLikePath(t) && !/^https?:/.test(t));
    return paths.length > 0 && paths.every((p) => workflowPaths([p]).length > 0);
  });
}

/**
 * After a BLOCKING PR review: hand a factory PR to the revise loop by adding `needs revision`. Not when the PR is not the
 * factory's, is already queued or running, is at the revise round cap, or when every blocking finding is on CI config.
 * Returns whether the label was added.
 */
export async function reviseAfterBlockingReview(
  pr: Pick<PullRequestForReview, 'repoSlug' | 'number' | 'labels' | 'author' | 'headRefName' | 'isCrossRepository'>,
  commentBody: string,
  opts: { gh: GhRunner; maxRounds?: number; feedbackAuthors?: readonly string[] | undefined; log?: (line: string) => void; addLabels?: readonly string[] },
): Promise<boolean> {
  const id = `${pr.repoSlug}#${pr.number}`;
  const skip = (why: string): false => {
    opts.log?.(`review-pr ${id}: blocking verdict, not handed to revise (${why})`);
    return false;
  };
  if (!isFactoryPullRequest(pr)) return skip('not a factory PR');
  if (hasLabel(pr.labels, NEEDS_REVISION_LABEL) || hasInFlightLabel(pr.labels.filter((l) => !sameLabel(l, REVIEWING_LABEL)))) return skip('revise already queued or running');
  // The caller saw the BLOCKING verdict: the truncation note (which hides it from extractCommentVerdict) must not hide the findings.
  if (onlyCiConfigFindings(reviewBlockingFindings(commentBody.replace(VERDICT_WITHOUT_COMPLETION_NOTE, '')))) return skip('every blocking finding is on CI config');
  const trust = { feedbackAuthors: opts.feedbackAuthors };
  const fb = await fetchPullRequestFeedback({ repoSlug: pr.repoSlug, number: pr.number }, opts.gh, opts.log);
  const rounds = countRevisionRoundsFromFeedback(fb, trust, revisionBudgetResetAt(fb, trust));
  const maxRounds = opts.maxRounds ?? DEFAULT_MAX_ROUNDS;
  if (rounds >= maxRounds) return skip(`revise round cap ${rounds}/${maxRounds}`);
  const add = [NEEDS_REVISION_LABEL, ...(opts.addLabels ?? [])];
  await editPullRequestLabels(opts.gh, pr.repoSlug, pr.number, { add, ensure: add }, opts.log);
  opts.log?.(`review-pr ${id}: blocking verdict -> ${NEEDS_REVISION_LABEL} (round ${rounds + 1}/${maxRounds})`);
  return true;
}

/**
 * The in-run review still blocks the final diff: the PR opens as a draft and, unless the run budget was the reason
 * the findings stayed open or every one is on CI config, goes to the revise loop.
 */
export function inRunReviewHandOff(reviewText: string | undefined, o: { reviewUnavailable: boolean; budgetSpent: boolean }): { blocking: boolean; handOff: boolean } {
  const blocking = reviewText !== undefined && !o.reviewUnavailable && hasBlockingFinding(reviewText);
  return { blocking, handOff: blocking && !o.budgetSpent && !onlyCiConfigFindings(reviewBlockingFindings(reviewText)) };
}

/** The `max-rounds` the repo's revise caller workflow sets (so the hand-off stops where the reviser does); the default when none is readable. */
export async function reviseMaxRounds(repoPath: string): Promise<number> {
  const dir = join(repoPath, '.github', 'workflows');
  try {
    for (const name of (await readdir(dir)).filter((n) => /^(taskcell|vanguard)-revise\.ya?ml$/.test(n))) {
      const m = /^\s*max-rounds:\s*['"]?(\d+)['"]?\s*$/m.exec(await readFile(join(dir, name), 'utf8'));
      if (m !== null) return Number(m[1]);
    }
  } catch {
    // no workflows directory: the reviser's default applies
  }
  return DEFAULT_MAX_ROUNDS;
}
