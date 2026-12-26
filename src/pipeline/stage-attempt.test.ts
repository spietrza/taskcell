import { describe, it, expect, vi } from 'vitest';
import { stageInput, type attemptStage } from './stage-attempt.js';
import type { PipelineStage } from './pipeline.js';
import type { RunContext, StageInput } from '../core/taskcell.js';
import type { AgentProvider } from '../agents/provider.js';

const agent = { name: 'a' } as unknown as AgentProvider;
const stage: PipelineStage = {
  name: 'implementer',
  promptTemplate: 'p',
  model: 'm1',
  effort: 'high',
  maxTurns: 3,
  systemPrompt: 'sys',
  timeoutMs: 10,
  copyBack: false,
};

describe('stageInput', () => {
  it('maps the stage fields and the overrides', () => {
    const input = stageInput(stage, agent, { variables: { X: '1' }, resumeSessionId: 's', maxBudgetUsd: 2 });
    expect(input).toEqual({
      promptTemplate: 'p',
      agent,
      stageName: 'implementer',
      variables: { X: '1' },
      effort: 'high',
      maxTurns: 3,
      model: 'm1',
      systemPrompt: 'sys',
      timeoutMs: 10,
      copyBack: false,
      resumeSessionId: 's',
      maxBudgetUsd: 2,
    });
  });

  it('lets an explicit undefined model clear the stage model, and a template override win', () => {
    const input = stageInput(stage, agent, { model: undefined, promptTemplate: 'nudge' });
    expect(input.model).toBeUndefined();
    expect(input.promptTemplate).toBe('nudge');
  });
});

describe('attemptStage', () => {
  /** Runs `stage` with a dead primary and a resumable session; returns the outcome and every runAgent input. */
  async function runOnDeadPrimary(
    fallbackProvider: AgentProvider,
    failFirst?: (errors: typeof import('../core/errors.js')) => Error,
  ): Promise<{ out: Awaited<ReturnType<typeof attemptStage>>; calls: StageInput[] }> {
    const calls: StageInput[] = [];
    vi.resetModules();
    vi.doMock('../core/taskcell.js', () => ({
      runAgent: async (_ctx: unknown, input: StageInput) => {
        calls.push(input);
        if (failFirst !== undefined && calls.length === 1) throw failFirst(await import('../core/errors.js'));
        return { completed: true, exitReason: 'completed', finalText: '' };
      },
    }));
    try {
      const { attemptStage: attempt, stageInput: build } = await import('./stage-attempt.js');
      const ctx = { log: { warn: (): void => {}, info: (): void => {} } } as unknown as RunContext;
      const withFallback: PipelineStage = { ...stage, fallback: { provider: fallbackProvider, model: 'm2' } };
      const out = await attempt(ctx, withFallback, {
        agent,
        input: build(withFallback, agent, { resumeSessionId: 'old' }),
        primaryDown: true,
        sleep: async () => {},
      });
      return { out, calls };
    } finally {
      vi.doUnmock('../core/taskcell.js');
    }
  }

  it('same-provider fallback on a dead primary uses the fallback model and keeps the session', async () => {
    const { out, calls } = await runOnDeadPrimary(agent);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe('m2');
    expect(calls[0]?.resumeSessionId).toBe('old');
    expect(out.fellBack).toBe(true);
    expect(out.model).toBe('m2');
  });

  it.each([
    { wording: 'API Error: 429 rate_limit_error, try again in 2m', limit: { resetAt: '2030-01-01T12:02:00.000Z' } },
    { wording: 'API Error: 429 rate_limit_error', limit: {} },
  ])('records a rescued fallback limit on a skipped primary without cooling it: $wording', async ({ wording, limit }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-01-01T12:00:00.000Z'));
    try {
      const { out, calls } = await runOnDeadPrimary(agent, ({ ProviderLimitError }) => new ProviderLimitError(wording));
      const { attemptFields } = await import('./stage-attempt.js');
      expect(calls).toHaveLength(2);
      expect(attemptFields(out).fallbackLimit).toEqual(limit);
      expect(out.primaryLimitResetAt).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rethrows a typed session limit on the fallback instead of wrapping it', async () => {
    vi.resetModules();
    let calls = 0;
    vi.doMock('../core/taskcell.js', () => ({
      runAgent: async () => {
        const { AgentError, ProviderLimitError } = await import('../core/errors.js');
        throw ++calls === 1 ? new AgentError('connection reset') : new ProviderLimitError('session limit reached');
      },
    }));
    try {
      const { attemptStage: attempt, stageInput: build } = await import('./stage-attempt.js');
      const { isRateLimitHold } = await import('../core/rate-limit-marker.js');
      const ctx = { log: { warn: (): void => {}, info: (): void => {} } } as unknown as RunContext;
      const withFallback: PipelineStage = { ...stage, fallback: { provider: { name: 'b' } as unknown as AgentProvider, model: 'm2' } };
      const error = await attempt(ctx, withFallback, { agent, input: build(withFallback, agent, {}), primaryDown: false }).catch((e: unknown) => e);
      expect(isRateLimitHold(error)).toBe(true);
    } finally {
      vi.doUnmock('../core/taskcell.js');
    }
  });

  it('other-provider fallback on a dead primary drops the session', async () => {
    const other = { name: 'b' } as unknown as AgentProvider;
    const { out, calls } = await runOnDeadPrimary(other);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.agent).toBe(other);
    expect(calls[0]?.resumeSessionId).toBeUndefined();
    expect(out.fellBack).toBe(true);
  });
});
