import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseMetrics, parseProbes, aggregateMetrics, formatStats, modelPickReport, formatModelPicks, credentialReport, formatCredentials, verifyStepReport, formatVerifyStepStats } from '../core/stats.js';
import { assignmentReport } from '../core/assignment-stats.js';
import { parseBaseMerges, aggregateConflicts, formatConflictStats } from '../core/conflict-stats.js';
import { readBranchFile, readBranchMetrics, METRICS_BRANCH_DEFAULT } from '../core/metrics-branch.js';
import { DECISIONS_FILE } from '../approver/ledger.js';
import { parseDecisions, formatApproverScorecard } from '../approver/scorecard.js';
import { collectApproverScorecard } from '../approver/outcome.js';
import { defaultGhRunner } from '../tasks/github.js';
import { hubIdentity } from '../hub/hub-gh.js';
import { FACTORY_REVIEW_AUTHOR } from '../runners/pr-review.js';
import { leadTimeRollupForPrUrls, memoizePrView, prNumbersForRepo } from '../core/lead-time-github.js';
import { aggregateLessons, fetchFirstPass, formatLessonsStats } from '../core/lessons-stats.js';
import { verifiedMergeReport, formatVerifiedMerges } from '../core/verified-merges.js';
import { formatLeadTime } from '../core/lead-time.js';
import { outcomeReport, formatOutcomes } from '../core/outcomes.js';
import { outcomeSummary, formatOutcomeSummary } from '../core/outcome-summary.js';
import { aggregateSkills, formatSkillStats, parseSince, withinWindow } from '../core/skill-stats.js';
import { interventionReportForPrUrls, formatInterventions } from '../core/intervention-stats.js';
import type { Command } from './args.js';
import { stateDir } from '../core/state-path.js';
import { configuredLabel, readAppConfig } from '../hub/app-config.js';

type StatsCommand = Extract<Command, { kind: 'stats' }>;

/**
 * `--approver`: read decisions.jsonl from the metrics branch, fetch each factory PR's outcome and the
 * repo's revert history from GitHub, and print the shadow-verdict-vs-human scorecard per risk class.
 */
async function approverScorecardCommand(cmd: StatsCommand): Promise<void> {
  const text = await readBranchFile(cmd.repoPath, { file: DECISIONS_FILE, ...(cmd.branch !== undefined ? { branch: cmd.branch } : {}) });
  const decisions = parseDecisions(text);
  if (decisions.length === 0) {
    console.log(`No approver decisions on branch ${cmd.branch ?? METRICS_BRANCH_DEFAULT} — has \`taskcell approve\` run yet?`);
    return;
  }
  const report = await collectApproverScorecard(decisions);
  if (cmd.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(formatApproverScorecard(report));
}

/**
 * Read metrics.jsonl — the local .taskcell/runs copy, or with --branch the durable copy `metrics push`
 * keeps on the metrics branch — and print an aggregated cost/token/time rollup. `--approver` prints the
 * shadow approver scorecard instead.
 */
export async function statsCommand(cmd: StatsCommand): Promise<void> {
  if (cmd.approver) {
    await approverScorecardCommand(cmd);
    return;
  }
  let text: string;
  if (cmd.branch !== undefined) {
    text = await readBranchMetrics(cmd.repoPath, { branch: cmd.branch });
    // `--outcomes` on an empty source still prints its zero-task report (window, denominator, definitions).
    if (text === '' && !cmd.outcomes) {
      console.log(`No metrics on branch ${cmd.branch} — has \`taskcell metrics push\` run yet?`);
      return;
    }
  } else {
    const file = join(stateDir(cmd.repoPath), 'runs', 'metrics.jsonl');
    try {
      text = await readFile(file, 'utf8');
    } catch {
      if (!cmd.outcomes) {
        console.log(`No metrics found at ${file} — run a task first.`);
        return;
      }
      text = '';
    }
  }
  const records = parseMetrics(text);
  if (cmd.skills) {
    const windowMs = cmd.since !== undefined ? parseSince(cmd.since) : undefined;
    const rows = aggregateSkills(withinWindow(records, windowMs));
    console.log(cmd.json ? JSON.stringify(rows, null, 2) : formatSkillStats(rows));
    return;
  }
  // The trigger labels: the flags, else the factory's configured triggers (app.json `label` / `specLabel`, shared with watch); the defaults are always counted too.
  // readAppConfig returns raw JSON (possibly null): anything but a nonblank string falls back to the default.
  const cfg = cmd.githubRepo !== undefined && (cmd.agentLabel === undefined || cmd.specLabel === undefined) ? ((await readAppConfig(cmd.repoPath)) as { label?: unknown; specLabel?: unknown } | null) : null;
  const agentLabel = cmd.agentLabel ?? configuredLabel(cfg?.label);
  const specLabel = cmd.specLabel ?? configuredLabel(cfg?.specLabel);
  const triggerLabels = { ...(agentLabel !== undefined ? { agentLabel } : {}), ...(specLabel !== undefined ? { specLabel } : {}) };
  // Anchor both outcomes windows before the hub lookup can shift the cutoff.
  const now = Date.now();
  // The hub reviewer's login (as in the sidecar) also publishes independent reviews.
  const identity = cmd.githubRepo !== undefined ? await hubIdentity(defaultGhRunner).catch(() => undefined) : undefined;
  const reviewAuthors = identity !== undefined ? [FACTORY_REVIEW_AUTHOR, identity] : undefined;
  if (cmd.outcomes) {
    const windowMs = cmd.since !== undefined ? parseSince(cmd.since) : undefined;
    const report = await outcomeReport(records, windowMs !== undefined ? `last ${cmd.since}` : 'all recorded runs', defaultGhRunner, windowMs, now, cmd.revertWindow);
    const mergedUrls = report.rows.flatMap((r) => (r.outcome === 'merged' && r.prUrl !== undefined ? [r.prUrl] : []));
    const gh = memoizePrView(defaultGhRunner);
    const verified = cmd.githubRepo !== undefined ? await verifiedMergeReport(cmd.githubRepo, mergedUrls, gh, reviewAuthors) : undefined;
    const interventions = cmd.githubRepo !== undefined ? await interventionReportForPrUrls(cmd.githubRepo, mergedUrls, new Set(), gh, triggerLabels) : undefined;
    const repoMerged = cmd.githubRepo !== undefined ? prNumbersForRepo(mergedUrls, cmd.githubRepo).length : 0;
    const summary = outcomeSummary(report, records, assignmentReport(text, windowMs, now).assigned, verified, interventions, repoMerged);
    console.log(cmd.json ? JSON.stringify({ ...report, summary }, null, 2) : `${formatOutcomeSummary(summary)}\n\n${formatOutcomes(report)}`);
    return;
  }
  const report = aggregateMetrics(records, parseProbes(text));
  const prUrls = records.flatMap((r) => (r.prUrl !== undefined ? [r.prUrl] : []));
  const gh = memoizePrView(defaultGhRunner);
  const leadTime = cmd.githubRepo !== undefined ? await leadTimeRollupForPrUrls(cmd.githubRepo, prUrls, {}, gh) : undefined;
  const firstPass = cmd.githubRepo !== undefined ? await fetchFirstPass(cmd.githubRepo, prUrls, gh, cmd.feedbackAuthors) : undefined;
  const lessons = aggregateLessons(records, firstPass?.firstPass, firstPass?.failed);
  const interventions = cmd.githubRepo !== undefined ? await interventionReportForPrUrls(cmd.githubRepo, prUrls, new Set(), gh, triggerLabels) : undefined;
  const verifiedMerges = cmd.githubRepo !== undefined ? await verifiedMergeReport(cmd.githubRepo, prUrls, gh, reviewAuthors) : undefined;
  const merges = parseBaseMerges(text);
  const conflicts = merges.length > 0 ? aggregateConflicts(merges) : undefined;
  if (cmd.json) {
    console.log(JSON.stringify({ ...report, assignments: assignmentReport(text, cmd.since !== undefined ? parseSince(cmd.since) : undefined, now), modelPicks: modelPickReport(text), credentials: credentialReport(text), verifySteps: verifyStepReport(text), lessons, ...(leadTime !== undefined ? { leadTime } : {}), ...(interventions !== undefined ? { interventions } : {}), ...(verifiedMerges !== undefined ? { verifiedMerges } : {}), ...(conflicts !== undefined ? { conflicts } : {}) }, null, 2));
    return;
  }
  if (records.length === 0) {
    // Base merges can exist before any run completed: show them alone.
    console.log(conflicts !== undefined ? formatConflictStats(conflicts) : 'No run_complete metrics yet.');
    return;
  }
  console.log(formatStats(report));
  const picks = formatModelPicks(modelPickReport(text));
  if (picks !== '') console.log(`\n${picks}`);
  const credentials = formatCredentials(credentialReport(text));
  if (credentials !== '') console.log(`\n${credentials}`);
  const verifySteps = formatVerifyStepStats(verifyStepReport(text));
  if (verifySteps !== '') console.log(`\n${verifySteps}`);
  console.log(`\n${formatLessonsStats(lessons)}`);
  if (conflicts !== undefined) console.log(`\n${formatConflictStats(conflicts)}`);
  if (leadTime !== undefined) console.log(`\n${formatLeadTime(leadTime)}`);
  if (interventions !== undefined) console.log(`\n${formatInterventions(interventions)}`);
  if (verifiedMerges !== undefined) console.log(`\n${formatVerifiedMerges(verifiedMerges)}`);
}
