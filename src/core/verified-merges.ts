/** `stats` verified merge rate: merged factory PRs whose last review verdict was clean on the merged head (or on a head that differs only by base-branch merges). */
import { classifyAuthor } from '../tasks/comment-trust.js';
import type { GhRunner } from '../tasks/github.js';
import { extractCommentVerdict, VERDICT_WITHOUT_COMPLETION_NOTE } from '../runners/review-prompt.js';
import { FACTORY_REVIEW_AUTHOR, soleReviewMarkerSha } from '../runners/pr-review.js';
import { parsePrUrl } from './lead-time-github.js';

export interface VerifiedMergeRow {
  prUrl: string;
  /** The PR's head when it merged. */
  mergedHeadSha: string;
  /** Head named by the last published `taskcell-pr-review` marker; absent when none was published (or the PR's reviews could not be read). */
  reviewedSha?: string;
  /** That last verdict was clean. */
  clean: boolean;
  /** Merged head equals the reviewed head, or follows it only by merges of the base branch. */
  verified: boolean;
}

export interface VerifiedMergeReport {
  merged: number;
  verified: number;
  rows: VerifiedMergeRow[];
}

interface Author { login?: string }
interface PrView {
  state?: string;
  headRefOid?: string;
  baseRefName?: string;
  reviews?: Array<{ author?: Author | null; authorAssociation?: string; body?: string | null; state?: string; submittedAt?: string }> | null;
  comments?: Array<{ author?: Author | null; authorAssociation?: string; body?: string | null; createdAt?: string }> | null;
}
interface PrCommit { sha: string; parents?: Array<{ sha: string }> }
interface Compare { status?: string; files?: Array<{ filename: string }> }

/** The last published marker verdict from trusted authors: the marker's head SHA and whether the verdict was clean. */
export function lastPublishedReview(view: PrView, allowedAuthors: readonly string[] = [FACTORY_REVIEW_AUTHOR]): { sha: string; clean: boolean } | undefined {
  const entries = [
    ...(view.reviews ?? []).map((r) => ({ at: r.submittedAt ?? '', a: r, body: r.body ?? '', changes: r.state === 'CHANGES_REQUESTED' })),
    ...(view.comments ?? []).map((c) => ({ at: c.createdAt ?? '', a: c, body: c.body ?? '', changes: false })),
  ]
    .filter((e) => classifyAuthor(e.a.author?.login ?? '', e.a.authorAssociation ?? '', { allowedAuthors }) !== 'untrusted')
    .flatMap((e) => {
      const sha = soleReviewMarkerSha(e.body);
      return sha === undefined ? [] : [{ at: e.at, sha, clean: !e.changes && extractCommentVerdict(e.body.replace(VERDICT_WITHOUT_COMPLETION_NOTE, '')) === 'clean' }];
    })
    .sort((x, y) => x.at.localeCompare(y.at));
  const last = entries.at(-1);
  return last === undefined ? undefined : { sha: last.sha, clean: last.clean };
}

const sameSha = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

/**
 * Whether the merged head follows `reviewedSha` only by merges of the base branch: the PR's commit list ends at the
 * merged head, every commit after the reviewed one is a two-parent merge whose first parent is the previous commit and
 * whose second parent is already on the base branch, and the merge changed no file the base side does not differ in.
 */
async function onlyBaseMerges(slug: string, base: string, commits: readonly PrCommit[], reviewedSha: string, mergedHead: string, gh: GhRunner): Promise<boolean> {
  const i = commits.findIndex((c) => sameSha(c.sha, reviewedSha));
  if (i < 0 || commits.at(-1)?.sha !== mergedHead) return false;
  const compare = async (a: string, b: string): Promise<Compare> => JSON.parse(await gh(['api', `repos/${slug}/compare/${a}...${b}`])) as Compare;
  const names = (c: Compare): Set<string> => new Set((c.files ?? []).map((f) => f.filename));
  for (let j = i + 1; j < commits.length; j++) {
    const merge = commits[j]!;
    const [own, other] = merge.parents ?? [];
    if (merge.parents?.length !== 2 || own === undefined || other === undefined || own.sha !== commits[j - 1]!.sha) return false;
    // The second parent must already be on the base branch (an ancestor of, or equal to, its tip).
    const onBase = (await compare(other.sha, base)).status;
    if (onBase !== 'ahead' && onBase !== 'identical') return false;
    // A clean merge only changes files where the PR side and the base side differ, and leaves the base's version alone in files the PR never touched.
    const baseSideDiff = names(await compare(own.sha, other.sha));
    const mergeDiff = names(await compare(own.sha, merge.sha));
    const fromBase = names(await compare(other.sha, merge.sha));
    const prSideDiff = names(await compare(other.sha, own.sha));
    if ([...mergeDiff].some((f) => !baseSideDiff.has(f)) || [...fromBase].some((f) => !prSideDiff.has(f))) return false;
  }
  return true;
}

/** Merged head and last published verdict for each merged PR of `repoSlug`; only a PR GitHub cannot confirm as merged is left out. */
export async function verifiedMergeReport(repoSlug: string, prUrls: readonly string[], gh: GhRunner, allowedAuthors?: readonly string[]): Promise<VerifiedMergeReport> {
  const rows: VerifiedMergeRow[] = [];
  for (const prUrl of new Set(prUrls)) {
    const ref = parsePrUrl(prUrl);
    if (ref === undefined || ref.repoSlug.toLowerCase() !== repoSlug.toLowerCase()) continue;
    let view: PrView;
    try {
      view = JSON.parse(await gh(['pr', 'view', String(ref.number), '--repo', repoSlug, '--json', 'state,headRefOid,baseRefName,reviews,comments'])) as PrView;
    } catch {
      continue;
    }
    const mergedHeadSha = view.headRefOid;
    if (view.state !== 'MERGED' || mergedHeadSha === undefined) continue;
    const review = lastPublishedReview(view, allowedAuthors);
    let verified = false;
    if (review?.clean === true) {
      if (sameSha(review.sha, mergedHeadSha)) verified = true;
      else {
        try {
          const pages = JSON.parse(await gh(['api', '--paginate', '--slurp', `repos/${repoSlug}/pulls/${ref.number}/commits`])) as PrCommit[][];
          verified = await onlyBaseMerges(repoSlug, view.baseRefName ?? '', pages.flat(), review.sha, mergedHeadSha, gh);
        } catch {
          // History unreadable: the merge stays in the denominator, unverified.
        }
      }
    }
    rows.push({ prUrl, mergedHeadSha, ...(review !== undefined ? { reviewedSha: review.sha } : {}), clean: review?.clean === true, verified });
  }
  return { merged: rows.length, verified: rows.filter((r) => r.verified).length, rows };
}

export function formatVerifiedMerges(report: VerifiedMergeReport): string {
  const pct = report.merged === 0 ? '-' : `${((report.verified / report.merged) * 100).toFixed(1)}%`;
  return `Verified merges: ${report.verified}/${report.merged} (${pct}) — merged PRs whose last review verdict was clean on the merged head, or on a head differing only by a merge of the base branch`;
}
