import { githubDefaultBranch, defaultGhRunner } from '../tasks/github.js';
import type { GhRunner } from '../tasks/github.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { openRunEnvironment, readOnlyRunEnvRequest } from '../runners/run-environment.js';
import { openAgentSession } from '../runners/agent-session.js';
import { baseBranchOrDefault } from '../core/base-branch.js';
import { buildPullRequestReviewPrompt, parsePullRequestRef, PullRequestReviewIncompleteError, reviewPullRequest } from '../runners/pr-review.js';
import { appendStepSummary } from '../core/step-summary.js';
import { beginRun } from '../core/run-store.js';
import { emitFallbackWarning, fallbackReviewNote } from '../core/primary-failure.js';
import { recordPrimaryFailure, takePrimaryFailure } from './review-fallback.js';
import type { StepSummary, StepSummaryExit } from '../core/step-summary.js';
import type { SummaryOutcome } from '../core/run-summary.js';
import type { SandboxContext } from '../sandbox/sandbox-context.js';
import type { AgentAuth } from '../agents/auth.js';
import type { PullRequestForReview, PullRequestReviewAttempt, PullRequestReviewOutcome, PullRequestReviewer, ReviewPullRequestDeps, ReviewPullRequestResult } from '../runners/pr-review.js';
import { runReviewAgent } from './review-agent.js';
import { tokenProviderFor } from '../core/push-token.js';
import { reviseAfterBlockingReview, reviseMaxRounds } from '../runners/auto-revise.js';
import { OMITTED_DIFF_PATH, omittedDiff } from '../context/diff-summary.js';
import type { OpenAgentSession } from './review-agent.js';
import type { Command } from './args.js';

type ReviewPrCommand = Extract<Command, { kind: 'review-pr' }>;

type ReviewPullRequestRunner = (ref: string, deps: ReviewPullRequestDeps) => Promise<ReviewPullRequestResult>;

export interface ReviewPrCommandDeps {
  gh?: GhRunner;
  reviewer?: PullRequestReviewer;
  reviewPullRequest?: ReviewPullRequestRunner;
  log?: (line: string) => void;
  /** Opens the agent session (default: a real sandboxed one). */
  openSession?: OpenAgentSession;
}

/** Review an existing GitHub PR and post a non-blocking GitHub review comment. */
export async function reviewPrCommand(cmd: ReviewPrCommand, deps: ReviewPrCommandDeps = {}): Promise<void> {
  const log = deps.log ?? console.log;
  const runReview = deps.reviewPullRequest ?? reviewPullRequest;
  const toFile = cmd.out !== undefined;

  // On Actions each review leaves one block in the job's Summary tab (no GITHUB_STEP_SUMMARY ⇒ no-op).
  // The default reviewer records its agent calls here; an injected one records nothing.
  const outcomes: SummaryOutcome[] = [];
  const provider = cmd.provider ?? 'claude';
  // A second call in the same job, after another provider failed this PR: its review says so.
  const failedPrimary = (() => {
    try {
      const ref = parsePullRequestRef(cmd.prRef, cmd.repoSlug);
      return takePrimaryFailure(ref.repoSlug, String(ref.number), provider);
    } catch {
      return undefined; // a bad ref is reported by the review itself
    }
  })();
  const fallbackNote = failedPrimary !== undefined ? fallbackReviewNote(failedPrimary, provider) : undefined;
  const stepSummary = (taskId: string, exit: StepSummaryExit, extra: Pick<StepSummary, 'prUrl' | 'verdict' | 'risk' | 'error'> = {}): Promise<void> => {
    if (fallbackNote !== undefined && exit === 'completed') emitFallbackWarning(fallbackNote, log);
    const model = outcomes.at(-1)?.result.model ?? cmd.reviewModel;
    return appendStepSummary(process.env.GITHUB_STEP_SUMMARY, {
      taskId,
      flow: 'pr-review',
      provider,
      ...(model !== undefined ? { model } : {}),
      outcomes,
      exit,
      ...(fallbackNote !== undefined && exit === 'completed' ? { notes: [fallbackNote] } : {}),
      ...extra,
    });
  };

  // One run record per review the default reviewer ran (an injected one records no outcomes), so the hub sees which
  // reviews the fallback posted: locally, and from CI through `taskcell metrics push`. Best-effort.
  const recordReview = async (result: ReviewPullRequestResult): Promise<void> => {
    if (outcomes.length === 0) return;
    const taskId = `pr-review-${result.pr.repoSlug.replace(/[^a-zA-Z0-9]/g, '-')}-${result.pr.number}`;
    const failed = failedPrimary !== undefined
      ? { primaryFailed: failedPrimary.provider, ...(failedPrimary.kind === 'auth' ? { primaryAuthRefused: failedPrimary.provider } : {}) }
      : {};
    try {
      await beginRun(cmd.repoPath, taskId).writeStages(outcomes.map((o) => ({ ...o, providerName: provider, ...failed })), { prUrl: result.pr.url });
    } catch (error) {
      log(`review-pr ${result.pr.repoSlug}#${result.pr.number}: run record not written: ${String(error)}`);
    }
  };

  // --out routes the review to a local file and suppresses the PR comment — a no-trace review for
  // client repos (nothing is posted to the tracker). Default posts the comment, as before.
  const deliver = async (result: ReviewPullRequestResult): Promise<void> => {
    if (result.skipped === true) {
      return; // reviewPullRequest already logged "already reviewed at <sha>"
    }
    await stepSummary(`${result.pr.repoSlug}#${result.pr.number}`, 'completed', {
      prUrl: result.pr.url,
      ...(result.verdict !== undefined ? { verdict: result.verdict } : {}),
      ...(result.risk !== undefined ? { risk: result.risk } : {}),
    });
    if (cmd.out !== undefined) {
      await mkdir(dirname(cmd.out), { recursive: true });
      await writeFile(cmd.out, result.commentBody, 'utf8');
      log(`review-pr ${result.pr.repoSlug}#${result.pr.number}: written to ${resolve(cmd.out)} (no PR comment)`);
      return; // --out leaves no trace, a run record included
    }
    await recordReview(result);
    // A factory PR the review blocks goes on to revise by itself (within the round cap); never fails the review.
    if (result.verdict === 'blocking') {
      const base = deps.gh ?? defaultGhRunner;
      // The default `github.token` starts no workflow from a label; the push credential (App or PAT) does, so the revise caller runs.
      const token = await tokenProviderFor(cmd.repoPath, result.pr.repoSlug)().catch(() => undefined);
      const gh: GhRunner = token === undefined ? base : (args, env, opts) => base(args, { ...env, GH_TOKEN: token }, opts);
      await reviseAfterBlockingReview(result.pr, result.commentBody, { gh, log, maxRounds: await reviseMaxRounds(cmd.repoPath), feedbackAuthors: cmd.feedbackAuthors })
        .catch((error: unknown) => log(`review-pr ${result.pr.repoSlug}#${result.pr.number}: hand-off to revise failed: ${String(error)}`));
    }
    log(`review-pr ${result.pr.repoSlug}#${result.pr.number}: done`);
  };

  const runAndDeliver = async (inner: PullRequestReviewer): Promise<void> => {
    const reviewer: PullRequestReviewer = async (pr, opts) => {
      try {
        return await inner(pr, opts);
      } catch (error) {
        // A workflow that retries on a fallback provider reads this to tell the reader why.
        recordPrimaryFailure(pr.repoSlug, String(pr.number), provider, error);
        throw error;
      }
    };
    try {
      await deliver(
        await runReview(cmd.prRef, {
          reviewer,
          ...(deps.gh !== undefined ? { gh: deps.gh } : {}),
          log,
          publish: !toFile,
          ...(fallbackNote !== undefined ? { fallbackNote } : {}),
          ...(cmd.force === true ? { force: true } : {}),
          ...(cmd.feedbackAuthors !== undefined ? { allowedAuthors: cmd.feedbackAuthors } : {}),
          ...(cmd.repoSlug !== undefined ? { repoSlug: cmd.repoSlug } : {}),
          ...(/^\d+$/.test(process.env.GITHUB_RUN_ID ?? '') ? { runId: process.env.GITHUB_RUN_ID! } : {}),
        }),
      );
    } catch (error) {
      const pr = error instanceof PullRequestReviewIncompleteError ? error.pr : undefined;
      // Two unusable answers end the review without a reviewer exception: the fallback still needs to know.
      if (pr !== undefined) recordPrimaryFailure(pr.repoSlug, String(pr.number), provider, error);
      await stepSummary(pr !== undefined ? `${pr.repoSlug}#${pr.number}` : cmd.prRef, 'error', { error: String(error) });
      // --out callers still get the incomplete notice on disk; the rethrow keeps the exit code truthful.
      if (cmd.out !== undefined && error instanceof PullRequestReviewIncompleteError) {
        await mkdir(dirname(cmd.out), { recursive: true });
        await writeFile(cmd.out, error.commentBody, 'utf8');
        log(`review-pr ${error.pr.repoSlug}#${error.pr.number}: incomplete notice written to ${resolve(cmd.out)} (no PR comment)`);
      }
      throw error;
    }
  };

  if (deps.reviewer !== undefined) {
    await runAndDeliver(deps.reviewer);
    return;
  }

  const { auth, sandbox: sandboxContext, close } = await openRunEnvironment(readOnlyRunEnvRequest({ choice: cmd.provider !== undefined ? { provider: cmd.provider } : {}, egress: cmd.egress, llmProxy: cmd.llmProxy === true, reviewOnly: true }));
  try {
    await runAndDeliver((pr, opts) => runDefaultReviewer(pr, cmd, auth, sandboxContext, opts, outcomes, deps.gh ?? defaultGhRunner, deps.openSession ?? openAgentSession));
  } finally {
    await close();
  }
}

export async function runDefaultReviewer(
  pr: PullRequestForReview,
  cmd: ReviewPrCommand,
  auth: AgentAuth | undefined,
  sandboxContext: SandboxContext,
  opts: PullRequestReviewAttempt,
  outcomes: SummaryOutcome[],
  gh: GhRunner,
  openSession: OpenAgentSession,
  /** Extra trusted lines for the prompt's task instructions (the reviewer benchmark asks for a findings block). */
  extraInstructions?: readonly string[],
): Promise<PullRequestReviewOutcome> {
  const session = await openSession({
    choice: cmd,
    repoPath: cmd.repoPath,
    ...(auth !== undefined ? { auth } : {}),
    sandboxContext,
  });
  // The prompt caps the diff; the files it omits are seeded where the read-only reviewer can Read them.
  const omitted = omittedDiff(pr.diff);
  const result = await runReviewAgent(session, {
    stageName: 'pr-review',
    taskId: `pr-review-${pr.repoSlug.replace(/[^a-zA-Z0-9]/g, '-')}-${pr.number}`,
    repoPath: cmd.repoPath,
    // The reviewer reads the tree the change lands on: the PR's base as origin has it.
    target: async () => ({
      baseBranch: baseBranchOrDefault(pr.baseRefName, `PR ${pr.repoSlug}#${pr.number}`),
      instructionRef: await githubDefaultBranch(pr.repoSlug, gh),
    }),
    ...(cmd.skillsDir !== undefined ? { skillsDir: cmd.skillsDir } : {}),
    ...(cmd.maxTurns !== undefined ? { maxTurns: cmd.maxTurns } : {}),
    ...(cmd.reviewModel !== undefined ? { reviewModel: cmd.reviewModel } : {}),
    ...(omitted !== '' ? { seedFiles: { [OMITTED_DIFF_PATH]: omitted } } : {}),
    isRetry: opts.isRetry,
    prompt: (overlay) => buildPullRequestReviewPrompt(pr, { retryTriage: opts.isRetry, ...(overlay !== undefined ? { instructions: overlay } : {}), ...(extraInstructions !== undefined ? { extraInstructions } : {}) }),
  });
  outcomes.push({ name: opts.isRetry ? 'pr-review-retry' : 'pr-review', result, ...(cmd.reviewModel !== undefined ? { model: cmd.reviewModel } : {}) });
  return {
    text: result.finalText,
    completed: result.completed,
    turns: result.turns,
    ...(result.usage !== undefined ? { outputTokens: result.usage.outputTokens } : {}),
    ...(result.stopReason !== undefined ? { stopReason: result.stopReason } : {}),
    ...(result.lastBlock !== undefined ? { lastBlock: result.lastBlock } : {}),
    // The model the provider reported, not the requested one: a gateway or alias can serve another.
    ...(result.model !== undefined ? { model: result.model } : {}),
  };
}
