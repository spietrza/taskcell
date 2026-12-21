import { cacheEfficiency } from '../agents/provider.js';
import { roundUsd } from './usd.js';
import { estimateOpenRouterCost } from './openrouter-pricing.js';
import { parseSkillsUsed, sanitizeSkillIds } from './skills-used.js';
import { mergeTiming, TRACE_EVENT_CAP, type RunTrace, type StageTiming } from './run-trace.js';
import type { ExitReason, RunResult } from './types.js';

/** Flat, single-source metric shape consumed by metrics.jsonl, the run summary, and logs. */
export interface StageMetric extends StageTiming {
  taskId: string;
  /** Stage name, present only when building a stage-scoped metric. */
  stage?: string;
  exitReason: ExitReason;
  completed: boolean;
  turns: number;
  costUsd: number;
  /** API-price estimate (OpenRouter rates) for a run that reported no cost; never mixed into `costUsd`. */
  estCostUsd?: number;
  /** Token usage priced at the model's API rates, whatever was billed; absent when no usage or the model is not in the price table (unknown, never 0). */
  apiEquivalentUsd?: number;
  /** Per-model split of a stage folded across models (`apiEquivalentUsd` absent = unknown); present only then. */
  modelCosts?: Array<{ model?: string; costUsd: number; apiEquivalentUsd?: number }>;
  cacheEfficiency: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  durationMs: number;
  /** Model actually used for the run, when known. */
  model?: string;
  /** Model the stage was configured to run on, when it was set explicitly (differs from `model` on a gateway swap). */
  requestedModel?: string;
  /** Agent calls folded into this stage (resumes/repairs/fork variants); present only when more than one. */
  attempts?: number;
  /** Exit reason of the first attempt; present only when attempts > 1. */
  firstExitReason?: ExitReason;
  /** Exit reason of every attempt, in order (an idle stop in a middle resume stays visible); present only when attempts > 1. */
  exitReasons?: ExitReason[];
  /** Effective per-stage budget cap in USD; present only when a finite cap is in effect. */
  stageCapUsd?: number;
  /** Remaining global budget before this stage started; present only when the global budget is finite. */
  remainingBudgetUsd?: number;
  /** Typed reason this stage stopped, when it was not a change failure. */
  stoppedBy?: 'provider-limit';
}

export type StageBudgetInfo = Pick<StageMetric, 'stageCapUsd' | 'remainingBudgetUsd'>;
export type StageMetricExtras = StageBudgetInfo & Pick<StageMetric, 'requestedModel'>;

/** Estimate for a run with usage and a priced model but no provider-reported cost; undefined otherwise. */
export function estimatedCostUsd(result: RunResult): number | undefined {
  if (result.costUsd !== undefined || result.usage === undefined) return undefined;
  if (result.mergedEstCostUsd !== undefined) return result.mergedEstCostUsd ?? undefined;
  const est = estimateOpenRouterCost(result.usage, result.model, result.cachedInInput === true);
  return est === undefined ? undefined : roundUsd(est);
}

/**
 * How the line's cost figure was obtained: `subscription` when the provider said it does not bill per
 * token (any reported cost is then a list price), `actual` when the agent reported a cost, else `api-estimate` (the only figure is the tokens at
 * API prices). This names the figure, not a guessed billing mode: a line without a reported cost also
 * carries `costUnknown`.
 */
export function costKindOf(result: Pick<RunResult, 'costUsd' | 'billing'>): 'actual' | 'api-estimate' | 'subscription' {
  // A subscription run's reported cost (Claude CLI on a subscription token) is a list price, never a charge.
  if (result.billing === 'subscription') return 'subscription';
  return result.costUsd !== undefined ? 'actual' : 'api-estimate';
}

/** API-price equivalent of a run's tokens, reported cost or not; undefined when usage or the model's price is unknown. */
export function apiEquivalentUsd(result: RunResult): number | undefined {
  if (result.mergedApiEquivUsd !== undefined) return result.mergedApiEquivUsd ?? undefined;
  if (result.usage === undefined) return undefined;
  const est = estimateOpenRouterCost(result.usage, result.model, result.cachedInInput === true);
  return est === undefined ? undefined : roundUsd(est);
}

/**
 * Build the canonical flat metric for a run result. Numeric fields default to 0 when absent so the
 * metric shape is stable. `stage` is included only when `stageName` is provided.
 */
export function stageMetric(result: RunResult, stageName?: string, extras?: StageMetricExtras): StageMetric {
  const est = estimatedCostUsd(result);
  const apiEquivalent = result.costUsd === undefined ? est : apiEquivalentUsd(result);
  return {
    taskId: result.taskId,
    ...(stageName !== undefined ? { stage: stageName } : {}),
    exitReason: result.exitReason,
    completed: result.completed,
    turns: result.turns,
    costUsd: result.costUsd ?? 0,
    ...(est !== undefined ? { estCostUsd: est } : {}),
    ...(apiEquivalent !== undefined ? { apiEquivalentUsd: apiEquivalent } : {}),
    ...(result.modelCosts !== undefined
      ? { modelCosts: result.modelCosts.map(({ apiEquivalentUsd: api, ...c }) => ({ ...c, ...(typeof api === 'number' ? { apiEquivalentUsd: api } : {}) })) }
      : {}),
    cacheEfficiency: result.cacheEfficiency ?? 0,
    inputTokens: result.usage?.inputTokens ?? 0,
    outputTokens: result.usage?.outputTokens ?? 0,
    cacheReadInputTokens: result.usage?.cacheReadInputTokens ?? 0,
    durationMs: result.durationMs ?? 0,
    ...(result.model !== undefined ? { model: result.model } : {}),
    ...(extras?.requestedModel !== undefined ? { requestedModel: extras.requestedModel } : {}),
    ...(result.attempts !== undefined && result.attempts > 1
      ? {
          attempts: result.attempts,
          ...(result.firstExitReason !== undefined ? { firstExitReason: result.firstExitReason } : {}),
          ...(result.exitReasons !== undefined ? { exitReasons: result.exitReasons } : {}),
        }
      : {}),
    ...(extras?.stageCapUsd !== undefined ? { stageCapUsd: extras.stageCapUsd } : {}),
    ...(extras?.remainingBudgetUsd !== undefined ? { remainingBudgetUsd: extras.remainingBudgetUsd } : {}),
    ...(result.stoppedBy !== undefined ? { stoppedBy: result.stoppedBy } : {}),
    ...timingOf(result),
  };
}

/** The timing aggregate of a result, only the fields it has. */
function timingOf(r: StageTiming): StageTiming {
  return {
    ...(r.modelMs !== undefined ? { modelMs: r.modelMs } : {}),
    ...(r.toolMs !== undefined ? { toolMs: r.toolMs } : {}),
    ...(r.toolCalls !== undefined ? { toolCalls: r.toolCalls } : {}),
    ...(r.toolErrors !== undefined ? { toolErrors: r.toolErrors } : {}),
    ...(r.stalledTool && { stalledTool: r.stalledTool }),
    ...(r.slowest !== undefined ? { slowest: r.slowest } : {}),
  };
}

/** Sum two optional numbers; undefined only when both sides are absent. */
const sumOpt = (a?: number, b?: number): number | undefined =>
  a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);

/**
 * Fold a follow-up attempt (auto-resume, gate repair, losing fork variant) into a stage's result so
 * the persisted stage metric reflects what the stage actually cost. Identity fields (session,
 * completion, exit reason, final text, model) come from `next`; cost, turns, tokens and duration are
 * summed. Without this, metrics.jsonl recorded only the LAST attempt of a resumed/repaired stage.
 * The stage reads as its final state, but `attempts` and `firstExitReason` keep the truncation visible
 * (retrospective memory reports a repaired-after-maxTurns implementer, not a clean run).
 */
export function mergeAttempts(prior: RunResult, next: RunResult): RunResult {
  const usage =
    prior.usage !== undefined || next.usage !== undefined
      ? {
          inputTokens: sumOpt(prior.usage?.inputTokens, next.usage?.inputTokens) ?? 0,
          outputTokens: sumOpt(prior.usage?.outputTokens, next.usage?.outputTokens) ?? 0,
          cacheReadInputTokens: sumOpt(prior.usage?.cacheReadInputTokens, next.usage?.cacheReadInputTokens) ?? 0,
        }
      : undefined;
  const costUsd = sumOpt(prior.costUsd, next.costUsd);
  const durationMs = sumOpt(prior.durationMs, next.durationMs);
  // Attempts on different models (a cross-provider fallback) are priced each at its own rate.
  const mixedModels = prior.model !== next.model || prior.cachedInInput !== next.cachedInInput || prior.mergedEstCostUsd !== undefined || next.mergedEstCostUsd !== undefined;
  // An attempt without usage (it died before reporting any) adds nothing; it does not make the rest unpriceable.
  const attemptEst = (r: RunResult): number | undefined => (r.usage === undefined ? 0 : estimatedCostUsd(r));
  const priorEst = attemptEst(prior);
  const nextEst = attemptEst(next);
  const estCostUsd = costUsd !== undefined || !mixedModels ? undefined : priorEst !== undefined && nextEst !== undefined ? roundUsd(priorEst + nextEst) : null;
  // Same per-attempt pricing for the API equivalent, which exists whether or not a cost was reported.
  const attemptApi = (r: RunResult): number | undefined => (r.usage === undefined ? 0 : apiEquivalentUsd(r));
  const priorApi = attemptApi(prior);
  const nextApi = attemptApi(next);
  const apiMixed = mixedModels || prior.mergedApiEquivUsd !== undefined || next.mergedApiEquivUsd !== undefined;
  // Neither attempt reported usage: the API equivalent stays unknown, not $0.
  const mergedApi = !apiMixed || usage === undefined ? undefined : priorApi !== undefined && nextApi !== undefined ? roundUsd(priorApi + nextApi) : null;
  // Each model keeps what its own attempts cost, so stats can attribute a cross-model fold.
  const byModel = new Map<string | undefined, NonNullable<RunResult['modelCosts']>[number]>();
  for (const c of [...attemptCosts(prior), ...attemptCosts(next)]) {
    const same = byModel.get(c.model);
    if (same === undefined) {
      byModel.set(c.model, c);
      continue;
    }
    const api = same.apiEquivalentUsd === null || c.apiEquivalentUsd === null ? null : sumOpt(same.apiEquivalentUsd, c.apiEquivalentUsd);
    byModel.set(c.model, { ...same, costUsd: roundUsd(same.costUsd + c.costUsd), ...(api !== undefined ? { apiEquivalentUsd: api === null ? null : roundUsd(api) } : {}) });
  }
  const modelCosts = [...byModel.values()];
  // One model and pricing convention: price the merged usage once, as the stage-level figure does.
  if (!apiMixed && modelCosts.length === 1 && usage !== undefined) modelCosts[0] = { ...modelCosts[0]!, apiEquivalentUsd: apiEquivalentUsd({ ...next, usage }) ?? null };
  // Mixed billing needs the API-only subtotal even when all attempts used one model.
  const keepModelCosts =
    modelCosts.length > 1 || prior.billing !== next.billing || prior.modelCosts !== undefined || next.modelCosts !== undefined;
  const skillsUsed = sanitizeSkillIds([
    ...(prior.skillsUsed ?? parseSkillsUsed(prior.transcript)),
    ...(next.skillsUsed ?? parseSkillsUsed(next.transcript)),
  ]);
  return {
    ...next,
    ...(prior.prompt !== undefined ? { prompt: prior.prompt } : {}),
    ...(estCostUsd !== undefined ? { mergedEstCostUsd: estCostUsd } : {}),
    ...(mergedApi !== undefined ? { mergedApiEquivUsd: mergedApi } : {}),
    ...(keepModelCosts ? { modelCosts } : {}),
    turns: prior.turns + next.turns,
    attempts: (prior.attempts ?? 1) + (next.attempts ?? 1),
    firstExitReason: prior.firstExitReason ?? prior.exitReason,
    exitReasons: [...(prior.exitReasons ?? [prior.exitReason]), ...(next.exitReasons ?? [next.exitReason])].filter((r): r is ExitReason => r !== undefined),
    ...(usage !== undefined ? { usage, cacheEfficiency: cacheEfficiency(usage) } : {}),
    ...(costUsd !== undefined ? { costUsd: roundUsd(costUsd) } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    skillsUsed,
    ...(prior.modelMs !== undefined || next.modelMs !== undefined ? mergeTiming(timingOf(prior), timingOf(next)) : {}),
    ...(prior.trace !== undefined || next.trace !== undefined ? { trace: mergeTraces(prior.trace, next.trace) } : {}),
  };
}

/** One attempt's per-model amounts: its existing split for mixed models or billing modes, else one entry. */
function attemptCosts(r: RunResult): NonNullable<RunResult['modelCosts']> {
  if (r.modelCosts !== undefined) return r.modelCosts;
  const api = r.usage === undefined ? undefined : (apiEquivalentUsd(r) ?? null);
  // A subscription attempt adds nothing to the actual cost (its CLI figure is a list price).
  return [{ ...(r.model !== undefined ? { model: r.model } : {}), costUsd: r.billing === 'subscription' ? 0 : (r.costUsd ?? 0), ...(api !== undefined ? { apiEquivalentUsd: api } : {}) }];
}

function mergeTraces(a: RunTrace | undefined, b: RunTrace | undefined): RunTrace {
  if (a === undefined) return b!;
  if (b === undefined) return a;
  const shifted = b.events.map((e) => ({ ...e, at: e.at + a.totalMs }));
  const events = [...a.events, ...shifted];
  return { events: events.slice(0, TRACE_EVENT_CAP), totalMs: a.totalMs + b.totalMs, truncated: a.truncated || b.truncated || events.length > TRACE_EVENT_CAP };
}
