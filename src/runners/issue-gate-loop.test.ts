import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunContext, StageInput } from '../core/taskcell.js';
import type { PipelineStage } from '../pipeline/pipeline.js';
import type { GatedStagesOptions } from './issue-gate.js';
import { StageTimeoutError } from '../core/errors.js';
import { reviseVerifyInstruction } from '../pipeline/verify-prompt.js';

// The real stage runner and repair loop; only the agent and the verify command are scripted.
const h = vi.hoisted(() => ({ agent: vi.fn(), verify: vi.fn(), command: vi.fn() }));
vi.mock('../core/taskcell.js', async (orig) => ({ ...(await orig<typeof import('../core/taskcell.js')>()), runAgent: h.agent }));
vi.mock('../pipeline/verify.js', async (orig) => ({
  ...(await orig<typeof import('../pipeline/verify.js')>()),
  resolveVerifyCommand: h.command,
  runVerification: h.verify,
}));

const { deliveryDecision, loopNote, runGatedStages } = await import('./issue-gate.js');

const ctx = {
  taskId: 't',
  worktreePath: '/wt',
  baseBranch: 'main',
  log: { info: vi.fn(), warn: vi.fn() },
  wm: { diff: vi.fn(async () => ''), outgoingDiff: vi.fn(async () => 'tree') },
  sandbox: { shellCommand: () => '' },
} as unknown as RunContext;

const opts = (deps: object = {}): GatedStagesOptions => ({
  task: { id: 'g/p#1', title: 't', description: '', labels: [], children: [], comments: [] },
  runTaskId: 'g/p#1',
  deps: { repoPath: '/nonexistent', maxRepairIterations: 0, ...deps } as GatedStagesOptions['deps'],
  agents: { agent: { name: 'claude' } } as GatedStagesOptions['agents'],
  credentials: { keyEnvNames: [], secretValues: () => [] } as unknown as GatedStagesOptions['credentials'],
  manifest: undefined,
  variables: {},
  verifyOpts: {},
  onEvent: () => undefined,
  lessonIds: new Set(),
  onOutcomes: () => undefined,
});

const loop = { until: 'verify_pass' as const, max: 3 };
const pipeline: PipelineStage[] = [
  { name: 'planner', promptTemplate: 'plan' },
  { name: 'implementer', promptTemplate: 'implement {{PREVIOUS_FINAL}}', maxTurns: 10, loop },
];

/** Every agent call: the stage and the prompt it would render. */
const calls: Array<{ stage: string; prompt: string }> = [];
const verified = (passed: boolean): object => ({ command: 'v', exitCode: passed ? 0 : 1, passed, sha256: '', outputTail: 'boom' });

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  h.command.mockResolvedValue('v');
  h.agent.mockImplementation(async (_ctx: unknown, input: StageInput) => {
    const stage = input.stageName!;
    const prompt = input.promptTemplate.replace(/\{\{([A-Z_]+)\}\}/g, (_m, key: string) => input.variables?.[key] ?? '');
    calls.push({ stage, prompt });
    const round = calls.filter((c) => c.stage === stage).length;
    return { taskId: 't', completed: true, exitReason: 'completed', turns: 2, costUsd: 1, worktreePath: '/wt', worktreePreserved: false, finalText: `${stage} round ${round}` };
  });
});

describe('runGatedStages loop', () => {
  it('reruns only the loop stages with their first-round input and the failure, keeping text, cost and turns', async () => {
    let tree = 0;
    vi.mocked(ctx.wm.outgoingDiff).mockImplementation(async () => `tree ${calls.length}`);
    h.verify.mockImplementation(async () => verified(++tree > 1));
    const g = await runGatedStages(ctx, pipeline, opts());
    expect(g.loop).toEqual({ rounds: 2, max: 3, stopped: 'verify_pass met' });
    expect(calls.map((c) => c.stage)).toEqual(['planner', 'implementer', 'implementer']);
    expect(calls[2]!.prompt).toContain('implement planner round 1');
    expect(calls[2]!.prompt).toContain('round 2 of a loop');
    expect(calls[2]!.prompt).toContain('boom');
    const implementer = g.outcomes.filter((o) => o.name === 'implementer');
    expect(implementer).toHaveLength(1);
    expect(implementer[0]!.result).toMatchObject({ finalText: 'implementer round 1\nimplementer round 2', costUsd: 2, turns: 4 });
    expect(implementer[0]!.passTurns).toBe(4);
  });

  it('counts earlier rounds against the run budget', async () => {
    h.verify.mockResolvedValue(verified(false));
    const g = await runGatedStages(ctx, pipeline, opts({ maxCostUsd: 3 }));
    expect(g.loop).toEqual({ rounds: 2, max: 3, stopped: 'run budget spent' });
    expect(calls).toHaveLength(3);
  });

  it('names a stage-cap freeze as such, not as the run budget', async () => {
    h.verify.mockResolvedValue(verified(false));
    const capped = [pipeline[0]!, { ...pipeline[1]!, stageCostFraction: 0.01, onStageBudgetExceeded: 'freeze' as const }];
    const g = await runGatedStages(ctx, capped, opts({ maxCostUsd: 50 }));
    expect(g.loop).toEqual({ rounds: 1, max: 3, stopped: 'stage budget cap reached' });
  });

  it('reports the stages after the reviewer that a red first round left out', async () => {
    vi.mocked(ctx.wm.outgoingDiff).mockImplementation(async () => `tree ${calls.length}`);
    h.verify.mockResolvedValue(verified(true)).mockResolvedValueOnce(verified(false));
    const g = await runGatedStages(ctx, [...pipeline, { name: 'reviewer', promptTemplate: 'r' }, { name: 'conformance', promptTemplate: 'c' }], opts());
    expect(calls.map((c) => c.stage)).toEqual(['planner', 'implementer', 'implementer', 'reviewer']);
    expect(g.loop).toEqual({ rounds: 2, max: 3, stopped: 'verify_pass met', notRun: ['conformance'] });
    expect(loopNote(g.loop!)).toBe('loop: 2 of 3 rounds, stopped: verify_pass met; stages that never ran: conformance');
  });

  it('stops after one round when there is no verify command', async () => {
    h.command.mockResolvedValue(undefined);
    const g = await runGatedStages(ctx, pipeline, opts());
    expect(g.loop).toEqual({ rounds: 1, max: 3, stopped: 'no verify command to check verify_pass' });
  });

  it('fills the narrow verify instruction into a simplifier prompt from the gate', async () => {
    h.verify.mockResolvedValue(verified(true));
    // No caller-set variables: only the gate, which runs before the reviewer, can fill it.
    const stages = [pipeline[0]!, { name: 'reviewer', promptTemplate: 'review' }, { name: 'simplifier', promptTemplate: '{{NARROW_VERIFY_INSTRUCTION}}' }];
    await runGatedStages(ctx, stages, opts());
    expect(calls.find((c) => c.stage === 'simplifier')?.prompt).toContain(reviseVerifyInstruction('v'));
  });

  it('never tells a report-only reviewer to fix anything', async () => {
    const reviewed = { until: 'review_clean' as const, max: 2 };
    h.verify.mockResolvedValue(verified(true));
    const g = await runGatedStages(ctx, [pipeline[0]!, { name: 'reviewer', promptTemplate: 'review', loop: reviewed }], opts());
    expect(g.loop?.rounds).toBe(2);
    expect(calls.filter((c) => c.stage === 'reviewer').map((c) => c.prompt)).toEqual(['review', 'review']);
  });
});

describe('runGatedStages skipped stages', () => {
  it('marks the review unavailable when a timed-out reviewer returns instead of throwing', async () => {
    h.verify.mockResolvedValue(verified(true));
    const succeed = h.agent.getMockImplementation()!;
    h.agent.mockImplementation(async (c: unknown, input: StageInput) => {
      const done = await succeed(c, input);
      return input.promptTemplate === 'reviewer' ? { ...done, completed: false, exitReason: 'timeout' } : done;
    });
    // A later reviewer that finishes does not cover for the one that timed out.
    const stages = [['implementer', 'implementer'], ['reviewer', 'reviewer'], ['reviewer', 'second review']].map(([name, promptTemplate]) => ({ name, promptTemplate })) as PipelineStage[];
    const g = await runGatedStages(ctx, stages, opts());
    expect(g.reviewUnavailable).toBe(true);
    expect(deliveryDecision(g, undefined, { untrustedManifestDropped: false, visualProofFailed: false }).draft).toBe(true);
  });

  it.each([
    { failing: 'simplifier', draft: false },
    { failing: 'reviewer', draft: true },
  ])('notes a timed-out $failing in the run summary (draft: $draft)', async ({ failing, draft }) => {
    h.verify.mockResolvedValue(verified(true));
    const succeed = h.agent.getMockImplementation()!;
    h.agent.mockImplementation(async (c: unknown, input: StageInput) => {
      if (input.stageName === failing) throw new StageTimeoutError(`${failing} stage timed out after 30 min`);
      return succeed(c, input);
    });
    const sandbox = { ...ctx.sandbox, exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }), copyIn: async () => undefined };
    const stages = ['implementer', 'simplifier', 'reviewer'].map((name) => ({ name, promptTemplate: name })) as PipelineStage[];
    const g = await runGatedStages({ ...ctx, sandbox } as unknown as RunContext, stages, opts());
    expect(g.skippedStageNotes).toEqual([`${failing} skipped: ${failing} stage timed out after 30 min`]);
    expect(g.reviewUnavailable).toBe(draft);
    expect(deliveryDecision(g, undefined, { untrustedManifestDropped: false, visualProofFailed: false }).draft).toBe(draft);
  });
});
