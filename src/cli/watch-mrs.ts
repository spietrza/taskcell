import { gitlabMergeRequestWatchPrimitives, watchMergeRequests } from '../runners/mr-watch.js';
import { reviewMrCommand } from './review-mr.js';
import { watchMrCiFailures } from '../runners/mr-ci-watch.js';
import { formatPreflightReport, preflightFailed, runPreflight } from './preflight.js';
import type { Command } from './args.js';
import type { MergeRequestWatchPrimitives, MergeRequestWatchTick, WatchMergeRequestsLoopOptions } from '../runners/mr-watch.js';

type WatchMrsCommand = Extract<Command, { kind: 'watch-mrs' }>;
type ReviewMrCommand = Extract<Command, { kind: 'review-mr' }>;

export type ReviewMrCommandRunner = (cmd: ReviewMrCommand) => Promise<void>;
export type WatchMergeRequestsRunner = (
  primitives: MergeRequestWatchPrimitives,
  opts: WatchMergeRequestsLoopOptions,
) => Promise<MergeRequestWatchTick | undefined>;

export interface WatchMrsCommandDeps {
  reviewMr?: ReviewMrCommandRunner;
  watchMergeRequests?: WatchMergeRequestsRunner;
  log?: (line: string) => void;
}

/** Poll GitLab MRs by label and run Taskcell's non-blocking review on each claimed MR. */
export async function watchMrsCommand(cmd: WatchMrsCommand, deps: WatchMrsCommandDeps = {}): Promise<void> {
  const report = await runPreflight(cmd);
  for (const line of formatPreflightReport(report)) console.log(line);
  if (!report.ok) throw preflightFailed();

  const log = deps.log ?? console.log;
  const runReviewMr = deps.reviewMr ?? ((reviewCmd: ReviewMrCommand) => reviewMrCommand(reviewCmd, { headDedupe: false, postIncompleteNote: false }));
  const runWatchMrs = deps.watchMergeRequests ?? watchMergeRequests;
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const primitives = gitlabMergeRequestWatchPrimitives({
    project: cmd.project,
    label: cmd.label,
    reviewingLabel: cmd.reviewingLabel,
    reviewedLabel: cmd.reviewedLabel,
    ...(cmd.author !== undefined ? { author: cmd.author } : {}),
    log,
    reviewOne: (item) =>
      runReviewMr({
        kind: 'review-mr',
        iid: item.iid,
        project: item.project,
        repoPath: cmd.repoPath,
        egress: cmd.egress,
        ...(cmd.llmProxy === true ? { llmProxy: true } : {}),
        ...(cmd.provider !== undefined ? { provider: cmd.provider } : {}),
        ...(cmd.reviewModel !== undefined ? { reviewModel: cmd.reviewModel } : {}),
        ...(cmd.maxTurns !== undefined ? { maxTurns: cmd.maxTurns } : {}),
        ...(cmd.skillsDir !== undefined ? { skillsDir: cmd.skillsDir } : {}),
      }),
  });

  log(`watch-mrs[gitlab]: polling every ${cmd.intervalMs / 1000}s for MRs labeled "${cmd.label}". Ctrl-C to stop.`);
  try {
    const tick = await runWatchMrs(primitives, {
      concurrency: cmd.concurrency,
      intervalMs: cmd.intervalMs,
      once: cmd.once,
      signal: controller.signal,
      log,
    });
    // --once is the CI mode: a failed listing or review must fail the step, as in watch-prs.
    if (cmd.once && tick !== undefined && tick.failed.length > 0) process.exitCode = 1;
    if (cmd.once && cmd.ciWatch !== false) {
      const report = { ciFailed: [], conflicted: [], escalated: [], failed: [] };
      await watchMrCiFailures({ project: cmd.project, dryRun: cmd.dryRun === true, log, report }).catch((error: unknown) => {
        log(`watch-mrs ci-watch: failed -> ${error instanceof Error ? error.message : String(error)}`);
        report.failed.push(cmd.project as never);
      });
      log(`watch-mrs ci-watch: ${report.ciFailed.length} ci-failed, ${report.conflicted.length} conflicted, ${report.escalated.length} escalated, ${report.failed.length} failed`);
      if (report.failed.length > 0) process.exitCode = 1;
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
