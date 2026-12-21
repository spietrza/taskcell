import { LARGE_DIFF_LINES, diffLineCount, extractReviewVerdict, outputTail, reviewOutcomeUsable } from './review-prompt.js';
import { findingsClassified, hasRegressionFlag } from '../structured/findings.js';

export interface ReviewOutcome {
  text: string;
  completed: boolean;
  /** Diagnostics for a pass that ended without a verdict; absent for the legacy string-returning reviewer shape. */
  turns?: number;
  outputTokens?: number;
  /** The CLI's own classification of why the turn ended (e.g. 'success', 'error_max_turns'). */
  stopReason?: string;
  /** Truncated summary of the last assistant message's content; set only when text ended up empty. */
  lastBlock?: string;
  /** Model the provider actually ran — never the requested/configured model, which can differ (gateway override, alias). */
  model?: string;
}

export type ReviewIncompleteReason = 'too-large' | 'no-output' | 'empty-result' | 'no-verdict';

export type ReviewPassResult =
  | { kind: 'usable'; outcome: ReviewOutcome }
  | { kind: 'incomplete'; reason: ReviewIncompleteReason; detail: string; outcome: ReviewOutcome };

/**
 * Why a review with no verdict is being discarded: blame the diff only when it is actually large, and
 * blame the provider only when nothing came back at all. A pass that spent tokens (or turns) but still
 * ended with empty text is a streaming/output bug, not a provider outage or rate limit — those read
 * very differently to whoever has to act on the notice, so they get distinct reasons.
 */
export function incompleteReviewReason(
  outcome: { text: string; outputTokens?: number; turns?: number },
  diff: string,
): ReviewIncompleteReason {
  if (outcome.text.trim() !== '') return diffLineCount(diff) > LARGE_DIFF_LINES ? 'too-large' : 'no-verdict';
  return (outcome.outputTokens ?? 0) > 0 || (outcome.turns ?? 0) > 0 ? 'empty-result' : 'no-output';
}

/**
 * Log line for a discarded pass (#405): the raw text tail when there is one, otherwise the diagnostics
 * that explain an EMPTY tail — turn count, output tokens, the CLI's own stop reason, and the last
 * assistant/tool block it produced. Without this an empty-result pass is undiagnosable: "(no output)"
 * alone does not say whether the provider was ever reached.
 */
function outcomeLogTail(outcome: ReviewOutcome): string {
  const tail = outputTail(outcome.text);
  if (tail !== '') return tail;
  return [
    `stopReason=${outcome.stopReason ?? 'unknown'}`,
    `turns=${outcome.turns ?? 'unknown'}`,
    `outputTokens=${outcome.outputTokens ?? 'unknown'}`,
    `lastBlock=${outcome.lastBlock !== undefined && outcome.lastBlock !== '' ? outputTail(outcome.lastBlock) : '(none)'}`,
  ].join(', ');
}

/** Pass 1, then one retry (verdict first, larger budget) when it ended without a verdict; `id` prefixes the log lines. */
export async function runReviewPasses(
  review: (o: { isRetry: boolean }) => Promise<ReviewOutcome>,
  diff: string,
  log: (line: string) => void,
  id: string,
): Promise<ReviewPassResult> {
  let outcome = await review({ isRetry: false });
  if (reviewOutcomeUsable(outcome)) {
    if (findingsClassified(outcome.text)) return { kind: 'usable', outcome };
    // Every finding must carry a boolean `regression`: retry once. The retry replaces pass 1 only when it is classified and
    // keeps pass 1's blockers (a BLOCKING verdict, a `"regression": true`). Otherwise pass 1 is published as an incomplete
    // review, and forceRegressionVerdict publishes its findings as a validated record and forces a clean verdict to BLOCKING.
    log(`${id}: pass 1 has a findings block that fails validation or leaves a finding without a boolean "regression" -> retry`);
    const retry = await review({ isRetry: true });
    const keepsBlockers =
      (extractReviewVerdict(outcome.text) !== 'blocking' || extractReviewVerdict(retry.text) === 'blocking') &&
      (!hasRegressionFlag(outcome.text) || hasRegressionFlag(retry.text));
    if (reviewOutcomeUsable(retry) && findingsClassified(retry.text) && keepsBlockers) return { kind: 'usable', outcome: retry };
    log(`${id}: retry left a finding unclassified or dropped pass 1's blockers -> publishing pass 1 as incomplete`);
    return { kind: 'usable', outcome: { ...outcome, completed: false } };
  }
  // The discarded reply goes to the log: without it an incomplete pass is undiagnosable (#405).
  log(`${id}: pass 1 ended without a verdict; output tail:\n${outcomeLogTail(outcome)}`);
  log(`${id}: incomplete -> retry (verdict first, larger budget)`);
  outcome = await review({ isRetry: true });
  if (reviewOutcomeUsable(outcome)) return { kind: 'usable', outcome };
  log(`${id}: pass 2 ended without a verdict; output tail:\n${outcomeLogTail(outcome)}`);
  const reason = incompleteReviewReason(outcome, diff);
  const modelLine = outcome.model !== undefined && outcome.model !== '' ? ` Model: ${outcome.model}.` : '';
  const detail = `Diff: ${diffLineCount(diff)} lines; last pass produced ${outcome.text.trim().length} characters of output.${modelLine}`;
  return { kind: 'incomplete', reason, detail, outcome };
}
