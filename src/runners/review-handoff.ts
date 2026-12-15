// A blocking review of a factory PR hands the PR to revise by itself: the `needs revision` label, within the round cap.
import { NEEDS_REVISION_LABEL, currentLabel } from '../core/labels.js';
import { isCiConfigPath } from '../sandbox/copy-back.js';
import { isFactoryBranch } from '../worktree/manager.js';
import { editPullRequestLabels } from './pr-watch.js';
import { DEFAULT_MAX_ROUNDS, countRevisionRoundsFromFeedback, fetchPullRequestFeedback, revisionBudgetResetAt, reviewBlockingFindings } from './pr-feedback.js';
import { labelNames } from './review-prompt.js';
import type { GhRunner } from '../tasks/github.js';
import type { ReviewPullRequestResult } from './pr-review.js';

// A repo path: a token with a dot-extension (a root file such as package.json counts) or under `.github/` / `.gitlab`. Prose such as `CI/CD` or `push/pull` has no extension.
const REPO_PATH_RE = /^(?:\.github\/|\.gitlab)|^(?:[\w.-]+\/)*[\w.-]*\.[A-Za-z][A-Za-z0-9]*$/;

/** A factory-authored PR: a same-repo factory branch opened by a bot. */
export function isFactoryAuthored(pr: { author: string; headRefName: string; isCrossRepository: boolean }): boolean {
  return /\[bot\]$|^app\/|^github-actions$/.test(pr.author) && !pr.isCrossRepository && isFactoryBranch(pr.headRefName);
}

/** The revise round cap the repo's own revise caller passes (`max-rounds: 'N'`), else the built-in default: hand-off and revise must agree. */
export async function reviseMaxRounds(gh: GhRunner, repoSlug: string): Promise<number> {
  for (const name of ['taskcell-revise.yml', 'vanguard-revise.yml', 'taskcell-revise.yaml', 'vanguard-revise.yaml']) {
    try {
      const text = await gh(['api', `repos/${repoSlug}/contents/.github/workflows/${name}`, '-H', 'Accept: application/vnd.github.raw']);
      const n = Number(/^\s*max-rounds:\s*['"]?(\d+)/m.exec(text)?.[1]);
      return n > 0 ? n : DEFAULT_MAX_ROUNDS;
    } catch {
      // not this file
    }
  }
  return DEFAULT_MAX_ROUNDS;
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
 * Not when: the review was not posted, the round cap is reached, every blocking finding is on CI config, or the PR head
 * or routing labels changed since the review started. Returns whether the label was added.
 */
export async function handOffBlockingReview(result: ReviewPullRequestResult, gh: GhRunner, log: (line: string) => void, maxRounds?: number): Promise<boolean> {
  const { pr } = result;
  const id = `${pr.repoSlug}#${pr.number}`;
  if (result.verdict !== 'blocking' || result.skipped === true || pr.headRefOid === '') return false;
  if (!isFactoryAuthored(pr)) return false;
  if (blockingOnlyOnCiConfig(result.commentBody)) {
    log(`review-pr ${id}: blocking findings are all on CI config -> no revise hand-off`);
    return false;
  }
  try {
    const bot = pr.author.startsWith('app/') ? `${pr.author.slice(4)}[bot]` : pr.author;
    const fb = await fetchPullRequestFeedback({ repoSlug: pr.repoSlug, number: pr.number }, gh, log);
    const opts = { botLogins: [bot] };
    const cap = maxRounds ?? (await reviseMaxRounds(gh, pr.repoSlug));
    if (countRevisionRoundsFromFeedback(fb, opts, revisionBudgetResetAt(fb, opts)) >= cap) {
      log(`review-pr ${id}: revision cap reached -> left for a human`);
      return false;
    }
    const now = JSON.parse(await gh(['pr', 'view', String(pr.number), '--repo', pr.repoSlug, '--json', 'headRefOid,labels'])) as { headRefOid?: string; labels?: Array<{ name?: string }> };
    const labels = labelNames(now.labels);
    if (now.headRefOid !== pr.headRefOid || routingOf(labels) !== routingOf(pr.labels)) {
      log(`review-pr ${id}: head or routing labels changed during the review -> no revise hand-off`);
      return false;
    }
    await editPullRequestLabels(gh, pr.repoSlug, pr.number, { add: [NEEDS_REVISION_LABEL], ensure: [NEEDS_REVISION_LABEL] }, log);
    log(`review-pr ${id}: blocking review -> ${NEEDS_REVISION_LABEL}`);
    return true;
  } catch (error) {
    log(`review-pr ${id}: revise hand-off failed (${error instanceof Error ? error.message : String(error)}); left for a human`);
    return false;
  }
}
