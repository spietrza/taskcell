import { failureReason } from '../core/errors.js';
import { latestRateLimitedMarker } from '../core/rate-limit-marker.js';
import { hasLabel, labelForms, resolveAdds, resolveRemovals, sameLabel } from '../core/labels.js';
import { GITHUB_CLAIMED_LABEL, GITHUB_RATE_LIMITED_LABEL, GITHUB_REVIEW_LABEL, GITHUB_SPEC_CLAIMED_LABEL, GITHUB_WAITING_LABEL } from '../github-labels.js';
import { watchCiFailures } from './ci-watch.js';
import { classifyAuthor } from '../tasks/comment-trust.js';
import { checkDependencies, parseWaitingMarker } from '../tasks/dependencies.js';
import { defaultGhRunner } from '../tasks/github.js';
import { findOverlapMarker } from '../tasks/overlap.js';
import type { RateLimitedMarker } from '../core/rate-limit-marker.js';
import type { GhRunner } from '../tasks/github.js';

/** Default trigger labels a marker may name; `triggerLabels` replaces them for repos with their own names. */
export const DEFAULT_TRIGGER_LABELS: ReadonlySet<string> = new Set(['ready for agent', 'ready for spec', 'needs revision', 'ready for taskcell review', 'ready for vanguard review']);

/** Cap on parked items read per sweep, as watch-prs uses for its own label-filtered list. */
const LIST_LIMIT = '100';

export interface ResumeRateLimitedOptions {
  /** owner/repo whose parked issues and PRs to sweep. */
  repoSlug: string;
  /** Labels a marker may name (a pasted marker must not apply any other label). Default: DEFAULT_TRIGGER_LABELS. */
  triggerLabels?: readonly string[];
  /**
   * Labels meaning a waiting issue already started (claimed, in review, spec-claimed); must match the
   * watch's --claimed-state / --review-state / --spec-claimed-label. Default: the built-in labels.
   */
  startedLabels?: readonly string[];
  /** Other repos a dependency may be read from; must match the watch's --dependency-repos. */
  dependencyRepos?: readonly string[];
  /** Report what would be re-triggered and edit nothing. */
  dryRun?: boolean;
  /** Revise factory PRs whose required checks failed or that conflict with their base (needs a user token). Default: true. */
  ciWatch?: boolean;
  /** Test seam: the wait between re-reads of an UNKNOWN mergeStateStatus. */
  sleep?: (ms: number) => Promise<void>;
  /** Clock for the `until` comparison (injected by tests). */
  now?: Date;
  gh?: GhRunner;
  /** The runner for PRs (their hold, marker and trigger, and the CI watch) when it differs from `gh` (the Local hub: its App token has no Issues access). Default `gh`. */
  prGh?: GhRunner;
  /** `--limit` of the parked listings (not the dependency-waiting issues). Default '100' (the Actions CLI); the Local hub lists further. */
  listLimit?: string;
  log?: (line: string) => void;
}

export interface ResumeRateLimitedReport {
  /** Items whose trigger label was re-applied (or would be, under --dry-run). */
  resumed: string[];
  /** Items whose marker names a reset time still in the future. */
  waiting: string[];
  /** Items carrying the label with no usable marker — a human has to decide what to do with them. */
  skipped: string[];
  failed: string[];
  /** Factory PRs a CI-failure comment was posted on (or would be, under --dry-run), one line each. */
  ciFailed: string[];
  /** Factory PRs a base-conflict comment was posted on (or would be, under --dry-run), one line each. */
  conflicted: string[];
  /** Factory PRs the CI watch gave up on at its cap (a comment and `taskcell:needs-human-review`, or would be under --dry-run), one line each. */
  escalated: string[];
}

export interface GhCommentBody {
  body?: string | null;
  author?: { login?: string } | null;
  authorAssociation?: string;
  createdAt?: string;
  /** `gh pr view --json reviews` timestamps a review with submittedAt, not createdAt. */
  submittedAt?: string;
}

type ParkedKind = 'issue' | 'pr';

/**
 * Trusted comment bodies, oldest first (what latestRateLimitedMarker expects). An untrusted author's
 * body is dropped before the marker scan: the marker is plain text anyone can paste, and it names
 * both the reset time this command waits for and the label it re-applies.
 */
export function trustedBodies(entries: readonly GhCommentBody[]): string[] {
  const at = (entry: GhCommentBody): string => entry.createdAt ?? entry.submittedAt ?? '';
  return entries
    .filter((entry) => classifyAuthor(entry.author?.login ?? '', entry.authorAssociation ?? '') !== 'untrusted')
    .sort((a, b) => at(a).localeCompare(at(b)))
    .map((entry) => entry.body ?? '');
}

/** Open issues (or PRs) carrying the hold label. `gh issue list` never returns PRs, so both are swept. */
async function listParked(kind: ParkedKind, repoSlug: string, gh: GhRunner, limit = LIST_LIMIT): Promise<number[]> {
  return listLabeled(kind, repoSlug, GITHUB_RATE_LIMITED_LABEL, gh, limit);
}

/** Open issues/PRs carrying a label under either spelling (a repo may still hold the pre-rename `vanguard:*` form). */
async function listLabeled(kind: ParkedKind, repoSlug: string, label: string, gh: GhRunner, limit = LIST_LIMIT): Promise<number[]> {
  return (await listLabeledItems<{ number: number }>(kind, repoSlug, label, gh, 'number', limit)).map((item) => item.number);
}

/** `listLabeled` with the `--json` fields the caller needs (always including `number`), one item per number. */
export async function listLabeledItems<T extends { number: number }>(kind: ParkedKind, repoSlug: string, label: string, gh: GhRunner, fields: string, limit = LIST_LIMIT): Promise<T[]> {
  const items = new Map<number, T>();
  const outs = await Promise.all(labelForms(label).map((form) => gh([kind, 'list', '--repo', repoSlug, '--state', 'open', '--label', form, '--limit', limit, '--json', fields])));
  for (const out of outs) for (const item of JSON.parse(out) as Partial<T>[]) if (item.number !== undefined) items.set(item.number, item as T);
  return [...items.values()];
}

/** The newest marker on the item. A PR carries it as a comment (pr-watch) or a review (revise-pr). */
async function latestMarker(kind: ParkedKind, repoSlug: string, number: number, gh: GhRunner): Promise<RateLimitedMarker | undefined> {
  // `gh issue view` has no `reviews` field to ask for; an issue's marker is always a comment.
  const fields = kind === 'issue' ? 'comments,labels' : 'comments,reviews,labels';
  const view = JSON.parse(await gh([kind, 'view', String(number), '--repo', repoSlug, '--json', fields])) as {
    comments?: GhCommentBody[];
    reviews?: GhCommentBody[];
    labels?: { name?: string }[];
  };
  // Re-read the hold on the item itself: label-filtered lists lag, and a claim may have released it.
  if (!(view.labels ?? []).some((label) => label.name !== undefined && sameLabel(label.name, GITHUB_RATE_LIMITED_LABEL))) return undefined;
  return latestRateLimitedMarker(trustedBodies([...(view.comments ?? []), ...(view.reviews ?? [])]));
}

const labelsOfView = (view: { labels?: { name?: string }[] }): string[] => (view.labels ?? []).flatMap((label) => (label.name === undefined ? [] : [label.name]));
const removeFlags = (labels: readonly string[]): string[] => labels.flatMap((l) => ['--remove-label', l]);

/**
 * Whether the trigger's latest label event is this sweep's own identity applying it at or after `since` (an earlier sweep
 * whose hold removal failed), so that fire still stands. Only its own writes count: another actor's event (a
 * `GITHUB_TOKEN` write starts no workflow) is no proof the stage was restarted. An unreadable timeline or identity
 * counts as not fired.
 */
async function firedSince(item: { repoSlug: string; number: number }, trigger: string, since: Date, gh: GhRunner): Promise<boolean> {
  try {
    const self = (await gh(['api', 'user', '--jq', '.login'])).trim();
    if (self === '') return false;
    const out = await gh(['api', `repos/${item.repoSlug}/issues/${item.number}/events`, '--paginate', '--jq', '.[] | select(.event == "labeled" or .event == "unlabeled") | "\\(.event)\\t\\(.label.name)\\t\\(.created_at)\\t\\(.actor.login)"']);
    // Only the trigger's latest event counts: removed since (or last added before `since`), it is not standing from that fire.
    const last = out.split('\n').map((line) => line.split('\t')).filter(([, name]) => name !== undefined && sameLabel(name, trigger)).at(-1);
    if (last === undefined) return false;
    const [event, , at = '', actor] = last;
    return event === 'labeled' && actor === self && Date.parse(at) >= since.getTime();
  } catch {
    return false;
  }
}

/**
 * Release the hold, then re-trigger the stage. The trigger label is removed and added back rather
 * than just added: GitHub fires `labeled` only for a label that was not already there, and a parked
 * PR still carries its trigger label (revise-pr drops only `taskcell:revising`). The hold label goes
 * last: a failed trigger write leaves the hold for the next sweep to retry.
 */
async function retrigger(item: { kind: ParkedKind; repoSlug: string; number: number }, trigger: string, hold: string, gh: GhRunner, labels?: readonly string[], since?: Date): Promise<void> {
  const edit = (labels: string[]): Promise<string> => gh([item.kind, 'edit', String(item.number), '--repo', item.repoSlug, ...labels]);
  const present = async (): Promise<readonly string[]> => labels ?? labelsOfView(JSON.parse(await gh([item.kind, 'view', String(item.number), '--repo', item.repoSlug, '--json', 'labels'])) as { labels?: { name?: string }[] });
  // The marker may name a spelling this repo never created; both edits fail on a label the repo lacks.
  const [name = trigger] = await resolveAdds([trigger], item.repoSlug, gh);
  // A trigger event already fired since the reset (an earlier sweep whose hold removal failed): firing again would queue a second run.
  if (since === undefined || !(await firedSince(item, trigger, since, gh))) {
    await edit(['--remove-label', name]);
    await edit(['--add-label', name]);
  }
  // Hold last: while the trigger has not landed the hold (and its marker) keeps the item for the next sweep.
  // Already released (nothing to remove): `gh ... edit` without a field flag fails, so skip it.
  const held = await resolveRemovals([hold], present);
  if (held.length > 0) await edit(removeFlags(held));
}

/**
 * An overlap hold (see holdForOverlap) lasts until its deadline (in its marker) or until every PR/run it
 * names is over: a PR closed/merged, a run's issue closed or no longer `taskcell:running` (failed,
 * needs-info, in review). Returns why it still holds, undefined when it is over.
 */
async function overlapStillHolds(repo: string, bodies: string[], gh: GhRunner, now: Date): Promise<string | undefined> {
  const marker = findOverlapMarker([...bodies].reverse());
  if (marker === undefined || now.getTime() >= marker.until.getTime()) return undefined;
  for (const ref of marker.refs) {
    const view = JSON.parse(await gh(['api', `repos/${repo}/issues/${ref.number}`])) as { state?: string; labels?: { name?: string }[] };
    const open = view.state?.toLowerCase() === 'open';
    if (open && (ref.kind === 'pr' || (view.labels ?? []).some((label) => label.name !== undefined && sameLabel(label.name, GITHUB_CLAIMED_LABEL)))) return `overlapping ${ref.kind} #${ref.number} is still open`;
  }
  return undefined;
}

/**
 * Dependency-waiting issues (`taskcell:waiting`, see applyDependencyGate): once every blocker is done and
 * the `Start:` date has passed, drop the hold and re-apply the trigger label named in the wait comment,
 * which starts the per-issue implement run. An invalid dependency is re-triggered too, so that run
 * reports it as needs-info; a failed lookup stays parked.
 */
async function resumeWaiting(ctx: { opts: ResumeRateLimitedOptions; gh: GhRunner; log: (line: string) => void; now: Date; allowed: ReadonlySet<string>; report: ResumeRateLimitedReport }): Promise<void> {
  const { opts, gh, log, now, allowed, report } = ctx;
  const started = opts.startedLabels ?? [GITHUB_CLAIMED_LABEL, GITHUB_REVIEW_LABEL, GITHUB_SPEC_CLAIMED_LABEL];
  const waiting = await listLabeled('issue', opts.repoSlug, GITHUB_WAITING_LABEL, gh).catch((error: unknown) => {
    log(`resume-rate-limited ${opts.repoSlug}: waiting issues unlistable -> ${failureReason(error)}`);
    report.failed.push(`${opts.repoSlug} (waiting issues)`);
    return [];
  });
  for (const number of waiting) {
    const id = `${opts.repoSlug}#${number}`;
    const record = (outcome: keyof ResumeRateLimitedReport, line: string): void => {
      log(`resume-rate-limited ${id}: ${line}`);
      report[outcome].push(id);
    };
    try {
      const view = JSON.parse(await gh(['issue', 'view', String(number), '--repo', opts.repoSlug, '--json', 'number,title,body,labels,comments'])) as {
        title?: string;
        body?: string | null;
        labels?: { name?: string }[];
        comments?: GhCommentBody[];
      };
      const labels = labelsOfView(view);
      if (!hasLabel(labels, GITHUB_WAITING_LABEL)) continue;
      // Already started (or in review): the label is stale. Drop it; re-triggering would run the issue twice.
      if (started.some((label) => hasLabel(labels, label))) {
        if (opts.dryRun !== true) await gh(['issue', 'edit', String(number), '--repo', opts.repoSlug, ...removeFlags(await resolveRemovals([GITHUB_WAITING_LABEL], async () => labels))]);
        record('skipped', `skip -> already started, ${opts.dryRun === true ? 'would drop' : 'dropped'} stale ${GITHUB_WAITING_LABEL}`);
        continue;
      }
      const trusted = trustedBodies(view.comments ?? []);
      const park = trusted.map(parseWaitingMarker).filter((m) => m !== undefined).at(-1);
      const trigger = park?.trigger;
      if (trigger === undefined || ![...allowed].some((a) => sameLabel(a, trigger))) {
        record('skipped', 'skip -> no trusted waiting marker naming an allowed trigger');
        continue;
      }
      // The lookup failed again right after an earlier resume: re-triggering would only park it again.
      if (park?.kind === 'error-repeat') {
        record('skipped', `skip -> dependency lookup failed again after a resume; re-apply "${trigger}" by hand once watch can read every dependency`);
        continue;
      }
      const task = { id, title: view.title ?? '', description: view.body ?? '', labels, children: [], comments: [], ref: String(number) };
      const verdict = await checkDependencies(opts.repoSlug, task, gh, now, opts.dependencyRepos);
      const overlapWait = verdict.status === 'ready' ? await overlapStillHolds(opts.repoSlug, trusted, gh, now) : undefined;
      if (verdict.status === 'error') {
        record('failed', `failed -> ${verdict.reason}`);
      } else if (verdict.status === 'waiting') {
        record('waiting', `waiting -> ${verdict.reason}`);
      } else if (overlapWait !== undefined) {
        record('waiting', `waiting -> ${overlapWait}`);
      } else if (opts.dryRun === true) {
        record('resumed', `would re-apply "${trigger}" and drop ${GITHUB_WAITING_LABEL} (dry-run)`);
      } else {
        // The dependency lookups take a while: re-read the labels so a claim that landed meanwhile is not run twice.
        const fresh = labelsOfView(JSON.parse(await gh(['issue', 'view', String(number), '--repo', opts.repoSlug, '--json', 'labels'])) as { labels?: { name?: string }[] });
        if (!hasLabel(fresh, GITHUB_WAITING_LABEL) || started.some((label) => hasLabel(fresh, label))) {
          record('skipped', `skip -> labels changed during the check (${fresh.join(', ') || 'none'})`);
          continue;
        }
        await retrigger({ kind: 'issue', repoSlug: opts.repoSlug, number }, trigger, GITHUB_WAITING_LABEL, gh, fresh);
        record('resumed', `resumed -> re-applied "${trigger}", dropped ${GITHUB_WAITING_LABEL}`);
      }
    } catch (error) {
      record('failed', `failed -> ${failureReason(error)}`);
    }
  }
}

/**
 * Pick the factory work a provider rate or session limit parked back up. A parked issue or PR carries
 * `taskcell:rate-limited` plus a marker comment naming the reset time and the label that restarts its
 * stage (see rate-limit-marker.ts); once that time has passed, this re-applies the trigger label and
 * drops the hold. Nothing else resumes that work — the run that hit the limit is long gone — so this
 * is run on a schedule. Per-item failures are reported, not thrown: one unreachable PR must not stop
 * the sweep.
 */
export async function resumeRateLimited(opts: ResumeRateLimitedOptions): Promise<ResumeRateLimitedReport> {
  const gh = opts.gh ?? defaultGhRunner;
  const log = opts.log ?? console.log;
  const now = opts.now ?? new Date();
  const allowed = new Set(opts.triggerLabels !== undefined && opts.triggerLabels.length > 0 ? opts.triggerLabels : DEFAULT_TRIGGER_LABELS);
  const report: ResumeRateLimitedReport = { resumed: [], waiting: [], skipped: [], failed: [], ciFailed: [], conflicted: [], escalated: [] };
  for (const kind of ['issue', 'pr'] as const) {
    const kindGh = kind === 'pr' ? (opts.prGh ?? gh) : gh;
    // Per kind: an issue list the credential cannot read must not keep the PRs from being resumed (and the reverse).
    const parked = await listParked(kind, opts.repoSlug, kindGh, opts.listLimit).catch((error: unknown) => {
      log(`resume-rate-limited ${opts.repoSlug}: parked ${kind}s unlistable -> ${failureReason(error)}`);
      report.failed.push(`${opts.repoSlug} (${kind} list)`);
      return [];
    });
    for (const number of parked) {
      const id = `${opts.repoSlug}#${number}`;
      const record = (outcome: keyof ResumeRateLimitedReport, line: string): void => {
        log(`resume-rate-limited ${id}: ${line}`);
        report[outcome].push(id);
      };
      try {
        const marker = await latestMarker(kind, opts.repoSlug, number, kindGh);
        if (marker === undefined) {
          record('skipped', 'skip -> no rate-limit marker from a trusted author');
        } else if (!allowed.has(marker.trigger)) {
          record('skipped', `skip -> marker names "${marker.trigger}", not an allowed trigger (pass --trigger-labels)`);
        } else if (marker.until.getTime() > now.getTime()) {
          record('waiting', `waiting -> resets ${marker.until.toISOString()}`);
        } else if (opts.dryRun === true) {
          record('resumed', `would re-apply "${marker.trigger}" and drop ${GITHUB_RATE_LIMITED_LABEL} (dry-run)`);
        } else {
          await retrigger({ kind, repoSlug: opts.repoSlug, number }, marker.trigger, GITHUB_RATE_LIMITED_LABEL, kindGh, undefined, marker.until);
          record('resumed', `resumed -> re-applied "${marker.trigger}", dropped ${GITHUB_RATE_LIMITED_LABEL}`);
        }
      } catch (error) {
        record('failed', `failed -> ${failureReason(error)}`);
      }
    }
  }
  await resumeWaiting({ opts, gh, log, now, allowed, report });
  if (opts.ciWatch !== false) {
    await watchCiFailures({ repoSlug: opts.repoSlug, dryRun: opts.dryRun === true, gh: opts.prGh ?? gh, log, report, ...(opts.sleep !== undefined ? { sleep: opts.sleep } : {}) }).catch((error: unknown) => {
      log(`resume-rate-limited ci-watch: failed -> ${failureReason(error)}`);
      report.failed.push(`${opts.repoSlug} (ci-watch)`);
    });
  }
  return report;
}
