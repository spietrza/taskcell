// The Local hub's GitHub PR loop (docs/hub.md "Local hub"): per project with the switch on, each tick also reviews labelled
// PRs, revises `needs revision` factory PRs, watches CI, and retries rate-limited items, as the Taskcell caller workflows
// would. Review and revise are run-session runs (`prJob`), so the parallel-run limit, credential policy and audit apply.
import { parseMarkers } from '../core/comment-ledger.js';
import { failureReason } from '../core/errors.js';
import { hasInFlightLabel, hasLabel, labelForms, sameLabel, NEEDS_REVISION_LABEL, REVIEW_TRIGGER_LABEL } from '../core/labels.js';
import { DEFAULT_PR_REVIEWED_LABEL, DEFAULT_PR_REVIEWING_LABEL } from '../cli/flags.js';
import { GITHUB_RATE_LIMITED_LABEL, GITHUB_REVIEW_LABEL } from '../github-labels.js';
import { editPullRequestLabels } from '../runners/pr-watch.js';
import { DEFAULT_TRIGGER_LABELS, resumeRateLimited } from '../runners/resume-rate-limited.js';
import { watchCiFailures } from '../runners/ci-watch.js';
import { isTrustedIssueAuthor, type GhRunner } from '../tasks/github.js';
import { isFactoryBranch } from '../worktree/manager.js';

export type PrJobKind = 'review' | 'revise';
/** What a finished job reports (CreateRunResult.prJobOutcome): only `reviewed` marks a head reviewed. */
export interface PrJobOutcome { kind: 'reviewed' | 'parked'; headSha?: string }

/** What the loop needs from the Local hub worker (src/hub/local-worker.ts), so the two modules do not import each other. */
export interface PrLoopHost {
  gh: GhRunner;
  /** The CI watch's runner: a user identity (its `needs revision` must be one the reviser trusts). Default `gh`. */
  ciGh?: GhRunner;
  /** The hub App's login (`<slug>[bot]`), when one is configured: the CI watch runs as it when no user token exists (the App needs Checks and Commit statuses read). */
  appLogin?: string;
  /** The App runner for the CI watch, minted with Checks and Commit statuses read (the default push token has neither); `host.gh` when absent. */
  appGh?: GhRunner;
  /** The resume sweep's runner: it edits issue labels and comments too. Default `gh`. */
  issueGh?: GhRunner;
  /** Projects whose `needs revision` label this hub process already ensured (the CI watch adds it; `--add-label` fails on a missing one). */
  labelled?: Set<string>;
  /** Label writes that failed, replayed at the start of the next sweep. */
  pending?: PendingLabels;
  /** Failed review runs by `${slug}#${n}@${headSha}`: the second on one head goes to a person instead of the trigger. */
  failures?: Map<string, number>;
  /**
   * Second failures whose PR head could not be read, by `${slug}#${n}`: the counted head, and whether the PR was already
   * escalated (then only the check for a push during the escalation is left). Decided at the next sweep.
   */
  deferred?: Map<string, DeferredDecision>;
  /** Label settlement in flight per `${slug}#${n}`: one at a time per PR; a sweep leaves a busy PR for the next tick. */
  settling?: Map<string, Promise<void>>;
  /** The project's switch, re-read before each pass and before claiming new work. Default: always on. */
  active?: () => Promise<boolean>;
  /** Exact bot logins trusted as factory PR authors and revise requesters (`github-actions[bot]`, the hub's App bot). Never a name heuristic. */
  botLogins: readonly string[];
  /** The hub's App identity could not be resolved this sweep: another bot's PR may be the App's own, so it is not judged (retried next tick). */
  identityUnknown?: boolean;
  /** When this hub process started (epoch ms): runs do not outlive it, so a `taskcell:reviewing` claim older than this has none behind it. */
  startedAt?: number;
  /** Keys of runs in flight / handed over by this hub process (`repoPath\n…`). */
  live: Set<string>;
  seen: Set<string>;
  repoPath: string;
  slug: string;
  /** The project's trigger label (resumes accept it besides the built-in ones). */
  trigger: string;
  /** Free slots under the project's parallel-run limit. */
  room: () => Promise<number>;
  /** Hand a PR job to the run session; the run id once it took it, else the refusal. */
  start: (job: { kind: PrJobKind; pr: number }, done: (error?: Error, outcome?: PrJobOutcome) => void) => Promise<string | Error>;
  error: (message: string) => Promise<unknown>;
  pickup: (what: string) => Promise<unknown>;
  log?: (line: string) => void;
}

/** Failed PR label writes by `${slug}#${number}`: labels still to add and to remove. In memory only (a hub restart loses them). */
export type PendingLabels = Map<string, { add: string[]; remove: string[] }>;

/**
 * One PR label write of the loop. A failure is kept in `pending` (merged with what is already waiting for the PR, the
 * later write winning) for the next sweep's replay, and reported.
 */
export async function writePrLabels(
  gh: GhRunner,
  slug: string,
  pr: number,
  write: { add?: string[]; remove?: string[]; ensure?: string[] },
  pending: PendingLabels | undefined,
  report: (message: string) => Promise<unknown>,
  log: (line: string) => void = (): void => undefined,
): Promise<boolean> {
  try {
    await editPullRequestLabels(gh, slug, pr, write, log);
    return true;
  } catch (e) {
    const add = write.add ?? [];
    const remove = write.remove ?? [];
    if (pending !== undefined) {
      const was = pending.get(`${slug}#${pr}`) ?? { add: [], remove: [] };
      pending.set(`${slug}#${pr}`, {
        add: [...new Set([...was.add.filter((l) => !remove.includes(l)), ...add])],
        remove: [...new Set([...was.remove.filter((l) => !add.includes(l)), ...remove])],
      });
    }
    const what = [...add.map((l) => `+${l}`), ...remove.map((l) => `-${l}`)].join(' ');
    await report(`PR #${pr}: label write (${what}) failed${pending !== undefined ? ', retried next tick' : ''}: ${failureReason(e)}`).catch(() => undefined);
    return false;
  }
}

/** Run `fn` after any settlement already in flight for the PR `key` (`${slug}#${n}`), one at a time. */
function serial(host: PrLoopHost, key: string, fn: () => Promise<void>): Promise<void> {
  const map = host.settling;
  if (map === undefined) return fn();
  const run = (map.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  map.set(key, tail);
  void tail.then(() => { if (map.get(key) === tail) map.delete(key); });
  return run;
}

/** Replay the project's waiting label writes; each one that lands is dropped. A PR being settled is left for the next tick. */
async function replayPending(host: PrLoopHost): Promise<void> {
  const { pending, slug } = host;
  if (pending === undefined) return;
  for (const [key, write] of [...pending]) {
    if (!key.startsWith(`${slug}#`) || host.settling?.has(key) === true) continue;
    await serial(host, key, async () => {
      pending.delete(key);
      // A write that fails again is put back by the helper.
      await writePrLabels(host.gh, slug, Number(key.slice(slug.length + 1)), { ...write, ensure: write.add }, pending, host.error, host.log);
    });
  }
}

/**
 * The second failed review on `head`. A push meanwhile moved the PR past it: the new head gets its own tries (trigger
 * back), not a person. Same head: `taskcell:needs-human-review`. Head unreadable: decided next sweep, `taskcell:reviewing`
 * stays on, so nothing is started meanwhile.
 */
export interface DeferredDecision {
  head: string;
  escalated?: boolean;
  /** A confirmed review of `head` whose check for a newer head could not read the PR. */
  reviewed?: boolean;
}

/** After a confirmed review of `head`: a head pushed meanwhile gets the trigger back, so the next sweep reviews it. */
async function verifyReviewed(host: PrLoopHost, number: number, head: string): Promise<void> {
  const key = `${host.slug}#${number}`;
  let now: string;
  try {
    now = await currentHead(host.gh, host.slug, number);
  } catch (e) {
    host.deferred?.set(key, { head, reviewed: true });
    await host.error(`PR #${number}: reviewed ${head.slice(0, 7)}, but its head could not be read to check for a newer push, checked next tick: ${failureReason(e)}`).catch(() => undefined);
    return;
  }
  host.deferred?.delete(key);
  if (now !== head) await writePrLabels(host.gh, host.slug, number, { add: [REVIEW_TRIGGER_LABEL] }, host.pending, host.error, host.log);
}

/** The PR's current head; throws when it cannot be read. */
async function currentHead(gh: GhRunner, slug: string, number: number): Promise<string> {
  const now = String((JSON.parse(await gh(['pr', 'view', String(number), '--repo', slug, '--json', 'headRefOid'])) as { headRefOid?: unknown }).headRefOid ?? '');
  if (now === '') throw new Error('no head in the PR view');
  return now;
}

async function escalate(host: PrLoopHost, number: number, head: string, escalated = false): Promise<void> {
  const { gh, slug } = host;
  const key = `${slug}#${number}`;
  if (!escalated && !(await escalateHead(host, number, head))) return;
  // A push while the edit was in flight: undone, the new head gets its own tries. Unreadable, it is checked next sweep.
  // (A push after this read is not caught.)
  let after: string;
  try {
    after = await currentHead(gh, slug, number);
  } catch (e) {
    host.deferred?.set(key, { head, escalated: true });
    await host.error(`PR #${number}: escalated on ${head.slice(0, 7)}, but its head could not be read to confirm, checked next tick: ${failureReason(e)}`).catch(() => undefined);
    return;
  }
  host.deferred?.delete(key);
  if (after !== head) {
    host.failures?.delete(`${key}@${head}`);
    await writePrLabels(gh, slug, number, { remove: [GITHUB_REVIEW_LABEL], add: [REVIEW_TRIGGER_LABEL] }, host.pending, host.error, host.log);
    return;
  }
  await host.error(`PR #${number}: review failed twice on ${head.slice(0, 7)}, needs a person`).catch(() => undefined);
}

/** Puts the PR on `needs-human-review` unless its head moved past `head`; true once it did (the edit landed). */
async function escalateHead(host: PrLoopHost, number: number, head: string): Promise<boolean> {
  const { gh, slug } = host;
  const key = `${slug}#${number}`;
  let now: string;
  try {
    now = await currentHead(gh, slug, number);
  } catch (e) {
    host.deferred?.set(key, { head });
    await host.error(`PR #${number}: review failed twice on ${head.slice(0, 7)}; its head could not be read, decided next tick: ${failureReason(e)}`).catch(() => undefined);
    return false;
  }
  if (now !== head) {
    // Handing the trigger back is safe to replay blindly: a failed write stays in `pending`.
    host.deferred?.delete(key);
    host.failures?.delete(`${key}@${head}`);
    await writePrLabels(gh, slug, number, { remove: [DEFAULT_PR_REVIEWING_LABEL], add: [REVIEW_TRIGGER_LABEL] }, host.pending, host.error, host.log);
    return false;
  }
  // Never queued for a blind replay (a push meanwhile must not be escalated): the next sweep decides again from the head.
  try {
    await editPullRequestLabels(gh, slug, number, { remove: [DEFAULT_PR_REVIEWING_LABEL], add: [GITHUB_REVIEW_LABEL] }, host.log);
  } catch (e) {
    host.deferred?.set(key, { head });
    await host.error(`PR #${number}: escalating to ${GITHUB_REVIEW_LABEL} failed, decided again next tick: ${failureReason(e)}`).catch(() => undefined);
    return false;
  }
  return true;
}

interface PrRow {
  number: number;
  isDraft?: boolean;
  headRefOid?: string;
  headRefName?: string;
  isCrossRepository?: boolean;
  author?: { login?: string } | null;
  labels?: { name?: string }[];
}

const FIELDS = 'number,isDraft,headRefOid,headRefName,isCrossRepository,author,labels';
/** Review and revise listings: `gh` pages internally, so labelled PRs already handled do not hide a waiting one. */
const LIST_LIMIT = '1000';
const names = (pr: PrRow): string[] => (pr.labels ?? []).flatMap((l) => (l.name === undefined ? [] : [l.name]));
const WORKFLOWS = { review: /^(taskcell|vanguard)-pr-review\.ya?ml$/, revise: /^(taskcell|vanguard)-revise\.ya?ml$/, resume: /^(taskcell|vanguard)-resume\.ya?ml$/ } as const;
export type LoopPart = keyof typeof WORKFLOWS;

/** The parts whose caller workflow exists on the default branch: the sweep leaves those to Actions. An unreadable listing throws. */
export async function callerParts(slug: string, gh: GhRunner): Promise<LoopPart[]> {
  // No workflows directory (404) means no callers; any other failure throws, so the sweep does not run beside a caller it could not see.
  const out = await gh(['api', `repos/${slug}/contents/.github/workflows`, '--jq', '.[].name']).catch((e: unknown) => {
    if (/\b404\b|Not Found/i.test(String(e))) return '';
    throw e;
  });
  const files = out.split('\n').map((n) => n.trim());
  return (Object.keys(WORKFLOWS) as LoopPart[]).filter((part) => files.some((f) => WORKFLOWS[part].test(f)));
}

async function list(gh: GhRunner, slug: string, label: string, search?: string): Promise<PrRow[]> {
  const byNumber = new Map<number, PrRow>();
  for (const form of labelForms(label)) {
    const args = ['pr', 'list', '--repo', slug, '--state', 'open', '--label', form, ...(search !== undefined ? ['--search', search] : []), '--limit', LIST_LIMIT, '--json', FIELDS];
    for (const pr of JSON.parse(await gh(args)) as PrRow[]) byNumber.set(pr.number, pr);
  }
  return [...byNumber.values()].sort((a, b) => a.number - b.number);
}

/** `failed`: the author lookup itself failed; not a verdict, so it is not remembered and the next tick asks again. */
type Trust = 'trusted' | 'denied' | 'failed';

/**
 * A factory PR (same-repo factory branch) by an exact factory bot, or any PR by a trusted person: the pr-review caller's
 * author gate. Any other bot is denied: the issue-author classifier trusts every `[bot]` login, so a bot never reaches it.
 */
async function trustedPr(host: PrLoopHost, pr: PrRow): Promise<Trust> {
  const raw = pr.author?.login ?? '';
  // `gh pr list` names an App author `app/<slug>`; the REST API and the allowlist say `<slug>[bot]`.
  const bot = (login: string): Trust => {
    if (host.botLogins.includes(login)) return isFactoryBranch(pr.headRefName) && pr.isCrossRepository === false ? 'trusted' : 'denied';
    return host.identityUnknown === true ? 'failed' : 'denied';
  };
  const login = raw.startsWith('app/') ? `${raw.slice(4)}[bot]` : raw;
  if (login.endsWith('[bot]')) return bot(login);
  const author = await isTrustedIssueAuthor(host.slug, pr.number, undefined, host.gh);
  if (author.error !== undefined) {
    await host.error(`PR #${pr.number}: author lookup failed: ${author.error}`);
    return 'failed';
  }
  if (author.author.endsWith('[bot]')) return bot(author.author);
  return author.trusted ? 'trusted' : 'denied';
}

/**
 * The newest `needs revision` label event, judged as the revise caller judges its sender: a repo writer, or an exact factory bot.
 * `id` keys the request, so a label re-applied on the same head is a new request and is judged again. A failed lookup is
 * `undefined` (fails closed, retried next tick).
 */
async function reviseRequest(host: PrLoopHost, pr: PrRow): Promise<{ id: string; trusted: boolean } | undefined> {
  try {
    const last = (await host.gh(['api', `repos/${host.slug}/issues/${pr.number}/events`, '--paginate', '--jq', `.[] | select(.event == "labeled" and .label.name == "${NEEDS_REVISION_LABEL}") | "\\(.id) \\(.actor.login)"`])).trim().split('\n').at(-1) ?? '';
    const [id, actor] = last.split(' ');
    if (id === undefined || id === '' || actor === undefined || actor === '') return undefined;
    if (host.botLogins.includes(actor)) return { id, trusted: true };
    const permission = (await host.gh(['api', `repos/${host.slug}/collaborators/${actor}/permission`, '--jq', '.permission'])).trim();
    return { id, trusted: ['admin', 'maintain', 'write'].includes(permission) };
  } catch {
    return undefined;
  }
}

/**
 * The CI watch binds its label event to the head it evaluated (a `ci-request` comment naming the event id). Whether the request
 * for event `id` may run on the PR's current head: false when it names another head or a head a revise round already ran on.
 * A request with no such comment (a person's label, a resume's re-apply) is not bound. Undefined when the comments cannot be read.
 */
async function requestHeadCurrent(host: PrLoopHost, pr: PrRow, id: string): Promise<boolean | undefined> {
  try {
    const out = await host.gh(['api', `repos/${host.slug}/issues/${pr.number}/comments`, '--paginate', '--jq', '.[] | select((.author_association | IN("OWNER", "MEMBER", "COLLABORATOR")) or .user.type == "Bot") | .body | @json']);
    const bodies = out.split('\n').flatMap((line) => { try { const b: unknown = JSON.parse(line); return typeof b === 'string' ? [b] : []; } catch { return []; } });
    const bound = bodies.flatMap((b) => parseMarkers<{ event: string; head: string }>('ci-request', b)).find((m) => m.event === id);
    if (bound === undefined) return true;
    const head = pr.headRefOid ?? '';
    return bound.head === head && !bodies.some((b) => parseMarkers<{ head: string }>('revision', b).some((m) => m.head === head));
  } catch {
    return undefined;
  }
}

async function runJob(host: PrLoopHost, kind: PrJobKind, pr: PrRow, dedupe: string, onEnd: (error?: Error, outcome?: PrJobOutcome) => Promise<void>): Promise<boolean> {
  const key = `${host.repoPath}\n#${pr.number}:${kind}`;
  // The slot is held from before admission, so nothing else counts it free meanwhile.
  host.live.add(key);
  const admission = await host.start({ kind, pr: pr.number }, (error, outcome) => {
    host.live.delete(key);
    void onEnd(error, outcome).catch(() => undefined);
    if (error !== undefined) void host.error(`PR #${pr.number} ${kind}: ${failureReason(error)}`).catch(() => undefined);
  });
  if (typeof admission !== 'string') {
    host.live.delete(key);
    host.seen.delete(dedupe);
    await host.error(failureReason(admission));
    return false;
  }
  await host.pickup(`PR #${pr.number} (${kind})`);
  return true;
}

const isActive = (host: PrLoopHost): Promise<boolean> => host.active?.() ?? Promise.resolve(true);

/**
 * Review PRs carrying the review trigger, once per head SHA. `seen` holds heads reviewed by this process only:
 * a review parked on a provider limit is not, so its trigger restored by any resume (this hub's or a workflow's) is taken again.
 */
async function reviewSweep(host: PrLoopHost): Promise<void> {
  const { gh, slug, repoPath } = host;
  // Drafts are left out by the search itself: filtered after the limit, 100 drafts would hide every ready PR.
  for (const pr of await list(gh, slug, REVIEW_TRIGGER_LABEL, 'draft:false')) {
    if (pr.isDraft === true || (await host.room()) <= 0) continue;
    const labels = names(pr);
    const key = `${repoPath}\n#${pr.number}:review`;
    const dedupe = `${key}@${pr.headRefOid ?? ''}`;
    if (host.live.has(key) || host.seen.has(dedupe) || host.settling?.has(`${slug}#${pr.number}`) === true || hasInFlightLabel(labels) || hasLabel(labels, GITHUB_RATE_LIMITED_LABEL)) continue;
    const trust = await trustedPr(host, pr);
    if (trust === 'failed') continue;
    if (!(await isActive(host))) return;
    const edit = (e: { add?: string[]; remove?: string[] }): Promise<string> => editPullRequestLabels(gh, slug, pr.number, e, host.log);
    // Writes after the claim: a failed one is replayed next sweep, so the PR never stays stuck in `taskcell:reviewing`.
    const settle = (e: { add?: string[]; remove?: string[] }): Promise<boolean> => writePrLabels(gh, slug, pr.number, e, host.pending, host.error, host.log);
    if (trust === 'denied') {
      // Not remembered (`seen` holds confirmed reviews only): the trigger comes off, so a maintainer's re-apply, once the
      // author is eligible, is the retry. A failed removal is retried next tick.
      await edit({ remove: [REVIEW_TRIGGER_LABEL] }).catch((e: unknown) => host.error(`PR #${pr.number}: removing the review trigger from an untrusted author's PR failed: ${failureReason(e)}`));
      continue;
    }
    try {
      await edit({ remove: [REVIEW_TRIGGER_LABEL], add: [DEFAULT_PR_REVIEWING_LABEL] });
    } catch (e) {
      await host.error(`PR #${pr.number}: review claim failed: ${failureReason(e)}`);
      continue;
    }
    const started = await runJob(host, 'review', pr, dedupe, (error, outcome) => serial(host, `${slug}#${pr.number}`, async () => {
      // The job parked a provider limit itself (rate-limited label + marker): the labels are its. Only a review the
      // runner confirms marks the head reviewed; any other end leaves it for a new head or a re-label.
      if (error === undefined && outcome?.kind === 'parked') return;
      const reviewed = error === undefined && outcome?.kind === 'reviewed';
      // The head the review actually read: a push between listing and the run leaves the listed head eligible.
      const head = outcome?.headSha !== undefined && outcome.headSha !== '' ? outcome.headSha : pr.headRefOid ?? '';
      // Only this head's count is kept: a new head starts from zero.
      for (const k of [...(host.failures?.keys() ?? [])]) if (k.startsWith(`${slug}#${pr.number}@`) && k !== `${slug}#${pr.number}@${head}`) host.failures?.delete(k);
      if (reviewed) {
        host.seen.add(`${key}@${head}`);
        host.failures?.delete(`${slug}#${pr.number}@${head}`);
        await settle({ remove: [DEFAULT_PR_REVIEWING_LABEL], add: [DEFAULT_PR_REVIEWED_LABEL] });
        await verifyReviewed(host, pr.number, head);
        return;
      }
      // A review that did not publish (or ended without saying so) hands the trigger back, once per head: a second
      // failure on the same head goes to a person (re-applying the trigger is one more try), so it never loops paid runs.
      const failed = (host.failures?.get(`${slug}#${pr.number}@${head}`) ?? 0) + 1;
      host.failures?.set(`${slug}#${pr.number}@${head}`, failed);
      if (host.failures === undefined || failed < 2) {
        await settle({ remove: [DEFAULT_PR_REVIEWING_LABEL], add: [REVIEW_TRIGGER_LABEL] });
        return;
      }
      await escalate(host, pr.number, head);
    }));
    if (!started) await settle({ remove: [DEFAULT_PR_REVIEWING_LABEL], add: [REVIEW_TRIGGER_LABEL] });
  }
}

/** A `taskcell:reviewing` claim older than this has no live run behind it (a review is capped well below), whoever made it. */
const STALE_REVIEWING_MS = 3 * 60 * 60 * 1000;

/**
 * A PR still labelled `taskcell:reviewing` with no run of this hub behind it, no write waiting and no hold: a park or
 * hand-back whose label writes (and their replay, lost with a restart) failed. A claim from before this process started
 * goes back at once (no run of it can be behind it), any other once stale, so the review sweep finds the PR again.
 */
async function recoverStaleReviewing(host: PrLoopHost): Promise<void> {
  const { gh, slug, repoPath } = host;
  for (const pr of await list(gh, slug, DEFAULT_PR_REVIEWING_LABEL)) {
    const key = `${slug}#${pr.number}`;
    // A deferred decision owns the claim until it resolves: restoring the trigger would start another review of that head.
    if (host.live.has(`${repoPath}\n#${pr.number}:review`) || host.settling?.has(key) === true || host.pending?.has(key) === true || host.deferred?.has(key) === true || hasLabel(names(pr), GITHUB_RATE_LIMITED_LABEL)) continue;
    const out = await gh(['api', `repos/${slug}/issues/${pr.number}/events`, '--paginate', '--jq', '.[] | select(.event == "labeled") | "\\(.label.name) \\(.created_at)"']);
    const claimed = out.trim().split('\n').flatMap((line) => { const [name, at] = line.split(' '); return name !== undefined && at !== undefined && sameLabel(name, DEFAULT_PR_REVIEWING_LABEL) ? [Date.parse(at)] : []; }).at(-1);
    if (claimed === undefined || Number.isNaN(claimed) || (claimed >= (host.startedAt ?? -Infinity) && Date.now() - claimed < STALE_REVIEWING_MS)) continue;
    await writePrLabels(gh, slug, pr.number, { add: [REVIEW_TRIGGER_LABEL], remove: [DEFAULT_PR_REVIEWING_LABEL] }, host.pending, host.error, host.log);
  }
}

/** Revise factory PRs labelled `needs revision` (the reviser applies the feedback-author rules), once per head SHA. */
async function reviseSweep(host: PrLoopHost): Promise<void> {
  const { gh, slug, repoPath } = host;
  for (const pr of await list(gh, slug, NEEDS_REVISION_LABEL)) {
    if ((await host.room()) <= 0) return;
    const labels = names(pr);
    const key = `${repoPath}\n#${pr.number}:revise`;
    if (host.live.has(key) || hasInFlightLabel(labels) || hasLabel(labels, GITHUB_RATE_LIMITED_LABEL)) continue;
    if (!isFactoryBranch(pr.headRefName) || pr.isCrossRepository !== false) continue;
    const request = await reviseRequest(host, pr);
    if (request === undefined) {
      await host.error(`PR #${pr.number}: revise request lookup failed`);
      continue;
    }
    // Once per head SHA and label event: a re-applied label is a new request, judged again.
    const dedupe = `${key}@${pr.headRefOid ?? ''}@${request.id}`;
    if (host.seen.has(dedupe)) continue;
    const trust = request.trusted ? await trustedPr(host, pr) : 'denied';
    if (trust === 'failed') continue;
    if (trust === 'denied') {
      host.seen.add(dedupe);
      continue;
    }
    if (!(await isActive(host))) return;
    const current = await requestHeadCurrent(host, pr, request.id);
    if (current === undefined) continue;
    if (!current) {
      // Stale: the head moved after the watch evaluated it. The label comes off so the watch looks at the new head next tick.
      host.seen.add(dedupe);
      await editPullRequestLabels(gh, slug, pr.number, { remove: [NEEDS_REVISION_LABEL] }, host.log).catch(() => undefined);
      continue;
    }
    host.seen.add(dedupe);
    await runJob(host, 'revise', pr, dedupe, async () => undefined);
  }
}

/** One PR-loop pass for a project. Returns the parts skipped because the repository's own caller workflow runs them. */
export async function sweepPullRequests(host: PrLoopHost): Promise<string[]> {
  const skipped: string[] = await callerParts(host.slug, host.gh);
  const log = host.log ?? ((): void => undefined);
  const guard = async (what: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (e) {
      await host.error(`${what}: ${failureReason(e)}`).catch(() => undefined);
    }
  };
  // Label writes that failed on an earlier tick land first: the review sweep below then sees the PR as it should be.
  if (await isActive(host)) {
    await guard('label replay', () => replayPending(host));
    for (const [key, { head, escalated, reviewed }] of [...(host.deferred ?? [])]) {
      if (!key.startsWith(`${host.slug}#`) || host.settling?.has(key) === true) continue;
      const n = Number(key.slice(host.slug.length + 1));
      await guard('deferred review decision', () => serial(host, key, () => (reviewed === true ? verifyReviewed(host, n, head) : escalate(host, n, head, escalated))));
    }
  }
  // Each pass re-reads the switch: turned off mid-sweep, nothing new starts (running work is left alone).
  if (!skipped.includes('review') && (await isActive(host))) await guard('stale review recovery', () => recoverStaleReviewing(host));
  if (!skipped.includes('review') && (await isActive(host))) await guard('review sweep', () => reviewSweep(host));
  if (!skipped.includes('revise') && (await isActive(host))) await guard('revise sweep', () => reviseSweep(host));
  if (!skipped.includes('resume')) {
    if (!(await isActive(host))) return skipped;
    await guard('resume sweep', async () => {
      // Failures are per item (an issue list the credential cannot read does not stop the PRs): each still reaches the card.
      const failures: string[] = [];
      const report = await resumeRateLimited({ repoSlug: host.slug, gh: host.issueGh ?? host.gh, prGh: host.gh, ciWatch: false, listLimit: LIST_LIMIT, triggerLabels: [...DEFAULT_TRIGGER_LABELS, host.trigger], log: (line) => { if (/(failed|unlistable) ->/.test(line)) failures.push(line.replace(/^resume-rate-limited /, '')); log(line); } });
      if (report.failed.length > 0) await host.error(`resume sweep: ${failures.length > 0 ? failures.join('; ') : report.failed.join(', ')}`);
      // A resumed item may be picked up again by this process.
      for (const id of report.resumed) {
        const n = id.slice(id.lastIndexOf('#') + 1);
        host.seen.delete(`${host.repoPath}\n#${n}`);
        for (const k of [...host.seen]) if (k.startsWith(`${host.repoPath}\n#${n}:`)) host.seen.delete(k);
      }
    });
    if (!(await isActive(host))) return skipped;
    // Once per project and process: the CI watch's `needs revision` add fails on a repo that never had the label.
    if (host.labelled?.has(host.repoPath) !== true) {
      await host.gh(['label', 'create', NEEDS_REVISION_LABEL, '--repo', host.slug]).then(
        () => host.labelled?.add(host.repoPath),
        async (e: unknown) => {
          if (/already exists/i.test(failureReason(e))) host.labelled?.add(host.repoPath);
          else await host.error(`creating the "${NEEDS_REVISION_LABEL}" label failed: ${failureReason(e)}`).catch(() => undefined);
        },
      );
    }
    // The label write is awaited: the switch may have gone off meanwhile.
    if (!(await isActive(host))) return skipped;
    await guard('ci watch', async () => {
      // Per-PR failures are reported, not thrown: they reach the card.
      const failures: string[] = [];
      const report = { ciFailed: [], conflicted: [], escalated: [], failed: [] as string[] };
      let noUser = false;
      await watchCiFailures({ repoSlug: host.slug, dryRun: false, gh: host.ciGh ?? host.gh, ...(host.appLogin !== undefined ? { app: { gh: host.appGh ?? host.gh, login: host.appLogin } } : {}), report, log: (line) => {
        if (/ci-watch: skipped/.test(line)) noUser = true;
        if (/ci-watch failed ->/.test(line)) failures.push(line.replace(/^resume-rate-limited /, ''));
        log(line);
      } });
      // Said on the project card: without a user token the CI watch cannot ask the reviser for a revision.
      if (noUser) skipped.push('ci-watch (needs a user token: TASKCELL_PUSH_TOKEN or a gh login, or the hub App)');
      if (report.failed.length > 0) await host.error(`ci watch: ${failures.length > 0 ? failures.join('; ') : report.failed.join(', ')}`);
    });
  }
  return skipped;
}
