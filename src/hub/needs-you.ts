// The hub's "Needs you" read model + reply action (src/hub/ scope): lists GitHub issues/PRs that
// wait on a human, using `gh` and labels only — no model call — and posts a human's reply back,
// moving the item on to the factory's next trigger label. See docs/hub.md.
import { defaultGhRunner, commentGithubIssue, requiredChecks } from '../tasks/github.js';
import type { GhRunner } from '../tasks/github.js';
import { commentPullRequest } from '../runners/pr-review.js';
import { redactForPublish } from '../core/secret-scan.js';
import { hasLabel, hasReviewHeading, labelForms, sameLabel, NEEDS_REVISION_LABEL, DEFAULT_GITHUB_AGENT_LABEL, DEFAULT_GITHUB_NEEDS_INFO_LABEL } from '../core/labels.js';
import { GITHUB_CLAIMED_LABEL, GITHUB_REVIEW_LABEL, GITHUB_SECRET_BLOCKED_LABEL, GITHUB_VERIFY_FAILED_LABEL } from '../github-labels.js';
import { hasMarker } from '../core/comment-ledger.js';
import { resetsRevisionBudget } from '../runners/pr-feedback.js';
import { ageWords, classifyStop, isInFlight, IN_FLIGHT_LABELS, STALE_IDLE_CI_MS, STALE_MS } from './stop-reason.js';
import { shownBaseFromLabels } from '../core/base-branch.js';
import { TaskcellError } from '../core/errors.js';
import type { NeedsYouItem as WireNeedsYouItem, NeedsYouStop } from '../wire.js';
import { fanOut } from '../pipeline/fan-out.js';
import { httpsUrl } from '../core/links.js';
import { clarifyMessage } from '../runners/watch-shared.js';

/** The revise-pr trigger (DEFAULT_TRIGGER_LABELS in src/runners/resume-rate-limited.ts). */
export { NEEDS_REVISION_LABEL };

export interface NeedsYouItem {
  /** `owner/repo#number` — also the `id` a reply targets. */
  id: string;
  kind: 'issue' | 'pr';
  number: number;
  repoSlug: string;
  title: string;
  url: string;
  /** Why this item waits: the label name, or `'changes requested'` for a PR review verdict. */
  reason: string;
  /** A PR's base (target) branch, which a merge lands on. Absent for an issue. */
  baseRef?: string;
  /** The factory's own last comment on the item, redacted; untrusted text the UI renders as plain text. Absent when it never commented. */
  lastComment?: { author: string; body: string };
  /** The branch the PR targets (a PR's base), or the one the card asks for (`taskcell:base=`). Absent when unknown. */
  baseBranch?: string;
  /** Why the hub refuses to merge this PR (set only when it would); the UI shows it instead of offering Merge. */
  mergeBlocked?: string;
  /** When the issue/PR last changed (ISO 8601, from the tracker). */
  updatedAt?: string;
  /** An issue only: `'too-vague'` when the factory's last comment is triage's too-vague notice, otherwise `'question'`. */
  ask?: 'question' | 'too-vague';
  /** Why it stopped (src/hub/stop-reason.ts). */
  stop?: NeedsYouStop;
}

/** The one merge rule that depends on the item, not the caller: a PR whose verify failed is fixed, not merged. */
const VERIFY_FAILED_MERGE_BLOCK = 'Verify failed on this PR: fix it before merging.';

/** The waiting items; `incomplete` when a soft search failed, so rows may be missing. */
export type NeedsYouList = NeedsYouItem[] & { incomplete?: true };

export interface NeedsYouOptions {
  /** Extra logins that are the factory's own voice, as ActionableOptions.botLogins. */
  botLogins?: readonly string[];
  /** Cap on the open issues/PRs each `gh` list returns (`-L`). */
  limit?: number;
  /** A comment-fetch budget shared across calls (the all-repositories list): each call takes what it fetches from `remaining`. */
  commentBudget?: { remaining: number };
  /** The project runs in GitHub Actions: an in-flight item is also stale after STALE_IDLE_CI_MS with no Actions run in progress or queued. */
  inCi?: boolean;
  /** The clock, for tests. */
  now?: number;
}

interface GhLabelLite {
  name: string;
}

interface GhCommentLite {
  author?: { login?: string } | null;
  authorAssociation?: string;
  body?: string;
  createdAt?: string;
  submittedAt?: string;
}

interface GhIssueLite {
  number: number;
  title: string;
  url: string;
  labels: GhLabelLite[];
  updatedAt?: string;
}

interface GhPrLite extends GhIssueLite {
  reviewDecision?: string | null;
  baseRefName?: string;
}

/** `owner/repo`, the only shape that may reach a `--repo` flag: no leading `-`, no path traversal. */
const REPO_SLUG_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;

export function assertRepoSlug(repoSlug: string): void {
  if (!REPO_SLUG_RE.test(repoSlug)) throw new TaskcellError(`Invalid repo slug: ${repoSlug}`);
}

/** The login Taskcell comments under from CI (see src/tasks/comment-trust.ts). */
const CI_LOGINS = ['github-actions', 'github-actions[bot]'];

/**
 * The logins that are the factory's *own* voice: the `gh` user the hub acts as, the CI identity
 * Taskcell comments under, and any bot logins the operator configured. Deliberately not
 * `isBotLogin`, whose wide `[bot]` match would show Dependabot/Renovate chatter as something the
 * factory is asking. A failed `gh api user` only drops the local identity.
 */
async function ownLogins(gh: GhRunner, botLogins: readonly string[], strict = false): Promise<Set<string>> {
  const self = await gh(['api', 'user', '--jq', '.login']).then(
    (out) => out.trim(),
    (e: unknown) => {
      if (strict) throw e;
      return '';
    },
  );
  return new Set([...CI_LOGINS, ...botLogins, self].filter((login) => login !== '').map((login) => login.toLowerCase()));
}

/** What the factory said on one item: its last comment, and the two facts the stop reason reads from its comments and reviews. */
export interface OwnActivity {
  lastComment?: { author: string; body: string };
  /** The factory's newest comment or review carries the revision-cap marker (posted as a PR review, so reviews are read too),
   *  and no trusted human (OWNER, MEMBER, COLLABORATOR) commented or reviewed after it, which resets revise's round budget. */
  capNotice: boolean;
  /** Factory comments and reviews that carry the review heading. */
  reviewCount: number;
}

/**
 * The factory's own last comment on one waiting item, redacted, and what its comments and reviews say about the stop.
 * Not escaped: the comment is untrusted text the hub UI renders as a plain text node (NeedsYou.tsx), never as HTML.
 * Fetched per waiting item: asking the list calls for `comments` would download every comment of every open issue and PR.
 */
async function lastOwnActivity(
  repoSlug: string,
  kind: 'issue' | 'pr',
  number: number,
  own: Set<string>,
  gh: GhRunner,
): Promise<OwnActivity> {
  const out = await gh([kind, 'view', String(number), '--repo', repoSlug, '--json', kind === 'pr' ? 'comments,reviews' : 'comments']);
  const view = JSON.parse(out) as { comments?: GhCommentLite[]; reviews?: GhCommentLite[] };
  const mine = (c: GhCommentLite): boolean => own.has((c.author?.login ?? '').toLowerCase());
  const comments = (view.comments ?? []).filter(mine);
  const reviews = (view.reviews ?? []).filter(mine);
  const last = comments.at(-1);
  const at = (c: GhCommentLite): string => c.createdAt ?? c.submittedAt ?? '';
  const newest = [...comments, ...reviews].sort((a, b) => at(a).localeCompare(at(b))).at(-1);
  // revisionBudgetResetAt's rule: a trusted human's comment after the cap notice starts a fresh round budget.
  const botLogins = [...own];
  const resets = (c: GhCommentLite): boolean =>
    at(c) > at(newest ?? {}) && resetsRevisionBudget({ author: c.author?.login ?? '', authorAssociation: c.authorAssociation ?? '', body: c.body ?? '' }, { botLogins });
  return {
    ...(last !== undefined ? { lastComment: { author: last.author?.login ?? '', body: redactForPublish(last.body ?? '') } } : {}),
    capNotice: newest !== undefined && hasMarker('revision-cap', newest.body ?? '') && ![...(view.comments ?? []), ...(view.reviews ?? [])].some(resets),
    reviewCount: [...comments, ...reviews].filter((c) => hasReviewHeading(c.body ?? '')).length,
  };
}

/** One item's fetched activity (or none, when the fetch failed), kept per item by `withLastComments`. */
export type CommentMemo = Map<string, Promise<OwnActivity | undefined>>;

/** `item` with its stop reason sharpened by what the factory said: a stalled run whose last comment is a failure, a PR at review that hit the revision cap or went round in a loop. */
function refineStop<T extends WireNeedsYouItem>(item: T, activity: OwnActivity): T {
  const code = item.stop?.code;
  if (item.kind === 'card' || item.kind === 'credential' || (code !== 'stale-run' && code !== 'human-review')) return item;
  const stop = classifyStop({
    kind: item.kind,
    labels: [code === 'stale-run' ? GITHUB_CLAIMED_LABEL : GITHUB_REVIEW_LABEL],
    stale: true,
    ...(activity.lastComment !== undefined ? { lastComment: activity.lastComment.body } : {}),
    capNotice: activity.capNotice,
    reviewCount: activity.reviewCount,
  });
  return stop === undefined || (code === 'stale-run' && stop.code === 'stale-run') ? item : { ...item, stop };
}

/**
 * Why an item stopped, read fresh from GitHub for an action that must not trust a stale list: the labels and age it
 * carries now plus the factory's own comments. `inCi` is whether the project runs in Actions (a shorter staleness window).
 * `stale`: the item's in-flight claim is stale on its own evidence (age, idle Actions), whichever stop wins. Reads are strict
 * (a failure throws), except the Actions idle check, whose failure reads as "not idle", so the claim counts as live.
 */
export async function classifyItemNow(
  repoSlug: string,
  kind: 'issue' | 'pr',
  number: number,
  labels: readonly string[],
  updatedAt: string | undefined,
  gh: GhRunner,
  inCi: boolean,
  now: number = Date.now(),
): Promise<{ stop: NeedsYouStop | undefined; stale: boolean }> {
  const lower = labels.map((l) => l.toLowerCase());
  const t = updatedAt === undefined ? NaN : Date.parse(updatedAt);
  const age = Number.isNaN(t) ? undefined : now - t;
  const inFlight = isInFlight(lower);
  const stale = inFlight && age !== undefined && (age > STALE_MS || (inCi && age > STALE_IDLE_CI_MS && (await actionsIdle(repoSlug, gh))));
  const activity = await lastOwnActivity(repoSlug, kind, number, await ownLogins(gh, [], true), gh);
  const stop = classifyStop({
    kind,
    labels: lower,
    stale,
    ...(age !== undefined && inFlight ? { age: ageWords(age) } : {}),
    ...(activity.lastComment !== undefined ? { lastComment: activity.lastComment.body } : {}),
    capNotice: activity.capNotice,
    reviewCount: activity.reviewCount,
  });
  return { stop, stale };
}

/**
 * `items` with the factory's last comment (and, for an issue, the `ask` it implies), for the lists that show it (Home,
 * push, Slack). Fetches only what `memo` lacks, at most MAX_COMMENT_FETCHES and what `budget` still allows, and keeps each
 * result in `memo` (a failed fetch as none), so a repeated read within the cache's life costs nothing.
 */
export async function withLastComments(
  repoSlug: string,
  items: readonly WireNeedsYouItem[],
  gh: GhRunner,
  memo: CommentMemo,
  budget: { remaining: number },
): Promise<WireNeedsYouItem[]> {
  const todo = items.filter((i) => i.kind !== 'card' && !memo.has(i.id)).slice(0, Math.max(0, Math.min(MAX_COMMENT_FETCHES, budget.remaining)));
  budget.remaining -= todo.length;
  if (todo.length > 0) {
    const own = ownLogins(gh, []);
    const batch = fanOut(todo, (i) => own.then((logins) => lastOwnActivity(repoSlug, i.kind as 'issue' | 'pr', i.number, logins, gh)), { concurrency: COMMENT_FETCH_CONCURRENCY });
    todo.forEach((i, n) => memo.set(i.id, batch.then((o) => (o[n]?.status === 'fulfilled' ? o[n].value : undefined), () => undefined)));
  }
  return Promise.all(items.map(async (i) => {
    const activity = i.kind === 'card' ? undefined : await memo.get(i.id);
    if (activity === undefined) return i;
    const { lastComment } = activity;
    const refined = refineStop(i, activity);
    if (lastComment === undefined) return refined;
    return { ...refined, lastComment, ...askOf(i.kind, i.reason, refined.stop, lastComment.body) };
  }));
}

/**
 * The factory's last comment on one waiting item (and the `ask` it implies for an issue, and its `stop` reason sharpened by what
 * the factory said when `item` is given), for the view of the item the person opened: the lists carry no comments.
 * `id` must name an item of `repoSlug`.
 */
export async function needsYouComment(
  repoSlug: string,
  id: string,
  kind: 'issue' | 'pr',
  gh: GhRunner = defaultGhRunner,
  item?: WireNeedsYouItem,
): Promise<{ lastComment?: { author: string; body: string }; ask?: 'question' | 'too-vague'; stop?: NeedsYouStop }> {
  assertRepoSlug(repoSlug);
  const number = Number(itemNumber(repoSlug, id));
  const activity = await lastOwnActivity(repoSlug, kind, number, await ownLogins(gh, []), gh);
  const { lastComment } = activity;
  const stop = item === undefined ? undefined : refineStop(item, activity).stop;
  return {
    ...(lastComment !== undefined ? { lastComment } : {}),
    ...(lastComment !== undefined ? askOf(kind, item?.reason ?? '', item?.stop, lastComment.body) : {}),
    ...(stop !== undefined && stop !== item?.stop ? { stop } : {}),
  };
}

/**
 * Why a PR waits for a human, or undefined if it doesn't (the acceptance-criteria vocabulary).
 * A PR at `needs revision` is the factory's turn — a human (or a hub reply) already asked for one.
 */
function prReason(pr: { labels: GhLabelLite[]; reviewDecision?: string | null }): string | undefined {
  const labels = lowerNames(pr); // GitHub's search matches labels in any case, so the admission must too
  if (labels.includes(NEEDS_REVISION_LABEL)) return undefined;
  if (hasLabel(labels, GITHUB_REVIEW_LABEL)) return GITHUB_REVIEW_LABEL;
  if (hasLabel(labels, GITHUB_VERIFY_FAILED_LABEL)) return GITHUB_VERIFY_FAILED_LABEL;
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'changes requested';
  return undefined;
}

const ISSUE_FIELDS = 'number,title,url,labels,updatedAt';
const PR_FIELDS = 'number,title,url,labels,updatedAt,reviewDecision,baseRefName';
/** Explicit `-L`: gh's own default (30) would silently hide waiting items on a busy repo. */
const DEFAULT_LIST_LIMIT = 100;
/** Concurrent `gh … view --json comments` calls per list — one per waiting item, bounded. */
const COMMENT_FETCH_CONCURRENCY = 4;
/** Only the first this-many waiting items get `lastComment`: the rest are listed without it, to spare the API quota the factory shares. */
export const MAX_COMMENT_FETCHES = 30;

/** Triage records why it parked a ticket only in the comment it posts: its fixed too-vague notice (spec or agent pass). */
const TOO_VAGUE = [clarifyMessage('spec'), clarifyMessage('agent')];
export const isTooVague = (body: string | undefined): boolean => body !== undefined && TOO_VAGUE.some((m) => body.trim().startsWith(m));

/** Builds a `NeedsYouItem` shared by issues and PRs — the two only differ in `kind` and `reason`. */
function toItem(
  repoSlug: string,
  kind: 'issue' | 'pr',
  raw: GhIssueLite & { baseRefName?: string },
  reason: string,
  activity: OwnActivity | undefined,
  idle: { stale: boolean; age?: string },
): NeedsYouItem {
  const lastComment = activity?.lastComment;
  // Classified from all the facts: a `needs info` or `changes requested` item keeps its caption (needsYouCaption), not its stop.
  const stop = classifyStop({
    kind,
    labels: lowerNames(raw),
    stale: idle.stale,
    ...(idle.age !== undefined ? { age: idle.age } : {}),
    ...(lastComment !== undefined ? { lastComment: lastComment.body } : {}),
    ...(activity !== undefined ? { capNotice: activity.capNotice, reviewCount: activity.reviewCount } : {}),
  });
  const baseBranch = raw.baseRefName ?? shownBaseFromLabels(raw.labels.map((l) => l.name));
  return {
    id: `${repoSlug}#${raw.number}`,
    kind,
    number: raw.number,
    repoSlug,
    title: raw.title,
    // Only an https address is a link (docs/hub.md § Open in the original system); '' ⇒ the UI renders none.
    url: httpsUrl(raw.url) ?? '',
    reason,
    ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
    ...(raw.baseRefName !== undefined ? { baseRef: raw.baseRefName } : {}),
    ...(lastComment !== undefined ? { lastComment } : {}),
    ...(baseBranch !== undefined && baseBranch !== '' ? { baseBranch } : {}),
    ...(stop !== undefined ? { stop } : {}),
    ...(kind === 'pr' && verifyFailed(raw) ? { mergeBlocked: VERIFY_FAILED_MERGE_BLOCK } : {}),
    ...askOf(kind, reason, stop, lastComment?.body),
  };
}

/** An issue asks something when it is at `needs info` (whatever else stopped it) or nothing else stopped it. */
const askOf = (kind: string, reason: string, stop: NeedsYouStop | undefined, body: string | undefined): { ask?: 'question' | 'too-vague' } =>
  kind === 'issue' && (reason === DEFAULT_GITHUB_NEEDS_INFO_LABEL || stop === undefined) ? { ask: isTooVague(body) ? 'too-vague' : 'question' } : {};

/** True when the repository has no GitHub Actions run in progress or queued; false when there is one or the check failed. */
async function actionsIdle(repoSlug: string, gh: GhRunner): Promise<boolean> {
  try {
    const counts = await Promise.all(['in_progress', 'queued'].map(async (status) =>
      (JSON.parse(await gh(['run', 'list', '--repo', repoSlug, '--status', status, '-L', '1', '--json', 'databaseId'])) as unknown[]).length));
    return counts.every((n) => n === 0);
  } catch {
    return false;
  }
}

// GitHub label names are case-insensitive, and its label search matches any case.
const lowerNames = (raw: { labels: GhLabelLite[] }): string[] => raw.labels.map((l) => l.name.toLowerCase());
/** Verify failed blocks a merge whatever reason the row shows: a review label beside it must not lift the gate. */
const verifyFailed = (raw: { labels: GhLabelLite[] }): boolean => hasLabel(lowerNames(raw), GITHUB_VERIFY_FAILED_LABEL);

/** The label of `labels` that holds the item on this list, as spelled on it: the secret-scan hold, or (when `stale`) an in-flight claim. */
function heldBy(labels: readonly string[], stale: boolean): string | undefined {
  return labels.find((l) => sameLabel(l.toLowerCase(), GITHUB_SECRET_BLOCKED_LABEL)) ?? (stale ? labels.find((l) => IN_FLIGHT_LABELS.some((f) => sameLabel(l.toLowerCase(), f))) : undefined);
}

/**
 * List the items of `repoSlug` waiting for a human: issues at `needs info` or held by the secret scan, and PRs at
 * `taskcell:needs-human-review`/`taskcell:verify-failed`, held by the secret scan, or with a review requesting changes;
 * plus issues and PRs whose run died with an in-flight label still on (stale: unchanged for STALE_MS, or, with
 * `inCi`, STALE_IDLE_CI_MS while no Actions run is in progress or queued). Each carries `stop`, why it stopped.
 * Uses the default `needs info` label: the hub has no config for `--needs-info-label`, so a repo
 * running the factory with a custom one shows no issues here. A failed comment fetch drops only that
 * item's `lastComment`, never the list.
 */
export async function listNeedsYou(
  repoSlug: string,
  gh: GhRunner = defaultGhRunner,
  opts: NeedsYouOptions = {},
): Promise<NeedsYouList> {
  assertRepoSlug(repoSlug);
  const scope = ['--repo', repoSlug, '--state', 'open', '-L', String(opts.limit ?? DEFAULT_LIST_LIMIT)];
  // Every list is filtered server-side, so `-L` caps waiting items only — never unrelated open PRs.
  const notRevising = `-label:"${NEEDS_REVISION_LABEL}"`;
  const now = opts.now ?? Date.now();
  const anyOf = (labels: readonly string[]): string => `label:${labels.flatMap(labelForms).map((l) => `"${l}"`).join(',')}`;
  // Secret holds and claims are searched apart, and claims only once old enough to be stale: fresh claims never fill the cap.
  const secretSearch = anyOf([GITHUB_SECRET_BLOCKED_LABEL]);
  const claimSearch = (ms: number): string => `${anyOf(IN_FLIGHT_LABELS)} updated:<${new Date(now - ms).toISOString().replace(/\.\d{3}Z$/, 'Z')}`;
  // In CI the 15-minute claims get their own capped search, and the 4 h ones another: a busy or failed Actions check
  // falls back to the 4 h rule, which the 15-minute results alone could have cut off at the cap.
  const claimSearches = opts.inCi === true ? [claimSearch(STALE_IDLE_CI_MS), claimSearch(STALE_MS)] : [claimSearch(STALE_MS)];
  const issueList = async (args: string[]): Promise<GhIssueLite[]> => JSON.parse(await gh(['issue', 'list', ...scope, ...args, '--json', ISSUE_FIELDS])) as GhIssueLite[];
  const prList = async (search: string): Promise<GhPrLite[]> => JSON.parse(await gh(['pr', 'list', ...scope, '--search', search, '--json', PR_FIELDS])) as GhPrLite[];
  // A failed secret-hold or stale-claim search drops only its own rows, never the questions and reviews the other lists found.
  // Each read logs one warning naming the searches that failed, so a list missing their rows is never silent.
  const failed: string[] = [];
  const softly = async <T>(what: string, rows: Promise<T[]>): Promise<T[]> => rows.catch((e: unknown) => {
    failed.push(`${what} (${(e instanceof Error ? e.message : String(e)).split('\n')[0] ?? ''})`);
    return [];
  });
  const [needsInfo, secretIssues, claimedIssues, labelledPrs, changesPrs, secretPrs, claimedPrs] = await Promise.all([
    issueList(['--label', DEFAULT_GITHUB_NEEDS_INFO_LABEL]),
    softly('issue secret-hold', issueList(['--search', secretSearch])),
    Promise.all(claimSearches.map((q) => softly('issue stale-claim', issueList(['--search', q])))).then((r) => r.flat()),
    prList(`${anyOf([GITHUB_REVIEW_LABEL, GITHUB_VERIFY_FAILED_LABEL])} ${notRevising}`),
    prList(`review:changes_requested ${notRevising}`),
    softly('PR secret-hold', prList(secretSearch)),
    Promise.all(claimSearches.map((q) => softly('PR stale-claim', prList(q)))).then((r) => r.flat()),
  ]);
  if (failed.length > 0) console.warn(`vanguard-hub: waiting items of ${repoSlug} may be incomplete; failed searches: ${failed.join(', ')}.`);
  const ageOf = (raw: GhIssueLite): number | undefined => (raw.updatedAt === undefined || Number.isNaN(Date.parse(raw.updatedAt)) ? undefined : now - Date.parse(raw.updatedAt));
  // Questions come from their own list, so held and in-flight issues never crowd them out of its cap.
  const issues = [...needsInfo];
  for (const i of [...secretIssues, ...claimedIssues]) if (!issues.some((o) => o.number === i.number)) issues.push(i);
  // A PR can match several searches; keep it once.
  const prs = new Map<number, GhPrLite>();
  for (const pr of [...labelledPrs, ...changesPrs, ...secretPrs, ...claimedPrs]) {
    if (!prs.has(pr.number)) prs.set(pr.number, pr);
  }

  // The Actions check is made once, and only when an in-flight item is old enough for it to matter.
  const inFlight = [...issues, ...prs.values()].filter((raw) => isInFlight(lowerNames(raw)));
  const undecided = inFlight.some((raw) => { const age = ageOf(raw); return age !== undefined && age > STALE_IDLE_CI_MS && age <= STALE_MS; });
  const idle = opts.inCi === true && undecided ? await actionsIdle(repoSlug, gh) : false;
  const staleOf = (raw: GhIssueLite): { stale: boolean; age?: string } => {
    const age = ageOf(raw);
    if (age === undefined || !isInFlight(lowerNames(raw))) return { stale: false };
    return { stale: age > STALE_MS || (idle && age > STALE_IDLE_CI_MS), age: ageWords(age) };
  };

  const issueItems = issues.flatMap((raw) => {
    const names = raw.labels.map((l) => l.name);
    const idle = staleOf(raw);
    if (isInFlight(lowerNames(raw)) && !idle.stale) return []; // a live run is not waiting for anyone
    const reason = lowerNames(raw).includes(DEFAULT_GITHUB_NEEDS_INFO_LABEL) ? DEFAULT_GITHUB_NEEDS_INFO_LABEL : heldBy(names, idle.stale);
    return reason === undefined ? [] : [{ kind: 'issue' as const, raw, reason, idle }];
  });
  const prItems = [...prs.values()].flatMap((raw) => {
    const idle = staleOf(raw);
    const names = raw.labels.map((l) => l.name);
    if (isInFlight(lowerNames(raw)) && !idle.stale) return [];
    const reason = prReason(raw) ?? heldBy(names, idle.stale);
    return reason === undefined ? [] : [{ kind: 'pr' as const, raw, reason, idle }];
  });

  const waiting = [...issueItems, ...prItems];
  const result = (rows: NeedsYouItem[]): NeedsYouList => (failed.length > 0 ? Object.assign(rows, { incomplete: true as const }) : rows);
  if (waiting.length === 0) return result([]); // nothing waits — no identity lookup, no comment fetch

  const own = await ownLogins(gh, opts.botLogins ?? []);
  const budget = opts.commentBudget;
  const fetches = Math.min(waiting.length, MAX_COMMENT_FETCHES, budget?.remaining ?? MAX_COMMENT_FETCHES);
  if (budget !== undefined) budget.remaining -= fetches;
  const outcomes = await fanOut(
    waiting.slice(0, fetches),
    ({ kind, raw }) => lastOwnActivity(repoSlug, kind, raw.number, own, gh),
    { concurrency: COMMENT_FETCH_CONCURRENCY },
  );
  return result(waiting.map(({ kind, raw, reason, idle }, i) => {
    const outcome = outcomes[i];
    return toItem(repoSlug, kind, raw, reason, outcome?.status === 'fulfilled' ? outcome.value : undefined, idle);
  }));
}

/**
 * The item number `id` names. `id` travels from the client while `repoSlug` is derived from the
 * allowlisted repo path, so an `id` naming another repo must be refused: the allowlist would
 * otherwise be bypassed by commenting on and relabelling an unregistered repo.
 */
export function itemNumber(repoSlug: string, id: string): string {
  const hash = id.lastIndexOf('#');
  const number = id.slice(hash + 1);
  if (hash === -1 || !/^\d+$/.test(number)) throw new TaskcellError(`Invalid item id: ${id}`);
  if (id.slice(0, hash) !== repoSlug) throw new TaskcellError(`${id} is not an item of ${repoSlug}`);
  return number;
}

/** Create `label` if missing. No `--force`: it would reset an existing label's color. */
export async function ensureLabel(repoSlug: string, label: string, gh: GhRunner): Promise<void> {
  await gh(['label', 'create', '--repo', repoSlug, '--', label]).catch(() => undefined);
}

async function issueIsWaiting(repoSlug: string, number: string, gh: GhRunner): Promise<boolean> {
  const out = await gh(['issue', 'view', number, '--repo', repoSlug, '--json', 'state,labels']);
  const issue = JSON.parse(out) as { state: string; labels: GhLabelLite[] };
  return issue.state === 'OPEN' && issue.labels.some((l) => l.name === DEFAULT_GITHUB_NEEDS_INFO_LABEL);
}

/** The PR's head commit when it is open and waiting for a human, else undefined. */
async function waitingPrHead(repoSlug: string, number: string, gh: GhRunner): Promise<{ headRefOid?: string; labels: GhLabelLite[]; reason: string } | undefined> {
  const out = await gh(['pr', 'view', number, '--repo', repoSlug, '--json', 'state,labels,reviewDecision,headRefOid']);
  const pr = JSON.parse(out) as { state: string; labels: GhLabelLite[]; reviewDecision?: string | null; headRefOid?: string };
  const reason = prReason(pr);
  return pr.state === 'OPEN' && reason !== undefined ? { ...pr, reason } : undefined;
}

const prIsWaiting = async (repoSlug: string, number: string, gh: GhRunner): Promise<boolean> =>
  (await waitingPrHead(repoSlug, number, gh)) !== undefined;

/**
 * Post `body` as the caller's own comment on `id` — an item of `repoSlug`, never of the repo the
 * `id` itself names — then move it on to the factory's next trigger label: `needs info` ->
 * `agentLabel` (the repo's configured trigger, default `ready for agent`) for an issue, or
 * `needs revision` added for a PR. Either way the item leaves the list. Refuses (no comment, no label
 * change) when the item is no longer in a waiting state, so a stale read model cannot relabel it.
 * The check and the writes are separate `gh` calls: two concurrent replies can both pass it.
 */
export async function replyNeedsYou(
  repoSlug: string,
  id: string,
  kind: 'issue' | 'pr',
  body: string,
  gh: GhRunner = defaultGhRunner,
  agentLabel: string = DEFAULT_GITHUB_AGENT_LABEL,
): Promise<void> {
  assertRepoSlug(repoSlug);
  const number = itemNumber(repoSlug, id);

  if (kind === 'issue') {
    if (!(await issueIsWaiting(repoSlug, number, gh))) {
      throw new TaskcellError(`${id} is not waiting for a reply (no longer labelled "${DEFAULT_GITHUB_NEEDS_INFO_LABEL}").`);
    }
    await commentGithubIssue(repoSlug, number, body, gh);
    await ensureLabel(repoSlug, agentLabel, gh);
    await gh(['issue', 'edit', number, '--repo', repoSlug, '--remove-label', DEFAULT_GITHUB_NEEDS_INFO_LABEL, '--add-label', agentLabel]);
    return;
  }

  if (!(await prIsWaiting(repoSlug, number, gh))) {
    throw new TaskcellError(`${id} is not waiting for a reply.`);
  }
  await commentPullRequest({ repoSlug, number: Number(number) }, body, gh);
  await ensureLabel(repoSlug, NEEDS_REVISION_LABEL, gh);
  await gh(['pr', 'edit', number, '--repo', repoSlug, '--add-label', NEEDS_REVISION_LABEL]);
}

/** Merge methods in preference order, with the `gh repo view` field that says the repo allows each. */
const MERGE_METHODS = [
  { flag: '--squash', allowed: 'squashMergeAllowed' },
  { flag: '--merge', allowed: 'mergeCommitAllowed' },
  { flag: '--rebase', allowed: 'rebaseMergeAllowed' },
] as const;

/**
 * Merge PR `id` of `repoSlug` with the repository's allowed merge method. Refuses (nothing merged)
 * a PR that is not in the "Needs you" list, or whose required checks are not all green. The check
 * and the merge are separate `gh` calls; GitHub itself still enforces branch protection on the merge.
 */
export async function mergeNeedsYou(repoSlug: string, id: string, gh: GhRunner = defaultGhRunner): Promise<void> {
  assertRepoSlug(repoSlug);
  const number = itemNumber(repoSlug, id);
  const head = await waitingPrHead(repoSlug, number, gh);
  if (head === undefined) {
    throw new TaskcellError(`${id} is not waiting for you, so the hub will not merge it.`);
  }
  if (verifyFailed(head)) throw new TaskcellError(`${id}: ${VERIFY_FAILED_MERGE_BLOCK}`);
  // `--required` limits to the required checks. With `--json` the buckets carry the verdict; `gh` only
  // errors when it has nothing to report (no checks at all, or none required) — nothing to wait for.
  // Any other error (auth, network, old gh) is not a verdict on the checks and surfaces as itself.
  if ((await requiredChecks(repoSlug, number, gh)).some((c) => c.bucket !== 'pass' && c.bucket !== 'skipping')) {
    throw new TaskcellError(`${id} has failing or pending required checks.`);
  }
  const fields = MERGE_METHODS.map((m) => m.allowed).join(',');
  const repo = JSON.parse(await gh(['repo', 'view', repoSlug, '--json', fields])) as Record<string, boolean>;
  const method = MERGE_METHODS.find((m) => repo[m.allowed] === true);
  if (method === undefined) throw new TaskcellError(`${repoSlug} allows no merge method.`);
  // Pinned to the commit that was checked: a push in between makes the merge fail instead.
  const pin = head.headRefOid === undefined ? [] : ['--match-head-commit', head.headRefOid];
  await gh(['pr', 'merge', number, '--repo', repoSlug, method.flag, ...pin]);
}
