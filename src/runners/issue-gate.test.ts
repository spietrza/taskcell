import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderLimitError } from '../core/errors.js';
import type { RunContext, StageInput } from '../core/taskcell.js';
import type { PipelineStage, StageOutcome } from '../pipeline/pipeline.js';
import type { RepairGateOptions, GateResult } from '../pipeline/repair-gate.js';
import type { GateOutcome, GatedStagesOptions } from './issue-gate.js';

// The stage runner and the repair loop are scripted; the gate/review rules under test are issue-gate's own.
const h = vi.hoisted(() => ({
  staged: vi.fn(),
  review: vi.fn(),
  repair: vi.fn(),
  verify: vi.fn(),
  agent: vi.fn(),
}));
vi.mock('../core/taskcell.js', async (orig) => ({
  ...(await orig<typeof import('../core/taskcell.js')>()),
  runAgent: h.agent,
}));
vi.mock('../pipeline/verify.js', async (orig) => ({
  ...(await orig<typeof import('../pipeline/verify.js')>()),
  resolveVerifyCommand: vi.fn(async () => 'true'),
  runVerification: h.verify,
}));
vi.mock('../pipeline/pipeline.js', async (orig) => ({
  ...(await orig<typeof import('../pipeline/pipeline.js')>()),
  runBudgetedStages: h.staged,
  reviewFinalDiff: h.review,
  sandboxComplete: vi.fn(),
}));
vi.mock('../pipeline/repair-gate.js', async (orig) => ({
  ...(await orig<typeof import('../pipeline/repair-gate.js')>()),
  repairUntilGreen: h.repair,
}));

const { runGatedStages, deliveryDecision } = await import('./issue-gate.js');

const result = (finalText: string, extra: object = {}): StageOutcome['result'] => ({
  taskId: 't', completed: true, exitReason: 'completed', turns: 1, worktreePath: '/wt', worktreePreserved: false, finalText, ...extra,
});
const implementer = (): StageOutcome => ({ name: 'implementer', result: result('done <promise>COMPLETE</promise>', { sessionId: 's' }) });
const reviewer = (text: string): StageOutcome => ({ name: 'reviewer', result: result(text) });
const BLOCKING = '<findings>{"findings":[{"severity":"high","kind":"correctness","title":"t","evidence":"e"}]}</findings>';

const ctx = {
  worktreePath: '/wt',
  baseBranch: 'main',
  wm: { diff: vi.fn(async () => ''), outgoingDiff: vi.fn(async () => 'tree') },
  sandbox: {},
} as unknown as RunContext;
const reviewerStage = { name: 'reviewer' } as PipelineStage;
const pipeline = [{ name: 'implementer' }, reviewerStage] as PipelineStage[];

const opts = (deps: object = {}): GatedStagesOptions => ({
  task: { id: 'g/p#1', title: 't', description: '', labels: [], children: [], comments: [] },
  runTaskId: 'g/p#1',
  deps: { repoPath: '/nonexistent', ...deps } as GatedStagesOptions['deps'],
  agents: { agent: { name: 'claude' } } as GatedStagesOptions['agents'],
  credentials: { keyEnvNames: [], secretValues: () => [] } as unknown as GatedStagesOptions['credentials'],
  manifest: undefined,
  variables: {},
  verifyOpts: { cmd: 'true' },
  onEvent: () => undefined,
  lessonIds: new Set(),
  onOutcomes: () => undefined,
});

/** Stages run with the reviewer; the pre-review gate callback is invoked with the implementer's outcomes. */
const stagesWith = (final: StageOutcome[]): void => {
  h.staged.mockImplementation(async (_c: unknown, _p: unknown, o: { gateBeforeReview: (outs: StageOutcome[]) => Promise<unknown> }) => {
    await o.gateBeforeReview([implementer()]);
    return { status: 'done', outcomes: final };
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  h.verify.mockResolvedValue({ command: 'true', exitCode: 0, passed: true, sha256: '', outputTail: '' });
  h.review.mockResolvedValue({ result: result('re-reviewed'), agent: { name: 'claude' }, fellBack: false });
});

describe('runGatedStages', () => {
  it('spends one shared repair cap across the pre-review gate and the final-tree gate', async () => {
    stagesWith([implementer(), reviewer('ok')]);
    const caps: number[] = [];
    h.repair.mockImplementation(async (_c: unknown, o: RepairGateOptions<GateResult>) => {
      caps.push(o.maxIterations);
      return { passed: true, iterations: caps.length === 1 ? 2 : 0, last: { pass: true, feedback: '' } };
    });
    // The tree moved after the first gate, so the final-tree gate runs with what is left of the cap.
    vi.mocked(ctx.wm.outgoingDiff).mockResolvedValueOnce('first').mockResolvedValueOnce('first').mockResolvedValue('moved');
    await runGatedStages(ctx, pipeline, opts({ maxRepairIterations: 3 }));
    expect(caps).toEqual([3, 1]);
  });

  it('re-reviews the final diff only when a repair ran after the reviewer', async () => {
    stagesWith([implementer(), reviewer('ok')]);
    h.repair.mockResolvedValue({ passed: true, iterations: 0, last: { pass: true, feedback: '' } });
    const none = await runGatedStages(ctx, pipeline, opts());
    expect(h.review).not.toHaveBeenCalled();
    expect(none.outcomes.filter((o) => o.name === 'reviewer')).toHaveLength(1);

    // A review-findings repair round (#673) resumed the implementer: the verdict is stale (#665).
    stagesWith([implementer(), reviewer(BLOCKING)]);
    h.repair.mockResolvedValue({ passed: true, iterations: 1, last: { pass: true, feedback: '' } });
    const g = await runGatedStages(ctx, pipeline, opts());
    expect(h.review).toHaveBeenCalledTimes(1);
    expect(g.outcomes.filter((o) => o.name === 'reviewer').map((o) => o.result.finalText)).toEqual([BLOCKING, 're-reviewed']);
    expect(g.reviewUnavailable).toBe(false);
  });

  it('repairs the first reviewer\'s blocking findings when a second reviewer is clean', async () => {
    stagesWith([implementer(), reviewer(BLOCKING), reviewer('No blocking issues.')]);
    const feedback: string[] = [];
    h.repair.mockImplementation(async (_c: unknown, o: RepairGateOptions<GateResult>) => {
      const first = await o.gate();
      feedback.push(first.feedback);
      return { passed: true, iterations: first.pass ? 0 : 1, last: { pass: true, feedback: '' } };
    });
    const g = await runGatedStages(ctx, [...pipeline, reviewerStage], opts());
    // The pre-review gate is green; the review-findings repair hands over the first reviewer's finding.
    expect(feedback).toEqual(['', expect.stringContaining('An independent reviewer')]);
    expect(h.review).toHaveBeenCalledTimes(1);
    expect(g.outcomes.at(-1)?.result.finalText).toBe('re-reviewed');
  });

  it('gives the first repair of a resumed run the replayed implementer\'s prompt and skills', async () => {
    const stages = [{ name: 'implementer', promptTemplate: 'IMPLEMENT', prompt: 'Mind the migrations.', skills: ['db'] }, reviewerStage] as PipelineStage[];
    stagesWith([implementer(), reviewer('ok')]);
    const fresh: RepairGateOptions<GateResult>['fresh'][] = [];
    h.repair.mockImplementation(async (_c: unknown, o: RepairGateOptions<GateResult>) => {
      fresh.push(o.fresh);
      return { passed: true, iterations: 0, last: { pass: true, feedback: '' } };
    });
    await runGatedStages(ctx, stages, { ...opts(), resume: { outcomes: [implementer()], from: 1 } as GatedStagesOptions['resume'] });
    expect(fresh[0]?.promptTemplate).toBe('IMPLEMENT\n\n{{STAGE_EXTRAS}}');
    expect(fresh[0]?.variables?.STAGE_EXTRAS).toContain('MUST load and follow each of them (in addition to any others that apply): db.');
    expect(fresh[0]?.variables?.STAGE_EXTRAS).toContain('<stage_instructions>\nMind the migrations.\n</stage_instructions>');
  });

  describe('flow loop', () => {
    const looped = [
      { name: 'implementer', promptTemplate: 'p', loop: { until: 'review_clean', max: 3 } },
      { name: 'reviewer', promptTemplate: 'r', loop: { until: 'review_clean', max: 3 } },
    ] as PipelineStage[];
    // Each round leaves a fresh reviewer outcome with the next scripted verdict.
    const verdicts = (...texts: string[]): void => {
      h.repair.mockResolvedValue({ passed: true, iterations: 0, last: { pass: true, feedback: '' } });
      const queue = [...texts];
      h.staged.mockImplementation(async (_c: unknown, _p: unknown, o: { gateBeforeReview: (outs: StageOutcome[]) => Promise<unknown> }) => {
        await o.gateBeforeReview([implementer()]);
        return { status: 'completed', outcomes: [implementer(), reviewer(queue.shift() ?? '')] };
      });
    };

    it('stops once the condition holds', async () => {
      verdicts('unsure', 'No blocking issues.');
      const g = await runGatedStages(ctx, looped, opts());
      expect(h.staged).toHaveBeenCalledTimes(2);
      expect(g.loop).toEqual({ rounds: 2, max: 3, stopped: 'review_clean met' });
    });

    it('stops at max when the condition never holds', async () => {
      verdicts('unsure', 'unsure', 'unsure', 'No blocking issues.');
      const g = await runGatedStages(ctx, looped, opts());
      expect(h.staged).toHaveBeenCalledTimes(3);
      expect(g.loop).toEqual({ rounds: 3, max: 3, stopped: 'max rounds reached without review_clean' });
    });

    it('stops when a looped stage has no turns left', async () => {
      verdicts('unsure');
      const g = await runGatedStages(ctx, looped.map((s) => ({ ...s, maxTurns: 0 })), opts());
      expect(h.staged).toHaveBeenCalledTimes(1);
      expect(g.loop?.stopped).toBe('turn limit reached');
    });
  });

  describe('verify scheduling', () => {
    // Drives the gate callback the repair loop receives: the scripted loop calls it once per entry in `rounds`.
    const driveGate = async (rounds: Array<{ tree: string; done?: boolean }>): Promise<{ results: GateResult[]; g: GateOutcome }> => {
      const results: GateResult[] = [];
      stagesWith([implementer(), reviewer('ok')]);
      h.repair.mockImplementation(async (_c: unknown, o: RepairGateOptions<GateResult>) => {
        for (const r of rounds) {
          vi.mocked(ctx.wm.outgoingDiff).mockResolvedValue(r.tree);
          results.push(await o.gate());
        }
        return { passed: true, iterations: 0, last: { pass: true, feedback: '' } };
      });
      const g = await runGatedStages(ctx, pipeline, opts());
      return { results, g };
    };

    it('skips verify when a cheap check fails and says so in the feedback', async () => {
      const bad = { ...implementer(), result: { ...implementer().result, completed: false } };
      stagesWith([bad]);
      let res: GateResult | undefined;
      let verifyCallsInGate = -1;
      h.repair.mockImplementation(async (_c: unknown, o: RepairGateOptions<GateResult>) => {
        res = await o.gate();
        verifyCallsInGate = h.verify.mock.calls.length;
        return { passed: false, iterations: 0, last: res };
      });
      h.staged.mockImplementation(async (_c: unknown, _p: unknown, o: { gateBeforeReview: (outs: StageOutcome[]) => Promise<unknown> }) => {
        await o.gateBeforeReview([bad]);
        return { status: 'done', outcomes: [bad] };
      });
      const g = await runGatedStages(ctx, pipeline, opts());
      expect(res?.pass).toBe(false);
      expect(verifyCallsInGate).toBe(0);
      expect(g.verifySkippedRounds).toBe(1);
      expect(res?.feedback).toContain('did not run this round');
      // Only the delivery-time verify ran.
      expect(h.verify).toHaveBeenCalledTimes(1);
    });

    it('reuses the verify result for an identical diff and re-runs for a changed one', async () => {
      const first = await driveGate([{ tree: 'a' }, { tree: 'a' }]);
      // Round 2 and the delivery check both reuse round 1's result.
      expect(first.g.verifyReusedRounds).toBe(2);
      // One in the gate (reused for round 2) — the delivered tree 'a' matches it.
      expect(h.verify).toHaveBeenCalledTimes(1);
      h.verify.mockClear();
      await driveGate([{ tree: 'a' }, { tree: 'b' }]);
      expect(h.verify).toHaveBeenCalledTimes(2);
    });

    it('verifies the exact delivered tree when the last gate ran on another one', async () => {
      stagesWith([implementer(), reviewer('ok')]);
      h.repair.mockImplementation(async (_c: unknown, o: RepairGateOptions<GateResult>) => {
        vi.mocked(ctx.wm.outgoingDiff).mockResolvedValue('gated');
        await o.gate();
        vi.mocked(ctx.wm.outgoingDiff).mockResolvedValue('delivered');
        return { passed: true, iterations: 0, last: { pass: true, feedback: '' } };
      });
      h.verify.mockResolvedValueOnce({ command: 'true', exitCode: 0, passed: true, sha256: '', outputTail: '' })
        .mockResolvedValueOnce({ command: 'true', exitCode: 1, passed: false, sha256: '', outputTail: '' });
      const g = await runGatedStages(ctx, pipeline, opts());
      expect(h.verify).toHaveBeenCalledTimes(2);
      expect(g.verification?.passed).toBe(false);
      expect(g.gatePassed).toBe(false);
    });
  });

  it('records an unavailable review when the re-review fails', async () => {
    stagesWith([implementer(), reviewer(BLOCKING)]);
    h.repair.mockResolvedValue({ passed: true, iterations: 1, last: { pass: true, feedback: '' } });
    h.review.mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const g = await runGatedStages(ctx, pipeline, opts());
    expect(g.reviewUnavailable).toBe(true);
    expect(g.outcomes.at(-1)?.result.exitReason).toBe('incomplete');
  });

  it('keeps the review unavailable when the re-review is incomplete', async () => {
    stagesWith([implementer(), reviewer(BLOCKING)]);
    h.repair.mockResolvedValue({ passed: true, iterations: 1, last: { pass: true, feedback: '' } });
    h.review.mockResolvedValue({ result: result('half', { completed: false, exitReason: 'timeout' }), agent: { name: 'claude' }, fellBack: false });
    const g = await runGatedStages(ctx, pipeline, opts());
    expect(g.reviewUnavailable).toBe(true);
  });

  describe('re-review on a provider limit', () => {
    const limit = (): Error => new ProviderLimitError('You have hit your usage limit (API Error: 429)');
    const run = async (): Promise<GateOutcome> => {
      const { reviewFinalDiff } = await vi.importActual<typeof import('../pipeline/pipeline.js')>('../pipeline/pipeline.js');
      h.review.mockImplementation(reviewFinalDiff);
      stagesWith([implementer(), reviewer(BLOCKING)]);
      h.repair.mockResolvedValue({ passed: true, iterations: 1, last: { pass: true, feedback: '' } });
      const stage = {
        name: 'reviewer', promptTemplate: 'review', provider: { name: 'codex' }, model: 'gpt-5',
        fallback: { provider: { name: 'claude-code' }, model: 'opus' },
      } as unknown as PipelineStage;
      const logged = { ...ctx, log: { warn: vi.fn(), info: vi.fn() } } as unknown as RunContext;
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      return runGatedStages(logged, [{ name: 'implementer' } as PipelineStage, stage], opts());
    };
    const delivery = (g: GateOutcome): ReturnType<typeof deliveryDecision> =>
      // The scripted repair loop never runs the gate, which is what names the verify command.
      deliveryDecision({ ...g, verifyCmd: 'true' }, undefined, { untrustedManifestDropped: false, visualProofFailed: false });

    it('publishes the fallback verdict, not a draft', async () => {
      h.agent.mockRejectedValueOnce(limit()).mockResolvedValueOnce(result('No blocking issues.'));
      const g = await run();
      expect(h.agent.mock.calls.map((c) => [(c[1] as StageInput).agent.name, (c[1] as StageInput).model])).toEqual([['codex', 'gpt-5'], ['claude-code', 'opus']]);
      expect(g.reviewUnavailable).toBe(false);
      expect(g.outcomes.at(-1)).toMatchObject({ providerName: 'claude-code', model: 'opus', primaryFailed: 'codex', result: { finalText: 'No blocking issues.' } });
      expect(delivery(g).draft).toBe(false);
    });

    it('stays an incomplete draft when the fallback is limited too', async () => {
      h.agent.mockRejectedValue(limit());
      const g = await run();
      expect(h.agent).toHaveBeenCalledTimes(2);
      expect(g.reviewUnavailable).toBe(true);
      expect(g.outcomes.at(-1)?.result.exitReason).toBe('incomplete');
      expect(delivery(g).draft).toBe(true);
    });
  });
});

const outcome = (over: Partial<GateOutcome> = {}): GateOutcome => ({
  outcomes: [], gatePassed: true, implementerDone: true, verifyCmd: 'true', gateDiff: '', reviewerSkipped: false,
  reviewUnavailable: false, weakened: [], verifySkippedRounds: 0, verifyReusedRounds: 0, verifyStepNotes: [], skippedStageNotes: [], budgetSpentBeforeReview: false, frozenBeforeReview: false, reviewRepairSkippedForBudget: false, ...over,
});
const stillBlocking = [{ name: 'reviewer', result: { completed: true, finalText: '- [high] src/a.ts:3 loses data' } }] as unknown as GateOutcome['outcomes'];
const decide = (g: GateOutcome, o: Partial<{ untrustedManifestDropped: boolean; visualProofFailed: boolean; blockedHandoff: boolean }> = {}): ReturnType<typeof deliveryDecision> =>
  deliveryDecision(g, undefined, { untrustedManifestDropped: false, visualProofFailed: false, ...o });

describe('deliveryDecision', () => {
  it('delivers a green gate as ready for review', () => {
    expect(decide(outcome())).toMatchObject({ partial: false, draft: false });
  });

  it.each<[string, Partial<GateOutcome>, Partial<{ untrustedManifestDropped: boolean }>]>([
    ['red gate', { gatePassed: false }, {}],
    ['review findings left unrepaired', { reviewRepairSkippedForBudget: true }, {}],
    ['untrusted manifest', {}, { untrustedManifestDropped: true }],
  ])('is partial and a draft: %s', (_n, g, o) => {
    expect(decide(outcome(g), o)).toMatchObject({ partial: true, draft: true });
  });

  it.each<[string, Partial<GateOutcome>, Partial<{ visualProofFailed: boolean; blockedHandoff: boolean }>]>([
    ['no verify command', { verifyCmd: undefined as unknown as string }, {}],
    ['failed visual proof', {}, { visualProofFailed: true }],
    ['unavailable re-review', { reviewUnavailable: true }, {}],
    ['budget spent before review', { budgetSpentBeforeReview: true }, {}],
    ['frozen before review', { frozenBeforeReview: true }, {}],
  ])('is a draft but not partial: %s', (_n, g, o) => {
    expect(decide(outcome(g), o)).toMatchObject({ partial: false, draft: true });
  });

  it('drafts a still-blocking review only for a factory-authored PR (the revise hand-off)', () => {
    expect(decide(outcome({ outcomes: stillBlocking }), { blockedHandoff: true })).toMatchObject({ partial: false, draft: 'factory' });
  });

  it('keeps a still-blocking review ready for review when the host has no revise hand-off (GitLab, white-label)', () => {
    expect(decide(outcome({ outcomes: stillBlocking }))).toMatchObject({ partial: false, draft: false });
  });
});
