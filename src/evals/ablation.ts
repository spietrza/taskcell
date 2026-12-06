import { alignTable } from '../core/table.js';
import { implementReviewSimplifyStages, STAGE, withStageResumeUntilComplete } from '../pipeline/pipeline.js';
import type { PipelineStage } from '../pipeline/pipeline.js';
import { runAgenticCase } from './agentic.js';
import type { AgenticRunner } from './agentic.js';
import type { EvalCase, Judge } from './types.js';

/** Pipeline stages the ablation can switch off, one per run. */
export const ABLATION_STAGES = ['simplify', 'resume-nudge', 'repair'] as const;
export type AblationStage = (typeof ABLATION_STAGES)[number];

/** Auto-resumes the implementer gets in the full pipeline variant. */
export const ABLATION_RESUMES = 2;
/** Gate-repair rounds the full pipeline variant gets after a failing trusted test run. */
export const ABLATION_REPAIR_ROUNDS = 2;

/** A pipeline configuration under test: the stages to run and how many repair rounds follow. */
export interface PipelineVariant {
  /** Stages switched off ([] = the full pipeline). */
  disabled: AblationStage[];
  stages: PipelineStage[];
  repairRounds: number;
}

/** Parse a comma list of stage names; an unknown or empty name is an error naming the valid ones. */
export function parseAblationStages(raw: string): AblationStage[] {
  const names = raw.split(',').map((s) => s.trim());
  const bad = names.filter((n) => !(ABLATION_STAGES as readonly string[]).includes(n));
  if (bad.length > 0) throw new Error(`--ablate: unknown stage ${bad.map((b) => JSON.stringify(b)).join(', ')}. Choose from: ${ABLATION_STAGES.join(', ')}.`);
  return [...new Set(names as AblationStage[])];
}

/** The pipeline with `disabled` stages switched off; everything else is the default stage list. Pure. */
export function pipelineVariant(disabled: AblationStage[] = []): PipelineVariant {
  const off = new Set(disabled);
  const base = implementReviewSimplifyStages().filter((s) => s.name === STAGE.IMPLEMENTER || (s.name === STAGE.SIMPLIFIER && !off.has('simplify')));
  return {
    disabled: [...disabled],
    stages: withStageResumeUntilComplete(base, off.has('resume-nudge') ? 0 : ABLATION_RESUMES),
    repairRounds: off.has('repair') ? 0 : ABLATION_REPAIR_ROUNDS,
  };
}

export interface AblationRun {
  /** 'full' or the one stage disabled. */
  label: string;
  variant: PipelineVariant;
  total: number;
  passed: number;
  /** Cases the judge scored (all checks passed and the case has an expectation) and how many it passed. */
  judged: number;
  judgedPassed: number;
  wallMs: number;
  costUsd: number;
}

/** Run every case once on `variant`, serially, summing wall time and cost. */
export async function runVariant(cases: EvalCase[], runner: AgenticRunner, judge: Judge, variant: PipelineVariant): Promise<AblationRun> {
  const run: AblationRun = { label: variant.disabled.join('+') || 'full', variant, total: cases.length, passed: 0, judged: 0, judgedPassed: 0, wallMs: 0, costUsd: 0 };
  for (const testCase of cases) {
    const r = await runAgenticCase(testCase, runner, judge, variant);
    if (r.verdict.passed) run.passed += 1;
    if (testCase.expectation !== undefined && r.checks.every((c) => c.passed)) {
      run.judged += 1;
      if (r.verdict.passed) run.judgedPassed += 1;
    }
    run.wallMs += r.durationMs;
    run.costUsd += r.costUsd;
  }
  return run;
}

/** The full pipeline, then each of `disabled` on its own, on the same cases. */
export async function runAblation(cases: EvalCase[], runner: AgenticRunner, judge: Judge, disabled: AblationStage[]): Promise<AblationRun[]> {
  const runs: AblationRun[] = [];
  for (const variant of [pipelineVariant(), ...disabled.map((s) => pipelineVariant([s]))]) runs.push(await runVariant(cases, runner, judge, variant));
  return runs;
}

const pct = (n: number, d: number): string => (d === 0 ? 'n/a' : `${Math.round((n / d) * 100)}%`);
const mins = (ms: number): string => `${(ms / 60_000).toFixed(1)}m`;
const usd = (n: number): string => `$${n.toFixed(2)}`;
const signed = (n: number, fmt: (x: number) => string): string => `${n > 0 ? '+' : n < 0 ? '-' : ''}${fmt(Math.abs(n))}`;

/** Per-configuration table plus the delta of each disabled stage against the full run (first entry). */
export function formatAblationReport(runs: AblationRun[]): string {
  const full = runs[0];
  if (full === undefined) return '';
  const rate = (r: AblationRun): number => (r.total === 0 ? 0 : (r.passed / r.total) * 100);
  const rows: string[][] = [['ABLATION', 'passed', 'rate', 'judge', 'wall', 'cost', 'Δ rate', 'Δ wall', 'Δ cost']];
  for (const r of runs) {
    const isFull = r === full;
    rows.push([
      isFull ? 'full' : `-${r.label}`,
      `${r.passed}/${r.total}`,
      pct(r.passed, r.total),
      `${r.judgedPassed}/${r.judged}`,
      mins(r.wallMs),
      usd(r.costUsd),
      isFull ? '' : signed(Math.round(rate(r) - rate(full)), (x) => `${x} pts`),
      isFull ? '' : signed(r.wallMs - full.wallMs, mins),
      isFull ? '' : signed(r.costUsd - full.costUsd, usd),
    ]);
  }
  return alignTable(rows);
}
