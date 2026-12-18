// A hub run that reviews or revises an open GitHub PR (the Local hub's PR loop, src/hub/pr-loop.ts): the same reviewer
// (`taskcell review-pr`) and reviser (`taskcell revise-pr`) code, run in the run's own sandbox with the run's credential.
import { failureReason } from '../core/errors.js';
import { openAgentSession, type CredentialDeps } from '../runners/agent-session.js';
import { readRoundCap } from '../runners/round-cap.js';
import { commentPullRequest, reviewPullRequest } from '../runners/pr-review.js';
import { handOffBlockingReview } from '../runners/review-handoff.js';
import { DEFAULT_MAX_ROUNDS } from '../runners/pr-feedback.js';
import { runRevisePullRequest } from '../runners/revise-pr.js';
import { runDefaultReviewer } from '../cli/review-pr.js';
import { editPullRequestLabels } from '../runners/pr-watch.js';
import { isRateLimitHold, rateLimitHold } from '../core/rate-limit-marker.js';
import { REVIEW_TRIGGER_LABEL } from '../core/labels.js';
import { GITHUB_RATE_LIMITED_LABEL } from '../github-labels.js';
import { DEFAULT_PR_REVIEWING_LABEL } from '../cli/flags.js';
import type { AgentAuth } from '../agents/auth.js';
import type { SandboxContext } from '../sandbox/sandbox-context.js';
import type { SummaryOutcome } from '../core/run-summary.js';
import type { GhRunner } from '../tasks/github.js';
import type { Command } from '../cli/args.js';
import type { CreateRunParams, CreateRunResult } from '../wire.js';

export interface PrJobDeps {
  choice: CredentialDeps;
  auth?: AgentAuth;
  sandboxContext: SandboxContext;
  repoPath: string;
  gh: GhRunner;
  signal?: AbortSignal;
  skillsDir?: string;
  maxTurns?: number;
  fallbackModel?: string;
  log?: (line: string) => void;
  /** Exact logins whose earlier verdicts count as factory reviews (the hub's own identity besides `github-actions`). */
  reviewAuthors?: readonly string[];
}

/** Run one PR job; resolves with the PR's URL (a revision that was pushed or a review that was posted both name the PR). */
export async function runPrJob(job: NonNullable<CreateRunParams['prJob']>, deps: PrJobDeps): Promise<CreateRunResult> {
  const { repoSlug } = job;
  const prRef = String(job.pr);
  const log = deps.log ?? ((): void => undefined);
  if (job.kind === 'revise') {
    const result = await runRevisePullRequest(prRef, {
      ...deps.choice,
      repoPath: deps.repoPath,
      repoSlug,
      gh: deps.gh,
      log,
      sandboxContext: deps.sandboxContext,
      ...(deps.auth !== undefined ? { auth: deps.auth } : {}),
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      ...(deps.skillsDir !== undefined ? { skillsDir: deps.skillsDir } : {}),
      ...(deps.fallbackModel !== undefined ? { fallbackModel: deps.fallbackModel } : {}),
    });
    return { prUrl: result.pr.url, ...(result.secretBlocked === true ? { secretBlocked: true } : {}) };
  }
  // The reviewer is the project's review provider when it has one, else its provider (as the pr-review workflow's `provider`).
  const provider = deps.choice.reviewProvider ?? deps.choice.provider;
  const cmd = {
    ...deps.choice,
    kind: 'review-pr',
    prRef,
    repoSlug,
    repoPath: deps.repoPath,
    egress: true,
    ...(provider !== undefined ? { provider } : {}),
    ...(deps.skillsDir !== undefined ? { skillsDir: deps.skillsDir } : {}),
    ...(deps.maxTurns !== undefined ? { maxTurns: deps.maxTurns } : {}),
  } as unknown as Extract<Command, { kind: 'review-pr' }>;
  const outcomes: SummaryOutcome[] = [];
  try {
    const roundCap = await readRoundCap(deps.repoPath);
    const result = await reviewPullRequest(prRef, {
      repoSlug,
      gh: deps.gh,
      log,
      ...(deps.reviewAuthors !== undefined ? { reviewAuthors: deps.reviewAuthors } : {}),
      ...(roundCap !== undefined ? { roundCap } : {}),
      reviewer: (pr, opts) => runDefaultReviewer(pr, cmd, deps.auth, deps.sandboxContext, opts, outcomes, deps.gh, openAgentSession),
    });
    // The hub's revise (below, no maxRounds) runs at the default cap, not the Actions caller's.
    await handOffBlockingReview(result, deps.gh, log, DEFAULT_MAX_ROUNDS);
    return { prUrl: result.pr.url, prJobOutcome: 'reviewed', ...(result.pr.headRefOid !== '' ? { prJobHeadSha: result.pr.headRefOid } : {}) };
  } catch (error) {
    // A provider limit parks the PR for the scheduled resume, as the watch loop does; any other failure is the caller's.
    if (!isRateLimitHold(error)) throw error;
    // Marker first, hold second: a hold without its marker would never be resumed, while a marker without a hold is inert.
    // Either write failing hands the trigger back, so the PR is retried as usual.
    const fail = async (what: string, cause: unknown): Promise<never> => {
      // Trigger first, then drop the in-flight label: if the trigger write fails the PR keeps `reviewing`, not nothing.
      const back = await editPullRequestLabels(deps.gh, repoSlug, job.pr, { add: [REVIEW_TRIGGER_LABEL] }, log)
        .then(() => editPullRequestLabels(deps.gh, repoSlug, job.pr, { remove: [DEFAULT_PR_REVIEWING_LABEL] }, log))
        .then(() => 'the review trigger is back', (e: unknown) => `restoring the review trigger failed too: ${failureReason(e)}`);
      throw new Error(`parking PR #${job.pr} on the provider limit failed (${what}: ${failureReason(cause)}); ${back}`);
    };
    await commentPullRequest({ repoSlug, number: job.pr }, rateLimitHold(error, REVIEW_TRIGGER_LABEL).comment, deps.gh).catch((e: unknown) => fail('the marker comment, nothing was held', e));
    await editPullRequestLabels(deps.gh, repoSlug, job.pr, { add: [GITHUB_RATE_LIMITED_LABEL], ensure: [GITHUB_RATE_LIMITED_LABEL] }, log)
      .then(() => editPullRequestLabels(deps.gh, repoSlug, job.pr, { remove: [DEFAULT_PR_REVIEWING_LABEL] }, log))
      .catch((e: unknown) => fail('the hold label', e));
    return { prJobOutcome: 'parked' };
  }
}
