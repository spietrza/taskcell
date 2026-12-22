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
  reviews?: Array<{ author?: { login?: string } | null; body?: string | null; state?: string; submittedAt?: string; id?: string; restId?: number }> | null;
}
interface RestReview { id?: number; node_id?: string; user?: { login?: string; type?: string } | null; body?: string | null; state?: string; submitted_at?: string }
interface PrCommit { sha: string; parents?: Array<{ sha: string }> }
interface Compare { status?: string; files?: Array<{ filename: string; previous_filename?: string; patch?: string }> }

/** The last independent review verdict (the same selection as the re-review baseline and the approver): its marker head SHA and whether it was clean. */
export function lastPublishedReview(view: PrView, reviewAuthors: readonly string[] = [FACTORY_REVIEW_AUTHOR]): { sha: string; clean: boolean } | undefined {
  // Same-second reviews: order by REST review id (submission order), whichever author posted them; stable sorts keep the rest.
  const ordered = { reviews: [...(view.reviews ?? [])].sort((x, y) => (x.submittedAt ?? '').localeCompare(y.submittedAt ?? '') || (x.restId ?? 0) - (y.restId ?? 0)) };
  const last = factoryReviews(ordered, reviewAuthors).sort((x, y) => x.submittedAt.localeCompare(y.submittedAt)).at(-1);
  if (last === undefined) return undefined;
  const sha = soleReviewMarkerSha(last.body);
  return sha === undefined ? undefined : { sha, clean: extractCommentVerdict(last.body.replace(VERDICT_WITHOUT_COMPLETION_NOTE, '')) === 'clean' };
}

/** GitHub's Compare API lists at most this many changed files per comparison. */
const COMPARE_FILES_CAP = 300;

const sameSha = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

/** A `+`/`-` line of a patch and the old-side line it removes, or the old-side line it is inserted before. */
interface Change { line: string; at: number }
/** A run of changed lines with no context between them: it replaces old-side lines [start, end) and adds `delta` lines net. */
interface Block { start: number; end: number; delta: number; changes: Change[] }

/** The edit blocks of a compare `patch`, in order, in old-side (merge-base) positions; `@@` headers and context lines only move the position. */
function blocks(patch: string): Block[] {
  const out: Block[] = [];
  let at = 0;
  let cur: Block | undefined;
  const open = (): Block => {
    if (cur === undefined) out.push((cur = { start: at, end: at, delta: 0, changes: [] }));
    return cur;
  };
  for (const line of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,(\d+))?/.exec(line);
    // `-s,0` names the line the insertion follows.
    if (hunk !== null) {
      at = Number(hunk[1]) + (hunk[2] === '0' ? 1 : 0);
      cur = undefined;
    } else if (line.startsWith('-')) {
      const b = open();
      b.changes.push({ line, at: at++ });
      b.end = at;
      b.delta--;
    } else if (line.startsWith('+')) {
      const b = open();
      b.changes.push({ line, at });
      b.delta++;
    } else if (line.startsWith(' ')) {
      at++;
      cur = undefined;
    }
  }
  return out;
}

/**
 * `side`'s changes at their positions once `other` is applied, moved by the lines `other`'s earlier blocks add or
 * remove; undefined unless every block of one side has at least one unchanged merge-base line between it and every
 * block of the other. Both lists are ordered, so one pass with a cumulative offset suffices.
 */
function shifted(side: readonly Block[], other: readonly Block[]): Change[] | undefined {
  const out: Change[] = [];
  let k = 0;
  let offset = 0;
  for (const b of side) {
    while (k < other.length && other[k]!.end < b.start) offset += other[k++]!.delta;
    if (k < other.length && other[k]!.start <= b.end) return undefined;
    for (const c of b.changes) out.push({ line: c.line, at: c.at + offset });
  }
  return out;
}

const sameChanges = (x: readonly Block[] | undefined, y: readonly Change[] | undefined): boolean => {
  const xs = x?.flatMap((b) => b.changes);
  return xs !== undefined && y !== undefined && xs.length === y.length && xs.every((c, k) => c.line === y[k]!.line && c.at === y[k]!.at);
};

/**
 * Whether the merged head follows `reviewedSha` only by merges of the base branch: the PR's commit list ends at the
 * merged head, every commit after the reviewed one is a two-parent merge whose first parent is the previous commit and
 * whose second parent is already on the base branch, and every file the merge leaves differing from a parent is one a
 * clean merge resolves without a content merge: changed on one side only, with that side's version taken. A file both
 * sides changed counts only when the merge combined disjoint edits: the two sides' edit blocks sit at least one unchanged
 * line apart in the merge base, and the merge's diff against each parent has exactly the other side's changed lines (the
 * `+`/`-` lines of the compare `patch`) at their positions moved by this side's edits; a missing patch, overlapping or
 * adjacent edits, or any mismatch keeps the row unverified.
 */
async function onlyBaseMerges(slug: string, base: string, commits: readonly PrCommit[], reviewedSha: string, mergedHead: string, gh: GhRunner): Promise<boolean> {
  const i = commits.findIndex((c) => sameSha(c.sha, reviewedSha));
  if (i < 0 || commits.at(-1)?.sha !== mergedHead) return false;
  const compare = async (a: string, b: string): Promise<Compare> => JSON.parse(await gh(['api', `repos/${slug}/compare/${a}...${b}`])) as Compare;
  // A rename touches both paths: counting only its destination would let a base rename hide dropped edits to the source.
  // GitHub caps a compare's `files` at 300 for the whole comparison: a capped or missing list may omit an edit, so it reads as unknown.
  // Each path maps to its edit blocks, or undefined when unknown (no patch, or a rename).
  const names = async (a: string, b: string): Promise<Map<string, Block[] | undefined> | undefined> => {
    const files = (await compare(a, b)).files;
    if (files === undefined || files.length >= COMPARE_FILES_CAP) return undefined;
    return new Map(files.flatMap((f): Array<[string, Block[] | undefined]> => f.previous_filename === undefined
      ? [[f.filename, f.patch === undefined ? undefined : blocks(f.patch)]]
      : [[f.filename, undefined], [f.previous_filename, undefined]]));
  };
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
    // A file both sides changed is accepted when the merge only combined disjoint edits (blocks at least one unchanged
    // merge-base line apart): its diff against each parent is exactly the other side's changes, moved by this side's edits before them.
    const combines = (f: string): boolean => {
      const b = baseSide.get(f);
      const p = prSide.get(f);
      if (b === undefined || p === undefined) return false;
      return sameChanges(fromOwn.get(f), shifted(b, p)) && sameChanges(fromBase.get(f), shifted(p, b));
    };
    if ([...new Set([...fromOwn.keys(), ...fromBase.keys()])].some((f) => !takesBase(f) && !keepsPr(f) && !combines(f))) return false;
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
        const all = pages.flat();
        const bots = all.filter((r) => r.user?.type === 'Bot').map((r) => ({ author: { login: r.user?.login ?? '' }, body: r.body ?? '', state: r.state ?? '', submittedAt: r.submitted_at ?? '', ...(r.id !== undefined ? { restId: r.id } : {}) }));
        // `gh pr view` reviews carry the GraphQL node id, which REST echoes as `node_id`: that gives them a comparable review id.
        const restIds = new Map(all.flatMap((r) => (r.node_id !== undefined && r.id !== undefined ? [[r.node_id, r.id] as const] : [])));
        view.reviews = [...(view.reviews ?? []).map((r) => { const restId = r.id === undefined ? undefined : restIds.get(r.id); return restId === undefined ? r : { ...r, restId }; }), ...bots];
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
