/** `stats` verified merge rate: merged factory PRs whose last review verdict was clean on the merged head (or on a head that differs only by base-branch merges). */
import type { GhRunner } from '../tasks/github.js';
import { extractCommentVerdict, VERDICT_WITHOUT_COMPLETION_NOTE } from '../runners/review-prompt.js';
import { factoryReviews, FACTORY_REVIEW_AUTHOR, soleReviewMarkerSha } from '../runners/pr-review.js';
import { parsePrUrl, PR_VIEW_FIELDS } from './lead-time-github.js';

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

interface PrView {
  state?: string;
  headRefOid?: string;
  baseRefName?: string;
  reviews?: Array<{ author?: { login?: string } | null; body?: string | null; state?: string; submittedAt?: string }> | null;
}
interface RestReview { user?: { login?: string; type?: string } | null; body?: string | null; state?: string; submitted_at?: string }
interface PrCommit { sha: string; parents?: Array<{ sha: string }> }
interface Compare { status?: string; files?: Array<{ filename: string; previous_filename?: string; patch?: string }> }

/** The last independent review verdict (the same selection as the re-review baseline and the approver): its marker head SHA and whether it was clean. */
export function lastPublishedReview(view: PrView, reviewAuthors: readonly string[] = [FACTORY_REVIEW_AUTHOR]): { sha: string; clean: boolean } | undefined {
  const last = factoryReviews(view, reviewAuthors).sort((x, y) => x.submittedAt.localeCompare(y.submittedAt)).at(-1);
  if (last === undefined) return undefined;
  const sha = soleReviewMarkerSha(last.body);
  return sha === undefined ? undefined : { sha, clean: extractCommentVerdict(last.body.replace(VERDICT_WITHOUT_COMPLETION_NOTE, '')) === 'clean' };
}

/** GitHub's Compare API lists at most this many changed files per comparison. */
const COMPARE_FILES_CAP = 300;

const sameSha = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

/**
 * Whether the merged head follows `reviewedSha` only by merges of the base branch: the PR's commit list ends at the
 * merged head, every commit after the reviewed one is a two-parent merge whose first parent is the previous commit and
 * whose second parent is already on the base branch, and every file the merge leaves differing from a parent is one a
 * clean merge resolves without a content merge: changed on one side only, with that side's version taken. A file both
 * sides changed counts only when the merge combined the edits: its diff against each parent has exactly the other side's
 * changed lines (the `+`/`-` lines of the compare `patch`); a missing patch or any mismatch keeps the row unverified.
 */
async function onlyBaseMerges(slug: string, base: string, commits: readonly PrCommit[], reviewedSha: string, mergedHead: string, gh: GhRunner): Promise<boolean> {
  const i = commits.findIndex((c) => sameSha(c.sha, reviewedSha));
  if (i < 0 || commits.at(-1)?.sha !== mergedHead) return false;
  const compare = async (a: string, b: string): Promise<Compare> => JSON.parse(await gh(['api', `repos/${slug}/compare/${a}...${b}`])) as Compare;
  // A rename touches both paths: counting only its destination would let a base rename hide dropped edits to the source.
  // GitHub caps a compare's `files` at 300 for the whole comparison: a capped or missing list may omit an edit, so it reads as unknown.
  // Each path maps to its changed lines (`+`/`-` lines of the patch), or undefined when unknown (no patch, or a rename).
  const names = async (a: string, b: string): Promise<Map<string, string[] | undefined> | undefined> => {
    const files = (await compare(a, b)).files;
    if (files === undefined || files.length >= COMPARE_FILES_CAP) return undefined;
    return new Map(files.flatMap((f): Array<[string, string[] | undefined]> => f.previous_filename === undefined
      ? [[f.filename, f.patch?.split('\n').filter((l) => /^[+-]/.test(l))]]
      : [[f.filename, undefined], [f.previous_filename, undefined]]));
  };
  const sameLines = (x: string[] | undefined, y: string[] | undefined): boolean => x !== undefined && y !== undefined && x.length === y.length && x.every((l, k) => l === y[k]);
  for (let j = i + 1; j < commits.length; j++) {
    const merge = commits[j]!;
    const [own, other] = merge.parents ?? [];
    if (merge.parents?.length !== 2 || own === undefined || other === undefined || own.sha !== commits[j - 1]!.sha) return false;
    // The second parent must already be on the base branch (an ancestor of, or equal to, its tip).
    const onBase = (await compare(other.sha, base)).status;
    if (onBase !== 'ahead' && onBase !== 'identical') return false;
    // Three-dot compares: each side's changes since the merge base, and the merge's tree against each parent.
    const baseSide = await names(own.sha, other.sha);
    const prSide = await names(other.sha, own.sha);
    const fromOwn = await names(own.sha, merge.sha);
    const fromBase = await names(other.sha, merge.sha);
    if (baseSide === undefined || prSide === undefined || fromOwn === undefined || fromBase === undefined) return false;
    const takesBase = (f: string): boolean => baseSide.has(f) && !prSide.has(f) && !fromBase.has(f);
    const keepsPr = (f: string): boolean => prSide.has(f) && !baseSide.has(f) && !fromOwn.has(f);
    // A file both sides changed is accepted when the merge only combined the edits: its diff against each parent is exactly the other side's changed lines.
    const combines = (f: string): boolean => baseSide.has(f) && prSide.has(f) && sameLines(fromOwn.get(f), baseSide.get(f)) && sameLines(fromBase.get(f), prSide.get(f));
    if ([...fromOwn.keys(), ...fromBase.keys()].some((f) => !takesBase(f) && !keepsPr(f) && !combines(f))) return false;
    // A both-sides file absent from the merge's own comparisons (e.g. a binary edit both made) still needs its patches checked.
    if ([...baseSide.keys()].some((f) => prSide.has(f) && !combines(f))) return false;
  }
  return true;
}

/** Merged head and last published verdict for each merged PR of `repoSlug`; only a PR GitHub cannot confirm as merged is left out. */
export async function verifiedMergeReport(repoSlug: string, prUrls: readonly string[], gh: GhRunner, reviewAuthors?: readonly string[]): Promise<VerifiedMergeReport> {
  const rows: VerifiedMergeRow[] = [];
  // By PR number: URL spellings of one PR (e.g. repo casing) count once.
  const seen = new Set<number>();
  for (const prUrl of prUrls) {
    const ref = parsePrUrl(prUrl);
    if (ref === undefined || ref.repoSlug.toLowerCase() !== repoSlug.toLowerCase() || seen.has(ref.number)) continue;
    seen.add(ref.number);
    let view: PrView;
    try {
      view = JSON.parse(await gh(['pr', 'view', String(ref.number), '--repo', repoSlug, '--json', PR_VIEW_FIELDS])) as PrView;
    } catch {
      continue;
    }
    const mergedHeadSha = view.headRefOid;
    if (view.state !== 'MERGED' || mergedHeadSha === undefined) continue;
    // `gh pr view` (GraphQL) names an App's review by its bare slug, which a user can register: a `<slug>[bot]`
    // author is matched on the REST reviews instead, where only a Bot actor carries that login.
    if (reviewAuthors?.some((a) => a.endsWith('[bot]')) === true) {
      try {
        const pages = JSON.parse(await gh(['api', '--paginate', '--slurp', `repos/${repoSlug}/pulls/${ref.number}/reviews`])) as RestReview[][];
        const bots = pages.flat().filter((r) => r.user?.type === 'Bot').map((r) => ({ author: { login: r.user?.login ?? '' }, body: r.body ?? '', state: r.state ?? '', submittedAt: r.submitted_at ?? '' }));
        view.reviews = [...(view.reviews ?? []), ...bots];
      } catch {
        // REST reviews unreadable: only the `gh pr view` reviews count.
      }
    }
    const review = lastPublishedReview(view, reviewAuthors);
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
