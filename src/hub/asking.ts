// Runs whose agent stopped to ask the person (RunSummary.asked) as "Needs you" items, for hub-board cards and tracker
// cards alike, and the reply that answers one. Run records only: no model call, no tracker read to list them.
import { BadRequestError } from '../sidecar/sidecar.js';
import { githubSlug } from './command-kit.js';
import { commentGithubIssue, defaultGhRunner, type GhRunner } from '../tasks/github.js';
import { readAppConfig, type AppConfig } from './app-config.js';
import { isRunLocation } from './projects.js';
import { readLocalWorker } from './local-worker.js';
import { factoryState } from './factory-checklist.js';
import { failureReason } from '../core/errors.js';
import { answerHubGate, hubQuestionAnswered } from '../runners/stage-gate-stores.js';
import { editHubTask, listHubTasks, MAX_BODY_LENGTH, type HubTaskOwner } from './hub-tasks.js';
import { defaultRunsRoot, listRunSummaries } from './runs.js';
import { newestRuns } from './card-view.js';
import { ensureLabel, listNeedsYou, withLastComments, type CommentMemo, type NeedsYouList } from './needs-you.js';
import { DEFAULT_GITHUB_AGENT_LABEL } from '../core/labels.js';
import { isReviewStage, primaryFailureReason } from '../core/primary-failure.js';
import { withCiRuns } from './ci-metrics.js';
import type { NeedsYouItem, RunSummary } from '../wire.js';

/** How many of the newest reviewed runs are looked at, and how many of them must show the refusal. */
const CREDENTIAL_WINDOW = 5;
const CREDENTIAL_MIN_REFUSALS = 2;

/**
 * One item per provider whose credential the primary reviewer keeps being refused on (the fallback reviewed instead):
 * at least CREDENTIAL_MIN_REFUSALS of the newest CREDENTIAL_WINDOW reviewed runs. It goes away once the primary reviews again.
 */
export function credentialItems(summaries: readonly RunSummary[]): NeedsYouItem[] {
  const recent = summaries.filter((s) => s.stages.some(isReviewStage)).slice(0, CREDENTIAL_WINDOW);
  const counts = new Map<string, number>();
  for (const s of recent) if (s.reviewFallback?.auth === true) counts.set(s.reviewFallback.provider, (counts.get(s.reviewFallback.provider) ?? 0) + 1);
  return [...counts].filter(([, n]) => n >= CREDENTIAL_MIN_REFUSALS).map(([provider, n]) => ({
    id: `credential:${provider}`,
    kind: 'credential' as const,
    number: 0,
    repoSlug: '',
    title: `${provider} credential refused on ${n} of the last ${recent.length} reviews`,
    url: '',
    reason: 'credential',
    lastComment: { author: 'taskcell', body: `The fallback reviewed instead, so runs stay green. ${primaryFailureReason({ provider, kind: 'auth' })}` },
  }));
}

const issueNumberOf = (key: string): number | undefined => {
  const m = /^gh-(\d+)$/.exec(key);
  return m ? Number(m[1]) : undefined;
};

/** Where a GitHub card's answer goes: the repository, its trigger label, and the `gh` runner. */
export interface GithubAnswerTarget {
  repoSlug: string;
  agentLabel?: string;
  gh?: GhRunner;
}

/**
 * Whether issue `number` still waits on an answer: open, and not carrying the trigger label an answer puts back (the
 * issue flow's own marker that it went back to the factory). Undefined when `gh` cannot tell.
 */
async function issueAwaitsAnswer(target: GithubAnswerTarget, number: number): Promise<boolean | undefined> {
  const label = target.agentLabel ?? DEFAULT_GITHUB_AGENT_LABEL;
  try {
    const out = await (target.gh ?? defaultGhRunner)(['issue', 'view', String(number), '--repo', target.repoSlug, '--json', 'state,labels']);
    const issue = JSON.parse(out) as { state?: string; labels?: { name?: string }[] };
    return issue.state === 'OPEN' && !(issue.labels ?? []).some((l) => l.name === label);
  } catch {
    return undefined;
  }
}

/**
 * Cards whose newest run's agent stopped to ask (kind `card`, ask `question`). A hub-board card counts until it is
 * answered, retried or accepted; a GitHub card only when that run opened no pull request (a PR waits
 * in the list on its own), the issue number is known, and, with a `github` target, the issue is open and not
 * already answered (it carries the trigger label again). A `gh` failure keeps the card listed. `id` is the card id.
 */
export async function askingCards(configDir: string, repoPath: string, github?: GithubAnswerTarget, onUnread?: () => void): Promise<NeedsYouItem[]> {
  const summaries = await listRunSummaries(defaultRunsRoot(repoPath)).catch(() => {
    onUnread?.();
    return [];
  });
  const runs = newestRuns(summaries);
  const hub = (await readAppConfig(repoPath)).taskSource === 'hub';
  const tasks = hub ? new Map((await listHubTasks(configDir, repoPath)).map((t) => [t.id, t])) : undefined;
  const items: NeedsYouItem[] = [];
  for (const [key, run] of runs) {
    if (run.asked === undefined) continue;
    const task = tasks?.get(key);
    const number = tasks !== undefined ? Number(key.slice('hub-'.length)) : issueNumberOf(key);
    // A hub card waits while it is failed (an answer, a Retry or an Accept moves it on); hub-board.ts marks the same cards `asked`.
    if (tasks !== undefined ? task?.status !== 'failed' : run.prUrl !== undefined) continue;
    if (number === undefined || !Number.isInteger(number)) continue;
    if (task !== undefined && (await hubQuestionAnswered(repoPath, task.id, run.timestamp))) continue;
    if (tasks === undefined && github !== undefined && (await issueAwaitsAnswer(github, number)) === false) continue;
    items.push({
      id: key,
      kind: 'card',
      number,
      repoSlug: '',
      title: task?.title ?? `Issue #${number}`,
      url: '',
      reason: 'asked',
      ask: 'question',
      lastComment: { author: 'agent', body: run.asked },
    });
  }
  // Workflow reviews reach the hub through the metrics branch (`taskcell metrics push`), not local records.
  const reviewed = await withCiRuns(repoPath, summaries).catch(() => summaries);
  return [...items, ...credentialItems(reviewed)];
}

/** A GitHub card's answer target: the repository and its configured trigger label (app.json `label`). */
async function answerTarget(repoPath: string, repoSlug: string | undefined, gh?: GhRunner): Promise<GithubAnswerTarget | undefined> {
  if (repoSlug === undefined) return undefined;
  const { label } = await readAppConfig(repoPath);
  return { repoSlug, ...(label?.trim() ? { agentLabel: label } : {}), ...(gh !== undefined ? { gh } : {}) };
}

/** How long a repository's read of GitHub's waiting items is kept: the board polls every 5-20 s, the read is tracker calls. */
const NEEDS_YOU_TTL_MS = 60_000;

/** What waits in one repository. `unchecked`: GitHub could not be read; its items are the last good ones (none yet: none). */
export interface NeedsYouRead {
  items: NeedsYouItem[];
  unchecked?: true;
  /** A soft GitHub search failed: the list may miss rows. */
  incomplete?: true;
  /** The run summaries could not be read: a card missing from `items` may still wait. */
  cardsUnread?: true;
}

interface GithubRead {
  at: number;
  /** GitHub's needs-info issues and PRs. */
  items: Promise<NeedsYouList>;
  /** Last comments fetched for Home's lists, kept per item; carried from a short read to the next one, an item whose `updatedAt` changed is dropped from it. */
  comments: CommentMemo;
  /** The `updatedAt` each memoized comment was fetched for. */
  stamps: Map<string, string | undefined>;
  /** The read failed: kept (as a failure) for FAILED_TTL_MS only. */
  failed?: true;
  /** The first read after a drop: kept for AFTER_DROP_TTL_MS only. */
  short?: true;
  /** The `gh issue view` answers of this read's cards, shared until it expires. */
  views: Map<string, Promise<string>>;
}
/** How long a failed read is kept: long enough that a rate-limited poll does not retry every few seconds. */
const FAILED_TTL_MS = 15_000;
/** How long the first read after a drop (Merge, Reply, a card change) is kept: a stale search answer read right after it must not stick for NEEDS_YOU_TTL_MS. */
const AFTER_DROP_TTL_MS = 3_000;
/** How long last-good items are served while GitHub cannot be read; older ones are dropped, not shown as current. */
const LAST_GOOD_MAX_AGE_MS = 10 * 60_000;
const githubCache = new Map<string, GithubRead>();
const lastGood = new Map<string, { at: number; items: NeedsYouItem[] }>();
/** Repositories whose read was dropped and not yet re-read, and when; an entry no read came for is forgotten after LAST_GOOD_MAX_AGE_MS. */
const dropped = new Map<string, number>();

/**
 * What waits on the person in one repository, shared by the board (`list_tasks`) and Home (`list_needs_you`).
 * GitHub's side (for every project with a GitHub remote, whatever its task source) is kept for NEEDS_YOU_TTL_MS and shared
 * by concurrent reads; the board gets no per-item comments, Home's lists fetch them once per item (`withLastComments`); a reply, a merge or a card change forgets it
 * (`forgetBoardWaiting`). The cards whose run stopped to ask come from run records and are read on each call. A failed
 * GitHub read is kept for FAILED_TTL_MS: it returns the last good items flagged `unchecked`.
 */
export async function cachedNeedsYou(
  configDir: string,
  repoPath: string,
  gh?: GhRunner,
  /** Home's lists pass the comment-fetch budget (shared across repositories); the board passes none and gets no comments. */
  commentBudget?: { remaining: number },
  /** False for a caller that only needs GitHub's issues and PRs (a membership check): the run-record cards are not read. */
  withCards = true,
): Promise<NeedsYouRead> {
  const repoSlug = await githubSlug(repoPath);
  const held = githubCache.get(repoPath);
  const carried = held?.short && !held.failed ? held : undefined;
  const entry: GithubRead = held !== undefined && Date.now() - held.at < (held.failed ? FAILED_TTL_MS : held.short ? AFTER_DROP_TTL_MS : NEEDS_YOU_TTL_MS)
    ? held
    : {
      at: Date.now(),
      ...(takeDropped(repoPath) ? { short: true as const } : {}),
      items: repoSlug === undefined ? Promise.resolve([]) : runsInCi(configDir, repoPath).then((inCi) => listNeedsYou(repoSlug, gh, { commentBudget: { remaining: 0 }, inCi })),
      // The short read after a drop hands its comments on, so they are fetched once, not once more when it expires.
      comments: carried?.comments ?? new Map(),
      stamps: carried?.stamps ?? new Map(),
      views: new Map(),
    };
  githubCache.set(repoPath, entry);
  let unchecked = false;
  const github = await entry.items.catch(() => {
    unchecked = true;
    entry.failed = true;
    const good = lastGood.get(repoPath);
    if (good !== undefined && Date.now() - good.at >= LAST_GOOD_MAX_AGE_MS) lastGood.delete(repoPath);
    return lastGood.get(repoPath)?.items ?? [];
  });
  // An incomplete read is kept for the short failure TTL only, so the missing rows are looked for again soon.
  const incomplete = !unchecked && (github as NeedsYouList).incomplete === true;
  if (incomplete) entry.failed = true;
  // A comment is kept only for the item version it was fetched for; an item without `updatedAt` cannot tell, so it is fetched again.
  for (const id of [...entry.comments.keys()]) {
    const item = github.find((i) => i.id === id);
    if (item === undefined || item.updatedAt === undefined || entry.stamps.get(id) !== item.updatedAt) {
      entry.comments.delete(id);
      entry.stamps.delete(id);
    }
  }
  const run = gh ?? defaultGhRunner;
  const memo: GhRunner = (args) => {
    const key = args.join('\0');
    const kept = entry.views.get(key);
    if (kept !== undefined) return kept;
    const read = run(args);
    entry.views.set(key, read);
    read.catch(() => entry.views.delete(key));
    return read;
  };
  const target = withCards ? await answerTarget(repoPath, repoSlug, memo) : undefined;
  // While GitHub cannot be read, no per-item comment fetches (each would fail too): the last good items keep their comments.
  const waiting = commentBudget !== undefined && repoSlug !== undefined && !unchecked ? await withLastComments(repoSlug, github, run, entry.comments, commentBudget) : github;
  for (const i of github) if (entry.comments.has(i.id) && !entry.stamps.has(i.id)) entry.stamps.set(i.id, i.updatedAt);
  // An incomplete read never replaces the last complete one, so a later hard failure still falls back to every row.
  if (!unchecked && !incomplete && githubCache.get(repoPath) === entry) {
    // The board reads fetch no comments: keep those an earlier read of the same (unchanged) item had.
    const before = new Map(lastGood.get(repoPath)?.items.map((i) => [i.id, i]));
    lastGood.set(repoPath, {
      at: Date.now(),
      items: waiting.map((i) => {
        const old = before.get(i.id);
        return i.lastComment !== undefined || old?.lastComment === undefined || i.updatedAt === undefined || old.updatedAt !== i.updatedAt
          ? i
          : { ...i, lastComment: old.lastComment, ...(old.ask !== undefined ? { ask: old.ask } : {}), ...(old.stop !== undefined ? { stop: old.stop } : {}) };
      }),
    });
  }
  let cardsUnread = false;
  const cards = withCards ? await askingCards(configDir, repoPath, target, () => { cardsUnread = true; }) : [];
  return { items: [...waiting, ...cards], ...(cardsUnread ? { cardsUnread: true as const } : {}), ...(unchecked ? { unchecked: true as const } : {}), ...(incomplete ? { incomplete: true as const } : {}) };
}

/**
 * The project runs in CI, read as the desktop's `runsOn` reads it: a ready CI factory wins over the stored location, a
 * Hub-board project's unset location is the local hub, else GitHub Actions unless set otherwise; and the hub's local worker is off for it.
 */
export async function runsInCi(configDir: string, repoPath: string): Promise<boolean> {
  // A parsed `null` is no config: read as the defaults, it must not fail the waiting list.
  const cfg = await readAppConfig(repoPath) as AppConfig | null;
  const hubBoard = cfg?.taskSource === 'hub';
  const factoryReady = !hubBoard && await factoryState(repoPath).then((f) => f.state === 'ready', () => false);
  const location = isRunLocation(cfg?.runLocation) ? cfg.runLocation : (hubBoard ? 'local' : 'github-actions');
  if (!factoryReady && location !== 'github-actions') return false;
  return !(await readLocalWorker(configDir, repoPath).then((r) => r.enabled, () => false));
}

/** Drop a repository's kept read of what waits: something was answered, merged or moved on. */
export function forgetBoardWaiting(repoPath: string): void {
  githubCache.delete(repoPath);
  lastGood.delete(repoPath);
  const now = Date.now();
  for (const [path, at] of dropped) if (now - at >= LAST_GOOD_MAX_AGE_MS) dropped.delete(path);
  dropped.set(repoPath, now);
}

/** Whether `repoPath` was dropped and not re-read since (and recently enough to matter); clears the mark. */
function takeDropped(repoPath: string): boolean {
  const at = dropped.get(repoPath);
  dropped.delete(repoPath);
  return at !== undefined && Date.now() - at < LAST_GOOD_MAX_AGE_MS;
}

/**
 * Answer a card that waits on a question: a hub-board card gets the answer appended to its body and goes back to To do
 * as `owner` (Retry); a GitHub issue gets the answer as a comment and the trigger label again. Refused when the card no
 * longer waits on a question.
 */
export async function answerCard(
  opts: { configDir: string; repoPath: string; id: string; body: string; owner: HubTaskOwner; repoSlug?: string; agentLabel?: string; gh?: GhRunner },
): Promise<void> {
  const { configDir, repoPath, id, body } = opts;
  const github = opts.repoSlug !== undefined ? { repoSlug: opts.repoSlug, ...(opts.agentLabel !== undefined ? { agentLabel: opts.agentLabel } : {}), ...(opts.gh !== undefined ? { gh: opts.gh } : {}) } : undefined;
  if (!(await askingCards(configDir, repoPath, github)).some((i) => i.id === id)) throw new BadRequestError(`${id} is not waiting for an answer`);
  if ((await readAppConfig(repoPath)).taskSource === 'hub') {
    const card = (await listHubTasks(configDir, repoPath)).find((t) => t.id === id);
    const answered = (text: string): string => `${text}\n\n## Answer\n${body}`;
    const undo = card !== undefined && answered(card.body).length <= MAX_BODY_LENGTH
      ? await answerHubGate(repoPath, id, body, { title: card.title, before: card.body, after: answered(card.body) })
      : undefined;
    let written: string | undefined;
    await editHubTask(configDir, repoPath, id, (t) => {
      const next = answered(t.body);
      if (next.length > MAX_BODY_LENGTH) throw new BadRequestError(`the answer makes the task body longer than ${MAX_BODY_LENGTH} characters`);
      t.body = written = next;
      t.status = 'todo';
      delete t.reason;
      delete t.result;
      delete t.accepted;
      t.owner = opts.owner;
    }).catch(async (error: unknown) => {
      // The write can fail after the card was stored (the journal's removal): the answer stands, and so does its gate reply.
      const stored = written === undefined ? [] : await listHubTasks(configDir, repoPath).catch(() => undefined);
      if (stored === undefined) {
        // The card may hold the answer: taking the reply back could leave it with a stale gate.
        console.warn(`taskcell: ${id} may have taken the answer (its board cannot be read), so its gate reply is kept`);
        throw error;
      }
      if (stored.some((t) => t.id === id && t.body === written)) {
        console.warn(`taskcell: ${id} took the answer, but its write did not finish: ${failureReason(error)}`);
        return;
      }
      // The card did not move: take the reply back, so the question stays and a Retry finds the gate as it was.
      await undo?.().catch((e: unknown) => console.warn(`taskcell: ${id} could not take the gate reply back: ${failureReason(e)}`));
      throw error;
    });
    return;
  }
  const number = issueNumberOf(id);
  if (github === undefined || number === undefined) throw new BadRequestError(`${id}: this project has no GitHub remote`);
  // The list keeps a card `gh` could not check; an answer needs a positive read (the issue flow's issueIsWaiting rule).
  if ((await issueAwaitsAnswer(github, number)) !== true) throw new BadRequestError(`${id} is not waiting for an answer (closed, already answered, or GitHub could not be read)`);
  const label = opts.agentLabel ?? DEFAULT_GITHUB_AGENT_LABEL;
  const gh = opts.gh ?? defaultGhRunner;
  await commentGithubIssue(github.repoSlug, String(number), body, gh);
  await ensureLabel(github.repoSlug, label, gh);
  await gh(['issue', 'edit', String(number), '--repo', github.repoSlug, '--add-label', label]);
}
