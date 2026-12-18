// Why a waiting item stopped: a pure classifier over labels, the factory's own comments and a staleness verdict
// (no model call, no I/O). See docs/hub.md § Waiting for you.
import { hasLabel } from '../core/labels.js';
import { GITHUB_CLAIMED_LABEL, GITHUB_REVIEW_LABEL, GITHUB_SECRET_BLOCKED_LABEL, GITHUB_SPEC_CLAIMED_LABEL, GITHUB_VERIFY_FAILED_LABEL } from '../github-labels.js';
import type { NeedsYouStop, NeedsYouStopAction } from '../wire.js';

/** The labels a run holds while it works; one still on after the run stopped means it died. */
export const IN_FLIGHT_LABELS: readonly string[] = [GITHUB_CLAIMED_LABEL, GITHUB_SPEC_CLAIMED_LABEL, 'taskcell:revising', 'taskcell:reviewing'];

/** An in-flight item unchanged this long is stale whatever runs. */
export const STALE_MS = 4 * 3_600_000;
/** In CI: unchanged this long with no Actions run in progress or queued is stale. */
export const STALE_IDLE_CI_MS = 15 * 60_000;

/** What the classifier reads. `stale` and `age` come from the caller's clock; the comment facts are the factory's own only. */
export interface StopFacts {
  kind: 'issue' | 'pr';
  labels: readonly string[];
  stale?: boolean;
  /** How long the item has been unchanged, in words ("5h"); used by `stale-run`. */
  age?: string;
  /** The factory's last comment body. */
  lastComment?: string;
  /** The factory's newest review or comment carries the revision-cap marker. */
  capNotice?: boolean;
  /** How many factory comments or reviews carry the review heading. */
  reviewCount?: number;
}

export const FAILED_RUN_PREFIX = 'Taskcell run failed';
/** Factory reviews that, without an approval, make a loop. */
export const REVIEW_LOOP_MIN = 3;

/** Elapsed milliseconds in words: "20m", "5h", "2d". */
export function ageWords(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  return m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

export const isInFlight = (labels: readonly string[]): boolean => IN_FLIGHT_LABELS.some((l) => hasLabel(labels, l));

function stop(code: NeedsYouStop['code'], caption: string, sentence: string, actions: NeedsYouStopAction[], noteRequired?: true): NeedsYouStop {
  return { code, caption, sentence, actions, ...(noteRequired ? { noteRequired } : {}) };
}

/** The failed-run sentence: a fixed phrase per known cause, else only an error class name; no other comment text. */
function failedSentence(comment: string): string {
  const head = comment.split('\n')[0] ?? '';
  const at = head.indexOf(': ');
  // Qualifiers are read only from the factory's own prefix, before the error text it quotes.
  const prefix = at < 0 ? head : head.slice(0, at);
  const detail = at < 0 ? '' : head.slice(at + 2);
  const tail = 'and left the item marked as running.';
  if (prefix.includes('hit a usage/rate limit')) return `The run failed: the AI provider hit a usage or rate limit ${tail}`;
  if (prefix.includes('fallback provider')) return `The run failed: the fallback provider failed ${tail}`;
  if (prefix.includes('was refused — expired or revoked')) return `The run failed: the AI provider refused its credential ${tail}`;
  const cls = /^([A-Za-z]+Error)(?::|$)/.exec(detail)?.[1];
  return cls !== undefined ? `The run failed (${cls}) ${tail}` : `The run failed ${tail}`;
}

/** The cause of a stop, or undefined when none of the known ones applies. First match wins, in the order of docs/hub.md. */
export function classifyStop(f: StopFacts): NeedsYouStop | undefined {
  const pr = f.kind === 'pr';
  const close: NeedsYouStopAction[] = ['close'];
  if (hasLabel(f.labels, GITHUB_SECRET_BLOCKED_LABEL)) {
    return stop('secret-blocked', 'Secret scan', 'The secret scan withheld this change; nothing was pushed.', pr ? ['revise', ...close] : ['requeue', ...close]);
  }
  if (isInFlight(f.labels) && f.stale === true) {
    const actions: NeedsYouStopAction[] = pr ? ['revise', 'rereview', ...close] : ['requeue', ...close];
    if (f.lastComment?.startsWith(FAILED_RUN_PREFIX)) return stop('run-failed', 'Run failed', failedSentence(f.lastComment), actions);
    return stop('stale-run', 'Stalled', `Marked as running, but no run has been active for ${f.age ?? 'a while'}.`, actions);
  }
  if (!pr) return undefined;
  if (hasLabel(f.labels, GITHUB_VERIFY_FAILED_LABEL)) return stop('verify-failed', 'Verify failed', 'Verify failed on this pull request.', ['revise', ...close]);
  if (!hasLabel(f.labels, GITHUB_REVIEW_LABEL)) return undefined;
  if (f.capNotice === true) return stop('revise-cap', 'Revise capped', 'Revise stopped at its round cap.', ['revise', 'rereview', ...close], true);
  const n = f.reviewCount ?? 0;
  if (n >= REVIEW_LOOP_MIN) return stop('review-loop', 'Review loop', `Reviewed ${n} times without approval.`, ['revise', 'rereview', ...close]);
  // Caption stays "PR ready": a PR at human review is the case the row always showed.
  return stop('human-review', 'PR ready', 'Review finished; it waits for your decision.', ['revise', 'rereview', ...close]);
}
