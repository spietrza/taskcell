import { runAgent } from '../core/taskcell.js';
import { mergeAttempts } from '../core/run-metric.js';
import { AgentError, isProviderLimitError } from '../core/errors.js';
import { redactForPublish } from '../core/secret-scan.js';
import { assertUnderUsageCap, followUpOverrides, stageInput } from './stage-attempt.js';
import { roundUsd } from '../core/usd.js';
import { UsageCapError } from '../core/usage-cap.js';
import { DEFAULT_RUN_MAX_COST_USD, STAGE } from './pipeline.js';
import type { RunContext } from '../core/taskcell.js';
import type { AgentProvider } from '../agents/provider.js';
import type { RunResult } from '../core/types.js';
import type { PipelineStage, StageOutcome } from './pipeline.js';

/**
 * The repair gate: run a caller-defined gate, and while it is red resume the implementer's own session
 * with the gate's feedback, bounded by an iteration cap, the implementer's turn cap, a per-call USD cap
 * and the run's cancel signal. Both deliveries use it — the first run (conformance + verification +
 * completion) and a revision (verification) — so the caps, the escalation rule and the cost accounting
 * live here and cannot drift between them.
 *
 * Invariants:
 * - Every repair resumes the implementer's session on the implementer's configured model; omitting the
 *   model would silently hand the repair to the provider default.
 * - Reactive escalation: the first repair stays on the (cheap) implementer model; from the second on,
 *   `escalateModel` takes over when set and no per-task label pinned a model. Reacting to an observed red
 *   gate beats guessing difficulty up front.
 * - Each repair's cost, turns and tokens are merged into the implementer outcome (`mergeAttempts`), and an
 *   escalated repair re-labels the outcome's model, so `taskcell stats` attributes the final attempt to the
 *   model that actually closed the gate.
 * - The per-call budget is stageCostFraction × the run budget (`maxCostUsd`, else DEFAULT_RUN_MAX_COST_USD),
 *   floored at stageCostFloorUsd: these calls run outside runStages' accounting, where the stage budget is
 *   Infinity (run-execution checks the run budget before the reviewer). With an explicit `maxCostUsd` each
 *   call is also capped at what the run has left (`spentUsd`), and no repair starts once that is spent.
 */

/** Every outcome's cost so far (repairs are merged into the implementer's), plus any reserved unreported idle cost. */
export function spentUsd(outcomes: readonly StageOutcome[], reserved?: RepairReservation): number {
  return outcomes.reduce((sum, o) => sum + (o.result.costUsd ?? 0), reserved?.usd ?? 0);
}

/**
 * Idle repair calls that ended before the CLI reported a cost, counted at their whole cap. mergeAttempts
 * drops a missing cost, so the caller owns this, passes the same one to every repairUntilGreen call and
 * uses it in its own budget checks (`spentUsd(outcomes, reserved)`): the reservation outlives one call.
 */
export interface RepairReservation {
  usd: number;
}

export interface GateResult {
  pass: boolean;
  /** What to tell the implementer when red; ignored when `pass`. */
  feedback: string;
  /** Red and not worth another repair (e.g. a resume changed nothing): the loop ends here. */
  stop?: boolean;
}

export interface RepairGateOptions<G extends GateResult> {
  /** Task label for log lines. */
  label: string;
  /** Run the gate against the current worktree/sandbox; called before every attempt and once more after the last. */
  gate: () => Promise<G>;
  /** The providers the run can use; every repair resumes whichever one the implementer outcome's `providerName` names (after a fallback, the fallback). */
  agents: { agent: AgentProvider; fallbackAgent?: AgentProvider };
  /** The run's stage outcomes; the implementer entry is updated in place with each repair's cost. */
  outcomes: StageOutcome[];
  /** The pipeline the outcomes came from (turn cap and cost fraction of the implementer stage). */
  pipeline: readonly PipelineStage[];
  maxIterations: number;
  /** Set when the implementer outcome is a replayed record with no session: the first repair runs its prompt afresh. */
  fresh?: { promptTemplate: string; variables: Record<string, string> };
  /** The run's budget in USD (app.json `budgetUsd` on hub runs); unset = DEFAULT_RUN_MAX_COST_USD for the per-call cap and no run-wide cap. */
  maxCostUsd?: number;
  /** Unreported idle cost reserved so far; shared across calls when the caller passes one (a fresh one otherwise). */
  reserved?: RepairReservation;
  /** Fleet-wide escalation model for the 2nd+ repair; ignored when `modelPinned`. */
  escalateModel?: string;
  /** A per-task label pinned the model: the human's own escalation call, never overridden. */
  modelPinned?: boolean;
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** Injected for tests; defaults to the real runAgent. */
  run?: typeof runAgent;
}

export interface RepairGateOutcome<G extends GateResult> {
  passed: boolean;
  iterations: number;
  /** The last gate result (green on success, the remaining gaps otherwise). */
  last: G;
}

export async function repairUntilGreen<G extends GateResult>(ctx: RunContext, opts: RepairGateOptions<G>): Promise<RepairGateOutcome<G>> {
  const log = opts.log ?? console.log;
  const run = opts.run ?? runAgent;
  // The loop only runs while the implementer's session is resumable, so its position in `outcomes`
  // is fixed for the duration.
  const implementerIdx = opts.outcomes.findIndex((o) => o.name === STAGE.IMPLEMENTER);
  let resumeSessionId = implementerIdx !== -1 ? opts.outcomes[implementerIdx]?.result.sessionId : undefined;
  // The session belongs to the provider that ran the implementer: after a fallback, resume on it, and
  // never hand its CLI the primary's --escalate-model name.
  const { agent, fallbackAgent } = opts.agents;
  const onFallback = fallbackAgent !== undefined && opts.outcomes[implementerIdx]?.providerName === fallbackAgent.name;
  const resumeAgent = onFallback ? fallbackAgent : agent;
  // Without an implementer stage in the pipeline there is no turn cap or cost fraction to inherit:
  // each repair then runs on runAgent's defaults (6 turns, no USD cap). Every shipped flow has one.
  const stage = opts.pipeline.find((s) => s.name === STAGE.IMPLEMENTER);
  // A resumed repair inherits the implementer's own turn cap — runAgent's default (6) is useless for
  // finishing work that already exhausted 30 turns.
  const maxTurns = stage?.maxTurns;
  const perCallUsd = stage?.stageCostFraction !== undefined
    ? Math.max(stage.stageCostFraction * (opts.maxCostUsd ?? DEFAULT_RUN_MAX_COST_USD), stage.stageCostFloorUsd ?? 0)
    : undefined;
  // An idle exit can end before the CLI reports a cost: count it then as its whole cap, never as free.
  // mergeAttempts drops a missing cost, so the reservation is kept in the ledger for every later budget check.
  const reserved = opts.reserved ?? { usd: 0 };
  const reserveIfUnreported = (r: RunResult, capUsd: number | undefined): void => {
    if (r.exitReason === 'idle' && r.costUsd === undefined && capUsd !== undefined) reserved.usd = roundUsd(reserved.usd + capUsd);
  };
  // What the run has left.
  const remainingUsd = (): number | undefined => opts.maxCostUsd === undefined
    ? undefined
    : roundUsd(opts.maxCostUsd - spentUsd(opts.outcomes, reserved));

  let iterations = 0;
  for (;;) {
    const last = await opts.gate();
    if (last.pass || last.stop === true || iterations >= opts.maxIterations || (resumeSessionId === undefined && (opts.fresh === undefined || iterations > 0))) {
      return { passed: last.pass, iterations, last };
    }
    const remaining = remainingUsd();
    if (remaining !== undefined && remaining <= 0) {
      log(`taskcell: gate FAILED for ${opts.label} — run budget of $${opts.maxCostUsd} spent, no repair started`);
      return { passed: false, iterations, last };
    }
    const budgetUsd = remaining === undefined ? perCallUsd : roundUsd(Math.min(perCallUsd ?? remaining, remaining));
    iterations += 1;
    const escalate = iterations >= 2 && opts.escalateModel !== undefined && !onFallback && opts.modelPinned !== true;
    log(`taskcell: gate FAILED for ${opts.label} (attempt ${iterations}/${opts.maxIterations}) — resuming implement session${escalate ? ` on ${opts.escalateModel}` : ''}`);
    // The reason the gate is red, in the CI log too — masked, since job logs are public on a public repo.
    log(redactForPublish(last.feedback));
    const model = escalate ? opts.escalateModel : opts.outcomes[implementerIdx]?.model;
    let repaired: RunResult;
    try {
      // Each repair is a new agent run: not started when the provider is at the usage cap.
      assertUnderUsageCap(ctx, resumeAgent);
      // Gate output is author-controlled text (test output, spec); see literalPrompt.
      // A provider that cannot resume gets the implementer's original prompt ahead of the feedback.
      const repairPrompt = `${last.feedback}\n\nWhen every gap above is addressed, write <promise>COMPLETE</promise>.`;
      const attempt = (sessionId: string | undefined, capUsd: number | undefined): Promise<RunResult> => {
        const followUp = sessionId === undefined && opts.fresh !== undefined
          ? { promptTemplate: `${opts.fresh.promptTemplate}\n\n{{REPAIR_FEEDBACK}}`, variables: { ...opts.fresh.variables, REPAIR_FEEDBACK: repairPrompt } }
          : followUpOverrides(resumeAgent, opts.outcomes[implementerIdx]?.result.prompt, sessionId, repairPrompt);
        return run(ctx, stageInput(
          { name: STAGE.IMPLEMENTER, promptTemplate: followUp.promptTemplate, ...(maxTurns !== undefined ? { maxTurns } : {}) },
          resumeAgent,
          {
            ...followUp,
            model,
            ...(capUsd !== undefined ? { maxBudgetUsd: capUsd } : {}),
            // Honor cancel here too, else an aborted run keeps burning repair iterations.
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          },
        ));
      };
      repaired = await attempt(resumeSessionId, budgetUsd);
      reserveIfUnreported(repaired, budgetUsd);
      // An idle exit is a hang, not a failed fix: resume that session once with the same prompt and
      // model before the attempt counts as spent. The retry is folded in (attempts / exitReasons), so
      // `taskcell stats` shows it; a second idle exit is not retried.
      // The retry is capped by what the run has left after the idle call's own cost, and not started when that is spent.
      // An unreported idle cost is already reserved in remainingUsd (see reserveIfUnreported).
      const afterIdle = remainingUsd();
      const left = afterIdle === undefined ? undefined : roundUsd(afterIdle - (repaired.costUsd ?? 0));
      if (repaired.exitReason === 'idle' && repaired.sessionId !== undefined && opts.signal?.aborted !== true && (left === undefined || left > 0)) {
        log(`taskcell: repair for ${opts.label} ended idle — resuming the session once`);
        try {
          assertUnderUsageCap(ctx, resumeAgent);
          const retryCapUsd = left === undefined ? perCallUsd : roundUsd(Math.min(perCallUsd ?? left, left));
          const retry = await attempt(repaired.sessionId, retryCapUsd);
          reserveIfUnreported(retry, retryCapUsd);
          // A retry that went idle before emitting a session id must not drop the first repair's resumable one.
          const firstSessionId = repaired.sessionId;
          repaired = mergeAttempts(repaired, retry);
          if (repaired.sessionId === undefined && firstSessionId !== undefined) repaired = { ...repaired, sessionId: firstSessionId };
        } catch (error) {
          // A refused retry (usage cap, provider limit) keeps the idle attempt: it is recorded and its
          // edits go through the gate below. Anything else still ends the run.
          if (!(error instanceof UsageCapError || (error instanceof AgentError && isProviderLimitError(error)))) throw error;
          log(`taskcell: idle retry for ${opts.label} refused — keeping the idle attempt (${redactForPublish(error.message)})`);
        }
      }
    } catch (error) {
      // Always rethrow so the caller sees what actually ended the run; if it was a provider
      // limit (not a gate failure), log that context first.
      if (error instanceof AgentError && isProviderLimitError(error)) {
        log(`taskcell: gate escalation for ${opts.label} hit a provider limit (not a gate failure) — ${redactForPublish(error.message)}`);
      }
      throw error;
    }
    const prior = opts.outcomes[implementerIdx];
    if (prior !== undefined) {
      opts.outcomes[implementerIdx] = {
        ...prior,
        // A loop's earlier rounds left notes and justifications in the text: a repair must not drop them.
        result: {
          ...mergeAttempts(prior.result, repaired),
          ...(stage?.loop !== undefined ? { finalText: `${prior.result.finalText}\n${repaired.finalText}` } : {}),
        },
        ...(escalate && opts.escalateModel !== undefined ? { model: opts.escalateModel } : {}),
      };
    }
    resumeSessionId = repaired.sessionId ?? resumeSessionId;
  }
}

/**
 * The pre-review gate both deliveries share: scan the tree for secrets, repair, and scan again if a
 * repair changed it. A hit is a hard stop (`secretBlock`) — the implementer is not resumed on it and the
 * reviewer never sees the diff. A repair changed the tree, so the reviewer gets the repaired `diff`.
 */
export async function scanRepairRescan<B>(opts: {
  /** Scans the outgoing diff; a block when it holds a secret. */
  scan: () => Promise<B | undefined>;
  /** The caller's repair gate (e.g. repairUntilGreen); its own results stay in the caller's closure. */
  repair: () => Promise<{ passed: boolean; repaired: boolean }>;
  /** The diff the reviewer should see after a repair. */
  diff: () => Promise<string>;
}): Promise<{ pass: boolean; diff?: string; secretBlock?: B }> {
  const before = await opts.scan();
  if (before !== undefined) return { pass: false, secretBlock: before };
  const repair = await opts.repair();
  const repaired = repair.repaired;
  if (repaired) {
    // A repair round may have written a secret of its own: the reviewer must not see that either.
    const after = await opts.scan();
    if (after !== undefined) return { pass: false, secretBlock: after };
  }
  return { pass: repair.passed, ...(repaired ? { diff: await opts.diff() } : {}) };
}
