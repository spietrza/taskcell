import { readFileSync } from 'node:fs';
import { failureReason } from '../core/errors.js';
import { sameLabel } from '../core/labels.js';
import { classifyPrimaryFailure } from '../core/primary-failure.js';
import { isRateLimitHold } from '../core/rate-limit-marker.js';
import { githubPullRequestWatchPrimitives, parkAfterPrimaryLimit, passWithPinnedRetry, watchPullRequests } from '../runners/pr-watch.js';
import { primaryLimitReset } from './review-fallback.js';
import { reviewPrCommand } from './review-pr.js';
import type { Command } from './args.js';
import type { GhRunner } from '../tasks/github.js';
import type { PullRequestWatchPrimitives, PullRequestWatchTick, WatchPullRequestsLoopOptions } from '../runners/pr-watch.js';

type WatchPrsCommand = Extract<Command, { kind: 'watch-prs' }>;
type ReviewPrCommand = Extract<Command, { kind: 'review-pr' }>;

export type ReviewPrCommandRunner = (cmd: ReviewPrCommand) => Promise<void>;
export type WatchPullRequestsRunner = (
  primitives: PullRequestWatchPrimitives,
  opts: WatchPullRequestsLoopOptions,
) => Promise<PullRequestWatchTick | undefined>;

interface PullRequestEventPayload {
  action?: string;
  label?: { name?: string };
  pull_request?: { number?: number };
}

/** A caller labels a just-opened or just-readied factory PR in an earlier job, then reviews it here. */
const READY_ACTIONS = new Set(['opened', 'ready_for_review']);

/**
 * PR number from the Actions event that triggered this run. The label-filtered scan is search-backed
 * and eventually consistent — a PR labeled seconds before the run can be invisible to it, turning the
 * run into a silent no-op. Only trusts the payload when its label matches the trigger label, or when the
 * PR was just opened or marked ready; either way the hinted PR is fetched live and must carry the label.
 */
export function eventPullRequestHint(
  label: string,
  eventPath: string | undefined,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): number | undefined {
  if (eventPath === undefined || eventPath === '') return undefined;
  try {
    const payload = JSON.parse(readFile(eventPath)) as PullRequestEventPayload;
    if (!sameLabel(payload.label?.name ?? '', label) && !READY_ACTIONS.has(payload.action ?? '')) return undefined;
    const number = payload.pull_request?.number;
    return typeof number === 'number' && Number.isInteger(number) && number >= 1 ? number : undefined;
  } catch {
    return undefined;
  }
}

export interface WatchPrsCommandDeps {
  gh?: GhRunner;
  reviewPr?: ReviewPrCommandRunner;
  watchPullRequests?: WatchPullRequestsRunner;
  log?: (line: string) => void;
}

/**
 * True when the reusable workflow (pr-review.yml) re-runs this command on a fallback provider after a non-zero
 * exit. Read from the review step's env; false on the fallback attempt itself, which holds on a limit.
 */
function fallbackFollows(cmd: WatchPrsCommand, env: NodeJS.ProcessEnv): boolean {
  const provider = env.IN_FALLBACK_PROVIDER;
  if (env.IN_FALLBACK_OK !== 'true' || !provider) return false;
  return cmd.provider !== provider || (cmd.reviewModel ?? '') !== (env.IN_FALLBACK_MODEL ?? '');
}

/** Poll GitHub pull requests by label and run Taskcell's non-blocking review on each claimed PR. */
export async function watchPrsCommand(cmd: WatchPrsCommand, deps: WatchPrsCommandDeps = {}): Promise<void> {
  const log = deps.log ?? console.log;
  const reviewPr = deps.reviewPr ?? ((reviewCmd: ReviewPrCommand) => reviewPrCommand(reviewCmd));
  const runWatchPullRequests = deps.watchPullRequests ?? watchPullRequests;
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const hintPr = cmd.pr ?? eventPullRequestHint(cmd.label, process.env.GITHUB_EVENT_PATH);
  const failOnLimit = fallbackFollows(cmd, process.env);
  let limitHeld = false;
  // The primary's limit reset per PR as this process found it; undefined when an earlier call left no limit record.
  const primaryLimits = new Map<number, Date | undefined>();
  // PRs where the primary hit a limit and this fallback attempt then failed without holding, with the primary's reset.
  const toPark = new Map<number, { until: Date; fallbackLimited: boolean }>();
  const primitives = githubPullRequestWatchPrimitives({
    repoSlug: cmd.repoSlug,
    label: cmd.label,
    reviewingLabel: cmd.reviewingLabel,
    reviewedLabel: cmd.reviewedLabel,
    log,
    failOnLimit,
    ...(hintPr !== undefined ? { hintPr } : {}),
    ...(cmd.pinnedOnly === true ? { pinnedOnly: true } : {}),
    ...(cmd.author !== undefined ? { author: cmd.author } : {}),
    ...(cmd.feedbackAuthors !== undefined ? { allowedAuthors: cmd.feedbackAuthors } : {}),
    ...(deps.gh !== undefined ? { gh: deps.gh } : {}),
    reviewOne: async (item) => {
      // Read once, before this PR's first review: a failed review overwrites the record, so a later pass would
      // take this process's own failure for the primary's.
      if (!primaryLimits.has(item.number)) primaryLimits.set(item.number, primaryLimitReset(item.repoSlug, String(item.number)));
      const until = primaryLimits.get(item.number);
      const review: ReviewPrCommand = {
        kind: 'review-pr',
        // The sweep already skips reviewed heads and a pinned PR was deliberately (re-)labeled: always review.
        force: true,
        ...(cmd.feedbackAuthors !== undefined ? { feedbackAuthors: cmd.feedbackAuthors } : {}),
        prRef: String(item.number),
        repoSlug: item.repoSlug,
        repoPath: cmd.repoPath,
        egress: cmd.egress,
        ...(cmd.llmProxy === true ? { llmProxy: true } : {}),
        ...(cmd.provider !== undefined ? { provider: cmd.provider } : {}),
        ...(cmd.reviewModel !== undefined ? { reviewModel: cmd.reviewModel } : {}),
        ...(cmd.maxTurns !== undefined ? { maxTurns: cmd.maxTurns } : {}),
        ...(cmd.skillsDir !== undefined ? { skillsDir: cmd.skillsDir } : {}),
      };
      try {
        await reviewPr(review);
        toPark.delete(item.number);
      } catch (error) {
        const limited = classifyPrimaryFailure(error) === 'limit';
        // Retrying cannot clear a limit, whichever wording reported it.
        limitHeld ||= limited;
        // A rate-limit hold either hands over to the fallback or is parked by the watch itself.
        if (isRateLimitHold(error)) {
          toPark.delete(item.number);
        } else if (until !== undefined) {
          toPark.set(item.number, { until, fallbackLimited: limited });
        }
        throw error;
      }
    },
  });

  log(`watch-prs[github]: polling every ${cmd.intervalMs / 1000}s for PRs labeled "${cmd.label}". Ctrl-C to stop.`);
  if (hintPr !== undefined) {
    log(`watch-prs[github]: ${cmd.repoSlug}#${hintPr} pinned from ${cmd.pr !== undefined ? '--pr' : 'the label event'} — reviewed even if the label scan misses it.`);
  }
  try {
    const pass = (): ReturnType<typeof runWatchPullRequests> =>
      runWatchPullRequests(primitives, {
        concurrency: cmd.concurrency,
        intervalMs: cmd.intervalMs,
        once: cmd.once,
        signal: controller.signal,
        log,
      });
    // A pinned-only run has no later sweep to retry its failed review, so the pin is retried in-run.
    const pinId = `${cmd.repoSlug}#${hintPr}`;
    const { tick, pinUnreviewed } = await passWithPinnedRetry(pass, { id: pinId, retry: cmd.pinnedOnly === true && cmd.once && hintPr !== undefined, stop: () => limitHeld }, log);
    // A pin that failed before its review started (hint fetch, author lookup) never reached reviewOne.
    if (hintPr !== undefined && !primaryLimits.has(hintPr) && tick?.failed.includes(pinId) === true) {
      const until = primaryLimitReset(cmd.repoSlug, String(hintPr));
      if (until !== undefined) toPark.set(hintPr, { until, fallbackLimited: false });
    }
    // --once is the CI mode: a failed review must fail the step (the trigger label was restored; without
    // --pinned-only the next sweep retries) instead of reporting green with nothing posted.
    if (cmd.once && tick !== undefined && (tick.failed.length > 0 || pinUnreviewed)) process.exitCode = 1;
  } finally {
    // Parked only now, so the pinned retries above still find the trigger label.
    for (const [number, { until, fallbackLimited }] of toPark) {
      try {
        await parkAfterPrimaryLimit(cmd.repoSlug, number, cmd.label, until, fallbackLimited, deps.gh, log);
      } catch (error) {
        log(`watch-prs[github]: ${cmd.repoSlug}#${number} not parked -> manual label check (${failureReason(error)})`);
      }
    }
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
