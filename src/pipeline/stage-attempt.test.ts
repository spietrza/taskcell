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
  ): Promise<{ out: Awaited<ReturnType<typeof attemptStage>>; calls: StageInput[] }> {
    const calls: StageInput[] = [];
    vi.resetModules();
    vi.doMock('../core/taskcell.js', () => ({
      runAgent: async (_ctx: unknown, input: StageInput) => {
        calls.push(input);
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

  it('other-provider fallback on a dead primary drops the session', async () => {
    const other = { name: 'b' } as unknown as AgentProvider;
    const { out, calls } = await runOnDeadPrimary(other);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.agent).toBe(other);
    expect(calls[0]?.resumeSessionId).toBeUndefined();
    expect(out.fellBack).toBe(true);
  });
});
