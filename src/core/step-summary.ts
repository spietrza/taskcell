import { appendFile } from 'node:fs/promises';
import { stageMetric } from './run-metric.js';
import { describeTiming, redactTiming } from './run-trace.js';
import { diffOmittedReason, type OmitDiff } from './run-store.js';
import { redactForPublish } from './secret-scan.js';
import { fallbackReviewNote, isReviewStage, outcomeFailureKind } from './primary-failure.js';
import type { SummaryOutcome } from './run-summary.js';

export type FlowSource = 'input' | 'label' | 'app.json' | 'built-in';

/** How a run ended, as the job summary states it. */
export type StepSummaryExit = 'completed' | 'verify-failed' | 'secret-blocked' | 'no-changes' | 'base-red' | 'error';

/** One run's block in the GitHub Actions job summary — built from the same outcomes as metrics.jsonl. */
export interface StepSummary {
  taskId: string;
  flow: string;
  /** Where an implement run's flow came from. */
  flowSource?: FlowSource;
  provider: string;
  /** Model the implementer (or reviewer) ran on, when known. */
  model?: string;
  outcomes: ReadonlyArray<SummaryOutcome>;
  exit: StepSummaryExit;
  prUrl?: string;
  /** Review runs: the stated verdict. */
  verdict?: string;
  /** Review runs: the stated risk level, directly after the verdict. */
  risk?: string;
  /** The thrown error, when `exit` is 'error'. */
  error?: string;
  /** Freeform lines rendered as `- Note: <line>` entries, e.g. ignored-feedback-author lines. */
  notes?: string[];
  /** Destinations the egress proxy refused during the run (`host:port`, count). */
  egressRefused?: ReadonlyArray<{ target: string; count: number }>;
  /** Why the refused-host list may be incomplete (the proxy could not give a complete one); the line then says so. */
  egressRefusedIncomplete?: string;
  /** What the run's records were written with (`writeStages`' omitDiff): withheld stages show only their timing numbers. */
  omitDiff?: OmitDiff;
  /** The run's injected secret values, masked in tool labels as in the records. */
  secretValues?: readonly string[];
}

/** Run-summary / PR-body notice for a stage that fell back because its credential was refused. Fixed wording. */
export function authFallbackNotice(refusedProvider: string, fallbackProvider?: string): string {
  return `ran on ${fallbackProvider ?? 'the fallback provider'} because ${refusedProvider}'s credential was refused — refresh it`;
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
/** A pipe would end the markdown table cell early. */
const cell = (text: string): string => text.replace(/\|/g, '\\|');

/** Render one run as a self-contained markdown block: heading, header line, stage table, trailer. */
export function renderStepSummary(summary: StepSummary): string {
  let totalCost = 0;
  const timing: string[] = [];
  const rows = summary.outcomes.map(({ name, result }) => {
    const m = stageMetric(result, name);
    const line = describeTiming(m);
    if (line !== undefined) {
      // Agent-controlled text, redacted then folded onto one line (a blank line would end the span's paragraph):
      // inside a code span nothing renders as a link, and a backtick cannot end the span.
      const code = (text: string): string => `\`${redactForPublish(text, summary.secretValues).replace(/\s+/g, ' ').trim().replace(/`/g, "'")}\``;
      // The record's rule (diffOmittedReason): a withheld stage publishes only the numbers, as the call that
      // wrote a secret may hold it verbatim.
      const omit = summary.exit === 'secret-blocked' ? true : summary.omitDiff;
      const withheld = diffOmittedReason(result.diff, omit, summary.secretValues) !== undefined;
      // Masked and clipped as on the metric line (names 40 chars, labels 200, 1 KB in all): one huge label cannot blow the summary's size limit.
      const slow = (redactTiming(m, summary.secretValues).slowest ?? []).map((x) => withheld
        ? seconds(x.ms)
        : `${code(x.tool)} ${seconds(x.ms)}${x.label !== '' ? ` ${code(x.label)}` : ''}`);
      timing.push(`- ${cell(name)}: ${line}${slow.length > 0 ? `; slowest: ${slow.join(', ')}` : ''}`);
    }
    totalCost += m.costUsd;
    return `| ${cell(name)} | ${m.exitReason} | ${m.turns} | ${seconds(m.durationMs)} | ${m.costUsd.toFixed(4)} |`;
  });
  const table =
    rows.length === 0
      ? ['_no stage ran_']
      : ['| stage | exit | turns | time | $cost |', '| --- | --- | ---: | ---: | ---: |', ...rows, `| **total** | | | | **${totalCost.toFixed(4)}** |`, ...(timing.length > 0 ? ['', ...timing] : [])];
  const trailer = [
    summary.prUrl !== undefined ? `- PR: ${summary.prUrl}` : undefined,
    summary.verdict !== undefined ? `- Verdict: ${summary.verdict}` : undefined,
    summary.risk !== undefined ? `- Risk: ${summary.risk}` : undefined,
    ...summary.outcomes.filter((o) => o.primaryAuthRefused !== undefined && !(isReviewStage(o.name) && o.primaryFailed !== undefined)).map((o) => `- Notice: ${authFallbackNotice(o.primaryAuthRefused!, o.providerName)}`),
    // The same line the review comment opens with and the ::warning:: carries (run-execution.ts).
    ...summary.outcomes.filter((o) => isReviewStage(o.name) && o.primaryFailed !== undefined).map((o) => `- Notice: ${fallbackReviewNote({ provider: o.primaryFailed!, kind: outcomeFailureKind(o), until: o.fallbackLimit?.resetAt }, o.providerName)}`),
    ...egressRefusedLine(summary),
    ...(summary.notes ?? []).map((note) => `- Note: ${redactForPublish(note)}`),
    // The job summary is public on a public repo, and a thrown agent error embeds raw CLI output.
    summary.error !== undefined ? `- Error: ${redactForPublish(summary.error)}` : undefined,
  ].filter((line): line is string => line !== undefined);
  return [
    `### Taskcell run \`${summary.taskId}\` — ${summary.exit}`,
    '',
    `flow \`${summary.flow}\`${summary.flowSource !== undefined ? ` (from ${summary.flowSource})` : ''} · provider \`${summary.provider}\`${summary.model !== undefined ? ` · model \`${summary.model}\`` : ''}`,
    '',
    ...table,
    ...(trailer.length > 0 ? ['', ...trailer] : []),
    '',
  ].join('\n');
}

/**
 * Append one run's block to the GitHub Actions job summary (`$GITHUB_STEP_SUMMARY`), where it shows
 * in the job's Summary tab. Append, never truncate: several runs in one job stack. No path (anywhere
 * outside Actions) ⇒ a silent no-op. A write failure is reported, never fatal — the run itself is done.
 */
export async function appendStepSummary(path: string | undefined, summary: StepSummary): Promise<void> {
  if (path === undefined || path === '') return;
  try {
    await appendFile(path, `${renderStepSummary(summary)}\n`);
  } catch (error) {
    console.warn(`taskcell: could not append the job summary to ${path}: ${String(error)}`);
  }
}

/** The `- Egress refused` line: the refused `host:port` list, and a warning when the list may be incomplete (never a plain empty list). */
function egressRefusedLine(summary: StepSummary): string[] {
  const hosts = (summary.egressRefused ?? []).map((r) => `${cell(redactForPublish(r.target, summary.secretValues))} (${r.count}x)`).join(', ');
  if (summary.egressRefusedIncomplete !== undefined) {
    return [`- Egress refused (not on the allowlist; the list may be incomplete: ${cell(redactForPublish(summary.egressRefusedIncomplete, summary.secretValues))}): ${hosts !== '' ? hosts : 'none read'}`];
  }
  return hosts !== '' ? [`- Egress refused (not on the allowlist): ${hosts}`] : [];
}
