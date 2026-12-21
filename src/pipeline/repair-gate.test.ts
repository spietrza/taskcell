import { describe, it, expect, vi } from 'vitest';
import { repairUntilGreen, spentUsd } from './repair-gate.js';
import type { RepairGateOptions, GateResult } from './repair-gate.js';
import { STAGE } from './pipeline.js';
import { AgentError } from '../core/errors.js';
import { UsageCapError } from '../core/usage-cap.js';
import type { PipelineStage, StageOutcome } from './pipeline.js';
import type { RunContext } from '../core/taskcell.js';
import type { RunResult } from '../core/types.js';

type Run = NonNullable<RepairGateOptions<GateResult>['run']>;
const stubRun = (answer: () => RunResult) => vi.fn<Run>((_ctx, _input) => Promise.resolve(answer()));
import type { AgentProvider } from '../agents/provider.js';

const ctx = {} as RunContext;
const agent = { name: 'claude-code', run: vi.fn() } as unknown as AgentProvider;
const pipeline = [{ name: STAGE.IMPLEMENTER, promptTemplate: 'p', maxTurns: 30, stageCostFraction: 0.6, stageCostFloorUsd: 1 }] as unknown as PipelineStage[];
const result = (over: Partial<RunResult> = {}): RunResult => ({ completed: true, exitReason: 'completed', turns: 3, finalText: '', sessionId: 'sess-1', costUsd: 1, ...over } as RunResult);
const outcomesWith = (model?: string): StageOutcome[] => [{ name: STAGE.IMPLEMENTER, result: result(), ...(model !== undefined ? { model } : {}) }];
/** Gate that is red for the first `redTimes` calls, then green. */
const gateRedThenGreen = (redTimes: number) => {
  let calls = 0;
  return async () => { calls += 1; return { pass: calls > redTimes, feedback: `gap ${calls}` }; };
};

describe('repairUntilGreen', () => {
  it('green gate: no repair, no agent call', async () => {
    const run = stubRun(() => result());
    const out = await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(0), agents: { agent }, outcomes: outcomesWith(), pipeline, maxIterations: 2, run });
    expect(out).toEqual({ passed: true, iterations: 0, last: { pass: true, feedback: 'gap 1' } });
    expect(run).not.toHaveBeenCalled();
  });

  it('red then green: resumes the implementer session on its model with its turn cap and a per-call budget, merges the cost', async () => {
    const run = stubRun(() => result({ sessionId: 'sess-2', costUsd: 0.5, turns: 2 }));
    const outcomes = outcomesWith('claude-sonnet-5-5');
    const out = await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(1), agents: { agent }, outcomes, pipeline, maxIterations: 2, run, log: () => {} });
    expect(out.passed).toBe(true);
    expect(out.iterations).toBe(1);
    expect(run).toHaveBeenCalledTimes(1);
    const input = run.mock.calls[0]![1];
    expect(input).toEqual(expect.objectContaining({ agent, resumeSessionId: 'sess-1', model: 'claude-sonnet-5-5', maxTurns: 30, maxBudgetUsd: 3 }));
    expect(JSON.stringify(input)).toContain('gap 1');
    expect(JSON.stringify(input)).toContain('<promise>COMPLETE</promise>');
    // Repair cost merged into the implementer outcome, attempts counted.
    expect(outcomes[0]!.result.costUsd).toBe(1.5);
    expect(outcomes[0]!.result.attempts).toBe(2);
  });

  it('ignores escalateModel and resumes on the fallback when the implementer outcome belongs to it', async () => {
    const run = stubRun(() => result());
    const fallbackAgent = { name: 'codex', run: vi.fn() } as unknown as AgentProvider;
    const outcomes: StageOutcome[] = [{ name: STAGE.IMPLEMENTER, result: result({ sessionId: 'codex-sess' }), model: 'gpt-x', providerName: 'codex' }];
    await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(2), agents: { agent, fallbackAgent }, outcomes, pipeline, maxIterations: 3, escalateModel: 'claude-fable-5-1', run, log: () => {} });
    expect(run.mock.calls.map((c) => c[1]['model'])).toEqual(['gpt-x', 'gpt-x']);
    expect(run.mock.calls[0]![1]['resumeSessionId']).toBe('codex-sess');
    expect(run.mock.calls.every((c) => c[1].agent === fallbackAgent)).toBe(true);
    expect(outcomes[0]!.model).toBe('gpt-x');
  });

  it('escalates from the second repair on unless a per-task label pinned the model', async () => {
    const run = stubRun(() => result());
    const outcomes = outcomesWith('sonnet');
    await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(2), agents: { agent }, outcomes, pipeline, maxIterations: 3, escalateModel: 'claude-fable-5-1', run, log: () => {} });
    expect(run.mock.calls[0]![1]['model']).toBe('sonnet');
    expect(run.mock.calls[1]![1]['model']).toBe('claude-fable-5-1');
    expect(outcomes[0]!.model).toBe('claude-fable-5-1'); // stats attribute the closing attempt to the model that closed it

    const pinned = stubRun(() => result());
    const pinnedOutcomes = outcomesWith('sonnet');
    await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(2), agents: { agent }, outcomes: pinnedOutcomes, pipeline, maxIterations: 3, escalateModel: 'claude-fable-5-1', modelPinned: true, run: pinned, log: () => {} });
    expect(pinned.mock.calls[1]![1]['model']).toBe('sonnet');
    expect(pinnedOutcomes[0]!.model).toBe('sonnet');
  });

  it('stops at the iteration cap and reports the remaining gaps', async () => {
    const run = stubRun(() => result());
    const out = await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(99), agents: { agent }, outcomes: outcomesWith(), pipeline, maxIterations: 2, run, log: () => {} });
    expect(out.passed).toBe(false);
    expect(out.iterations).toBe(2);
    expect(run).toHaveBeenCalledTimes(2);
    expect(out.last.feedback).toBe('gap 3');
  });

  it('cannot repair without a resumable session: one gate run, no agent call', async () => {
    const run = stubRun(() => result());
    const { sessionId: _none, ...noSession } = result();
    const outcomes: StageOutcome[] = [{ name: STAGE.IMPLEMENTER, result: noSession as RunResult }];
    const out = await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(99), agents: { agent }, outcomes, pipeline, maxIterations: 2, run });
    expect(out).toEqual({ passed: false, iterations: 0, last: { pass: false, feedback: 'gap 1' } });
    expect(run).not.toHaveBeenCalled();
  });

  it('threads the cancel signal into every repair and follows a renewed session id', async () => {
    const signal = new AbortController().signal;
    const run = stubRun(() => result({ sessionId: 'sess-next' }));
    await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(2), agents: { agent }, outcomes: outcomesWith(), pipeline, maxIterations: 3, signal, run, log: () => {} });
    expect(run.mock.calls[0]![1]['signal']).toBe(signal);
    expect(run.mock.calls[1]![1]['resumeSessionId']).toBe('sess-next');
  });

  it('a provider limit during escalation propagates distinctly, not as a gate failure, and its logged message is redacted', async () => {
    const limitError = new AgentError("Provider returned no completion (exit 1): You've hit your session limit ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    const run = vi.fn<Run>().mockRejectedValueOnce(limitError);
    const outcomes = outcomesWith('sonnet');
    const logged: string[] = [];
    const promise = repairUntilGreen(ctx, {
      label: 't', gate: gateRedThenGreen(99), agents: { agent }, outcomes, pipeline, maxIterations: 2, run, log: (l) => logged.push(l),
    });
    await expect(promise).rejects.toBe(limitError);
    expect(run).toHaveBeenCalledTimes(1);
    // The implementer outcome is untouched — no cost/turns were merged in for an attempt that never ran.
    expect(outcomes[0]!.result).toEqual(result());
    expect(logged.some((l) => l.includes('provider limit') && l.includes('not a gate failure'))).toBe(true);
    expect(logged.join('\n')).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('without an implementer stage in the pipeline the repair runs on runAgent defaults (no turn cap, no USD cap)', async () => {
    const run = stubRun(() => result());
    await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(1), agents: { agent }, outcomes: outcomesWith('m'), pipeline: [], maxIterations: 1, run, log: () => {} });
    const input = run.mock.calls[0]![1];
    expect(input).not.toHaveProperty('maxTurns');
    expect(input).not.toHaveProperty('maxBudgetUsd');
  });

  // Implementer outcome already cost $1; fraction 0.6, floor $1. Default run budget ($5) → $3 per call.
  it.each([
    [3, 1.8], // run budget below the default: the per-call cap follows it (0.6 × 3)
    [1.5, 0.5], // floored cap ($1) exceeds what is left of the run budget ($0.50)
  ])('run budget $%s caps each repair at $%s', async (maxCostUsd, cap) => {
    const run = stubRun(() => result());
    await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(1), agents: { agent }, outcomes: outcomesWith('m'), pipeline, maxIterations: 1, maxCostUsd, run, log: () => {} });
    expect(run.mock.calls[0]![1]).toEqual(expect.objectContaining({ maxBudgetUsd: cap }));
  });

  it('a spent run budget starts no repair', async () => {
    const run = stubRun(() => result());
    const out = await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(1), agents: { agent }, outcomes: outcomesWith('m'), pipeline, maxIterations: 2, maxCostUsd: 1, run, log: () => {} });
    expect(out).toEqual(expect.objectContaining({ passed: false, iterations: 0 }));
    expect(run).not.toHaveBeenCalled();
  });
});

describe('repairUntilGreen idle retry', () => {
  it('resumes an idle repair once and counts it done when the retry completes', async () => {
    const answers = [result({ exitReason: 'idle', completed: false, sessionId: 'sess-2' }), result({ sessionId: 'sess-3' })];
    const run = vi.fn<Run>(() => Promise.resolve(answers.shift()!));
    const outcomes = outcomesWith('sonnet');
    // Green only when the merged implementer outcome is complete.
    const gate = async () => ({ pass: outcomes[0]!.result.completed && outcomes[0]!.result.attempts === 3, feedback: 'gap' });
    const out = await repairUntilGreen(ctx, { label: 't', gate, agents: { agent }, outcomes, pipeline, maxIterations: 2, run, log: () => {} });
    expect(out).toEqual(expect.objectContaining({ passed: true, iterations: 1 }));
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]![1]).toEqual(expect.objectContaining({ resumeSessionId: 'sess-2', model: 'sonnet' }));
    expect(outcomes[0]!.result.attempts).toBe(3);
    expect(outcomes[0]!.result.exitReasons).toEqual(['completed', 'idle', 'completed']);
  });

  it('resumes the first repair\'s session on the next repair when the idle retry reports no session id', async () => {
    const answers = [
      result({ exitReason: 'idle', completed: false, sessionId: 'A' }),
      (({ sessionId: _omit, ...rest }) => rest as RunResult)(result({ exitReason: 'idle', completed: false })),
      result({ sessionId: 'B' }),
    ];
    const run = vi.fn<Run>(() => Promise.resolve(answers.shift()!));
    const out = await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(2), agents: { agent }, outcomes: outcomesWith('sonnet'), pipeline, maxIterations: 3, run, log: () => {} });
    expect(out.passed).toBe(true);
    expect(run.mock.calls.map((c) => c[1]['resumeSessionId'])).toEqual(['sess-1', 'A', 'A']);
  });

  it('does not retry a second idle exit', async () => {
    let n = 0;
    const run = stubRun(() => result({ exitReason: 'idle', completed: false, sessionId: `s${++n}` }));
    const outcomes = outcomesWith();
    const out = await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(1), agents: { agent }, outcomes, pipeline, maxIterations: 2, run, log: () => {} });
    expect(out.iterations).toBe(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]![1]).toEqual(expect.objectContaining({ resumeSessionId: 'sess-1' }));
    expect(run.mock.calls[1]![1]).toEqual(expect.objectContaining({ resumeSessionId: 's1' }));
    expect(outcomes[0]!.result.exitReasons).toEqual(['completed', 'idle', 'idle']);
  });

  it('caps the retry at what the run has left and skips it when the idle call spent the budget', async () => {
    const run = stubRun(() => result({ exitReason: 'idle', completed: false, costUsd: 1 }));
    await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(1), agents: { agent }, outcomes: outcomesWith(), pipeline, maxIterations: 2, maxCostUsd: 3, run, log: () => {} });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]![1]['maxBudgetUsd']).toBe(1.8);
    expect(run.mock.calls[1]![1]['maxBudgetUsd']).toBe(1);
    const spent = stubRun(() => result({ exitReason: 'idle', completed: false, costUsd: 2 }));
    await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(1), agents: { agent }, outcomes: outcomesWith(), pipeline, maxIterations: 2, maxCostUsd: 3, run: spent, log: () => {} });
    expect(spent).toHaveBeenCalledTimes(1);
  });

  it('counts an idle call with no reported cost as its whole cap and does not retry past the budget', async () => {
    const run = stubRun(() => { const { costUsd: _cost, ...r } = result({ exitReason: 'idle', completed: false }); return r; });
    await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(1), agents: { agent }, outcomes: outcomesWith(), pipeline, maxIterations: 2, maxCostUsd: 2, run, log: () => {} });
    // $1 left, capped at $1 for the first call; with no cost reported nothing is assumed left.
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('keeps an unreported idle cost reserved for later iterations', async () => {
    const answers = [(() => { const { costUsd: _cost, ...r } = result({ exitReason: 'idle', completed: false, sessionId: 'sess-2' }); return r; })(), result({ costUsd: 0.1 }), result({ costUsd: 0.1 })];
    const run = vi.fn<Run>(() => Promise.resolve(answers.shift()!));
    await repairUntilGreen(ctx, { label: 't', gate: gateRedThenGreen(2), agents: { agent }, outcomes: outcomesWith(), pipeline, maxIterations: 2, maxCostUsd: 3, run, log: () => {} });
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls[0]![1]['maxBudgetUsd']).toBe(1.8);
    expect(run.mock.calls[1]![1]['maxBudgetUsd']).toBe(0.2);
    // $3 − $1 implementer − $1.8 reserved idle cap − $0.1 retry.
    expect(run.mock.calls[2]![1]['maxBudgetUsd']).toBe(0.1);
  });

  it('carries the reservation into a later call through the caller-owned ledger', async () => {
    const answers = [(() => { const { costUsd: _cost, ...r } = result({ exitReason: 'idle', completed: false, sessionId: 'sess-2' }); return r; })(), result({ costUsd: 0.1 }), result({ costUsd: 0.1 })];
    const run = vi.fn<Run>(() => Promise.resolve(answers.shift()!));
    const outcomes = outcomesWith();
    const reserved = { usd: 0 };
    const opts = { label: 't', agents: { agent }, outcomes, pipeline, maxIterations: 1, maxCostUsd: 3, reserved, run, log: (): void => {} };
    await repairUntilGreen(ctx, { ...opts, gate: gateRedThenGreen(1) });
    expect(reserved.usd).toBe(1.8);
    expect(spentUsd(outcomes, reserved)).toBeCloseTo(2.9);
    await repairUntilGreen(ctx, { ...opts, gate: gateRedThenGreen(1) });
    // $3 − $1 implementer − $1.8 reserved in the first call − $0.1 retry.
    expect(run.mock.calls[2]![1]['maxBudgetUsd']).toBe(0.1);
  });

  it('keeps the idle attempt and evaluates the gate when the retry is refused', async () => {
    let n = 0;
    const run = vi.fn<Run>(() => {
      n += 1;
      return n === 1 ? Promise.resolve(result({ exitReason: 'idle', completed: false, sessionId: 'sess-2' })) : Promise.reject(new UsageCapError('claude-code', 95, 90, new Date(0)));
    });
    const outcomes = outcomesWith();
    const gate = vi.fn(gateRedThenGreen(1));
    const out = await repairUntilGreen(ctx, { label: 't', gate, agents: { agent }, outcomes, pipeline, maxIterations: 2, run, log: () => {} });
    expect(out.passed).toBe(true);
    expect(gate).toHaveBeenCalledTimes(2);
    expect(outcomes[0]!.result.exitReasons).toEqual(['completed', 'idle']);
  });
});
