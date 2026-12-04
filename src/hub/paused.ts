// Tasks paused by a provider usage/rate limit: the hub's read of the `rate-limited` label and the
// factory's own marker comment (src/core/rate-limit-marker.ts), and the "Retry now" that does what the
// comment describes. `gh` and labels only, no model call.
import { defaultGhRunner } from '../tasks/github.js';
import type { GhRunner } from '../tasks/github.js';
import { BadRequestError } from '../sidecar/sidecar.js';
import { GITHUB_CLAIMED_LABEL, GITHUB_RATE_LIMITED_LABEL, GITHUB_REVIEW_LABEL, GITHUB_RESEARCHING_LABEL, GITHUB_SPEC_CLAIMED_LABEL } from '../github-labels.js';
import { latestRateLimitedMarker } from '../core/rate-limit-marker.js';
import type { RateLimitedMarker } from '../core/rate-limit-marker.js';
import { NEEDS_REVISION_LABEL, REVIEW_TRIGGER_LABEL, hasLabel, labelForms, sameLabel } from '../core/labels.js';
import { failureReason } from '../core/errors.js';
import { httpsUrl } from '../core/links.js';
import { columnFor, isTriggerLabel } from '../tasks/board.js';
import { listLabeledItems, trustedBodies, type GhCommentBody } from '../runners/resume-rate-limited.js';
import { assertRepoSlug } from './needs-you.js';
import type { BoardTask, PausedState, RetryPausedResult } from '../wire.js';

/** Only this many paused cards cost a `gh` comment read; the rest still show as paused, without a time. */
export const MAX_MARKER_READS = 30;
const MARKER_READ_CONCURRENCY = 4;
/** How long a paused-PR list or a marker read is reused, so the Board, Home banner and detail view share one set of `gh` calls. */
export const PAUSED_CACHE_TTL_MS = 45_000;

const caches = new WeakMap<GhRunner, Map<string, { at: number; value: Promise<unknown> }>>();

/** Per-runner, per-key short-lived cache of in-flight/settled reads; a rejected read is not kept. */
function cached<V>(gh: GhRunner, key: string, read: () => Promise<V>): Promise<V> {
  let map = caches.get(gh);
  if (map === undefined) caches.set(gh, (map = new Map()));
  const now = Date.now();
  const hit = map.get(key);
  if (hit !== undefined && now - hit.at < PAUSED_CACHE_TTL_MS) return hit.value as Promise<V>;
  // Evict every expired entry on write, so the map holds only what was read within the TTL.
  for (const [k, entry] of map) if (now - entry.at >= PAUSED_CACHE_TTL_MS) map.delete(k);
  const value = read();
  map.set(key, { at: now, value });
  value.catch(() => { if (map.get(key)?.value === value) map.delete(key); });
  return value;
}

/** Drop every cached read of one repository (after a write that changes what they would return). */
export const forgetRepo = (gh: GhRunner, repoSlug: string): void => {
  const map = caches.get(gh);
  if (map === undefined) return;
  for (const key of [...map.keys()]) if (key.startsWith(`${repoSlug}|`)) map.delete(key);
};

/** A caller workflow of the scheduled `resume-rate-limited` sweep, under its `taskcell-` or the older `vanguard-` name. */
const RESUME_CALLER = /^(taskcell|vanguard)-resume\.ya?ml$/;

/** Whether the repo's default branch has the resume caller workflow. A failed read counts as none: the hub claims a retry only for a path it saw. */
export async function hasResumeCaller(repoSlug: string, gh: GhRunner): Promise<boolean> {
  return cached(gh, `${repoSlug}|resume-caller`, async () => {
    const out = await gh(['api', `repos/${repoSlug}/contents/.github/workflows`, '--jq', '.[].name']);
    return out.split('\n').some((name) => RESUME_CALLER.test(name.trim()));
  }).catch(() => false);
}

/**
 * Whether anything the hub can see retries a paused card by itself: the resume caller on the default branch.
 * The local hub worker and `watch` never run the `resume-rate-limited` sweep (the worker skips rate-limited issues), so they do not count.
 */
export const resumePathVisible = (repoSlug: string, gh: GhRunner = defaultGhRunner): Promise<boolean> => hasResumeCaller(repoSlug, gh);

/** Stamp every paused card with whether a resume path will retry it. */
export const withAutoRetry = <T extends BoardTask>(tasks: T[], autoRetry: boolean): T[] =>
  tasks.map((t) => (t.paused === undefined ? t : { ...t, paused: { ...t.paused, autoRetry } }));

/** Shared by every repository in one list call, so the all-repositories view cannot multiply the cap. */
export interface MarkerReadBudget {
  remaining: number;
}

export const markerReadBudget = (): MarkerReadBudget => ({ remaining: MAX_MARKER_READS });

/**
 * The newest marker on issue/PR `number` from an author the scheduled resume trusts (`trustedBodies`:
 * a bot login or a repository owner/member/collaborator), so the hub shows the time that sweep acts on.
 * An outside commenter's marker is ignored.
 */
export async function ownRateLimitMarker(repoSlug: string, kind: 'issue' | 'pr', number: number, gh: GhRunner): Promise<RateLimitedMarker | undefined> {
  const out = await gh([kind, 'view', String(number), '--repo', repoSlug, '--json', kind === 'pr' ? 'comments,reviews' : 'comments']);
  const view = JSON.parse(out) as { comments?: GhCommentBody[]; reviews?: GhCommentBody[] };
  return latestRateLimitedMarker(trustedBodies([...(view.comments ?? []), ...(view.reviews ?? [])]));
}

export const pausedFrom = (marker: RateLimitedMarker | undefined): PausedState => ({
  reason: 'provider-limit',
  ...(marker !== undefined ? { until: marker.until.toISOString(), trigger: marker.trigger } : {}),
});

const refOf = (id: string): { kind: 'issue' | 'pr'; number: number } | undefined => {
  const issue = /^gh-(\d+)$/.exec(id);
  if (issue !== null) return { kind: 'issue', number: Number(issue[1]) };
  const pr = /^gh-pr-(\d+)$/.exec(id);
  return pr === null ? undefined : { kind: 'pr', number: Number(pr[1]) };
};

/** Fill `until`/`trigger` on every paused card from the factory's marker. A failed read leaves the card paused without a time. */
export async function withPausedTimes<T extends BoardTask>(repoSlug: string, tasks: T[], gh: GhRunner = defaultGhRunner, budget: MarkerReadBudget = markerReadBudget()): Promise<T[]> {
  const fetches = Math.min(tasks.filter((t) => t.paused !== undefined).length, budget.remaining);
  const paused = tasks.filter((t) => t.paused !== undefined).slice(0, fetches);
  if (paused.length === 0) return tasks;
  budget.remaining -= paused.length;
  const found = new Map<T, PausedState>();
  for (let i = 0; i < paused.length; i += MARKER_READ_CONCURRENCY) {
    await Promise.all(
      paused.slice(i, i + MARKER_READ_CONCURRENCY).map(async (t) => {
        const ref = refOf(t.id);
        if (ref === undefined) return;
        found.set(t, pausedFrom(await cached(gh, `${repoSlug}|marker|${ref.kind}|${ref.number}`, () => ownRateLimitMarker(repoSlug, ref.kind, ref.number, gh)).catch(() => undefined)));
      }),
    );
  }
  return tasks.map((t) => (found.has(t) ? { ...t, paused: found.get(t)! } : t));
}

interface GhPrLite {
  number: number;
  title: string;
  url?: string;
  labels?: Array<{ name: string }>;
}

/** Open GitHub pull requests parked by a provider limit, which `gh issue list` does not return. Listed as the scheduled resume does: `--label`, once per spelling. */
export async function pausedPullRequests(repoSlug: string, gh: GhRunner = defaultGhRunner): Promise<BoardTask[]> {
  const prs = await cached(gh, `${repoSlug}|prs`, () => listLabeledItems<GhPrLite>('pr', repoSlug, GITHUB_RATE_LIMITED_LABEL, gh, 'number,title,url,labels'));
  return prs.flatMap((pr) => {
    const labels = (pr.labels ?? []).map((label) => label.name);
    if (!hasLabel(labels, GITHUB_RATE_LIMITED_LABEL)) return [];
    const url = httpsUrl(pr.url);
    return [{
      id: `gh-pr-${pr.number}`,
      title: pr.title,
      column: columnFor(labels.join(' ')),
      state: labels[0] ?? 'open',
      source: 'github' as const,
      paused: { reason: 'provider-limit' as const },
      ...(url !== undefined ? { url } : {}),
    }];
  });
}

/** Add paused PR cards, then fill marker times for paused issues and PRs under one shared budget. */
export async function withPausedTasks(repoSlug: string, tasks: BoardTask[], gh: GhRunner = defaultGhRunner, budget: MarkerReadBudget = markerReadBudget()): Promise<BoardTask[]> {
  const prs = await pausedPullRequests(repoSlug, gh).catch(() => []);
  const ids = new Set(tasks.map((task) => task.id));
  return withPausedTimes(repoSlug, [...tasks, ...prs.filter((pr) => !ids.has(pr.id))], gh, budget);
}

/** Labels meaning the factory already took the issue (as start-task.ts). */
const STARTED_LABELS: readonly string[] = [GITHUB_CLAIMED_LABEL, GITHUB_REVIEW_LABEL, GITHUB_SPEC_CLAIMED_LABEL, GITHUB_RESEARCHING_LABEL];

/** The triggers a paused pull request's marker names: a revise round, or the PR review in either spelling (as `resume-rate-limited` accepts). */
const PR_TRIGGER_LABELS: readonly string[] = [NEEDS_REVISION_LABEL, ...labelForms(REVIEW_TRIGGER_LABEL)];

/**
 * The triggers allowed on a paused pull request. `watch-prs --label` may name a custom review label the hub
 * cannot see, so the factory marker's own trigger also counts unless it is an issue trigger of the project
 * or a factory status label (`taskcell:` / `vanguard:`).
 */
const prTriggerLabels = (markerTrigger: string, issueTriggers: readonly string[]): readonly string[] => {
  const t = markerTrigger.trim();
  const refused = t === '' || /^(taskcell|vanguard):/i.test(t) || isTriggerLabel(t) || issueTriggers.some((x) => sameLabel(x, t));
  return refused || PR_TRIGGER_LABELS.some((x) => sameLabel(x, t)) ? PR_TRIGGER_LABELS : [...PR_TRIGGER_LABELS, t];
};

/**
 * "Retry now": do what the marker comment describes — remove the rate-limited label, re-apply the recorded trigger.
 * Works on an issue or a pull request; refused when closed or already running and when there is nothing to retry with
 * (not paused, no marker from the factory, a trigger that is not one of the project's). Every refusal is before any write.
 *
 * Race with the scheduled sweep: between our `--add-label` and our hold removal, a sweep that already saw the
 * hold can still remove and re-add the trigger (a second `labeled` event, about one `gh` call wide). We do not
 * rely on `claimGate` returning 'taken' for it: that happens only when the claim's `gh issue edit` throws, and
 * the repo asserts that only against a fake `gh`. The guards in the code are `fetchHintedIssue`, which skips an
 * issue carrying the claimed label or lacking the trigger, and the caller workflow's per-issue concurrency group.
 * The repository's cache is flushed only after a successful write.
 */
/** The hold was released meanwhile and nothing re-triggered the issue: reported as is, not as "stays paused". */
class NoLongerPaused extends BadRequestError {}

export async function retryPausedTask(repoSlug: string, number: number, triggerLabels: readonly string[], gh: GhRunner = defaultGhRunner): Promise<RetryPausedResult> {
  assertRepoSlug(repoSlug);
  if (!Number.isInteger(number) || number <= 0) throw new BadRequestError(`number must be a positive integer, got ${String(number)}`);
  const n = String(number);
  const issue = JSON.parse(await gh(['api', `repos/${repoSlug}/issues/${n}`])) as { state: string; labels: { name: string }[]; pull_request?: unknown };
  const kind = issue.pull_request != null ? 'pr' : 'issue';
  if (issue.state !== 'open') throw new BadRequestError(`#${n} is closed; the factory only starts open issues.`);
  const names = issue.labels.map((l) => l.name);
  const held = names.filter((x) => sameLabel(x, GITHUB_RATE_LIMITED_LABEL));
  if (held.length === 0) throw new BadRequestError(`#${n} is not paused by a provider limit; nothing was changed.`);
  const isStarted = (x: string): boolean => STARTED_LABELS.some((s) => sameLabel(s, x));
  const started = names.filter(isStarted);
  if (started.length > 0) throw new BadRequestError(`#${n} is already running or queued (${started.join(', ')}); nothing was changed.`);
  const marker = await ownRateLimitMarker(repoSlug, kind, number, gh);
  if (marker === undefined) throw new BadRequestError(`#${n} has no rate-limit marker from the factory, so the trigger to re-apply is unknown; re-apply it on GitHub.`);
  const allowed = kind === 'pr' ? prTriggerLabels(marker.trigger, triggerLabels) : triggerLabels;
  const trigger = allowed.find((t) => t.toLowerCase() === marker.trigger.toLowerCase());
  if (trigger === undefined) throw new BadRequestError(`"${marker.trigger}" is not a trigger label of this project (${allowed.join(', ')}); nothing was changed.`);

  const edit = (flag: string, l: string): Promise<string> => gh([kind, 'edit', n, '--repo', repoSlug, flag, l]);
  try {
    // Establish the label before touching the issue. Unlike the shared best-effort helper, every
    // read/create failure surfaces: the hold must remain the durable state until the trigger lands.
    const repoLabels = (JSON.parse(await gh(['label', 'list', '--repo', repoSlug, '--limit', '1000', '--json', 'name'])) as Array<{ name: string }>).map((label) => label.name);
    if (!repoLabels.some((label) => label.toLowerCase() === trigger.toLowerCase())) {
      await gh(['label', 'create', trigger, '--repo', repoSlug]);
    }
    // GitHub sends no `labeled` event for a label already present. Remove any stale trigger while the
    // hold is still on, add the recorded trigger, and only then release the provider-limit hold.
    // Re-read just before writing: a scheduled resume (or a claim) that released the hold meanwhile has
    // already re-triggered the issue, and adding the trigger again would fire a second `labeled` event.
    const now = (JSON.parse(await gh(['api', `repos/${repoSlug}/issues/${n}`])) as { labels: { name: string }[] }).labels.map((l) => l.name);
    if (!now.some((x) => sameLabel(x, GITHUB_RATE_LIMITED_LABEL))) {
      // The hold went away meanwhile: succeed only if something re-triggered the issue (the sweep), not if a person
      // just removed the hold. Re-triggered means a run started (a started label), or the recorded trigger is on now
      // but was not at the first read (freshly added); a trigger that was already there is stale and does not count.
      const isTrigger = (x: string): boolean => x.toLowerCase() === trigger.toLowerCase();
      const retriggered = now.some(isStarted) || (now.some(isTrigger) && !names.some(isTrigger));
      if (!retriggered) throw new NoLongerPaused(`#${n} is no longer paused; nothing was changed.`);
      return { label: trigger };
    }
    const stale = now.filter((name) => allowed.some((candidate) => candidate.toLowerCase() === name.toLowerCase()) || isTriggerLabel(name));
    for (const label of stale) await edit('--remove-label', label);
    await edit('--add-label', trigger);
  } catch (error) {
    if (error instanceof NoLongerPaused) throw error; // "stays paused" would be false here
    throw new BadRequestError(`#${n} stays paused: ${failureReason(error)}`);
  }
  try {
    for (const hold of held) await edit('--remove-label', hold);
  } catch (error) {
    // The trigger is on: the factory starts the issue and its claim releases the hold, so this is not "still paused".
    throw new BadRequestError(`#${n} was re-triggered ("${trigger}" added), but the rate-limited label could not be removed: ${failureReason(error)}`);
  } finally {
    forgetRepo(gh, repoSlug);
  }
  return { label: trigger };
}
