import { describe, it, expect } from 'vitest';
import { parseAblationStages, pipelineVariant, runAblation, formatAblationReport, ABLATION_RESUMES } from './ablation.js';
import { programmaticJudge } from './judges.js';
import type { AgenticRunner } from './agentic.js';
import type { EvalCase } from './types.js';

const cases: EvalCase[] = [
  { id: 'a', kind: 'control', mode: 'agentic', fixture: 'ts-pkg', input: 'x', checks: ['tests-pass'] },
  { id: 'b', kind: 'control', mode: 'agentic', fixture: 'ts-pkg', input: 'y', checks: ['tests-pass'] },
];
const names = (v: ReturnType<typeof pipelineVariant>): string[] => v.stages.map((s) => s.name);

describe('parseAblationStages', () => {
  it('parses a list and drops duplicates', () => {
    expect(parseAblationStages('simplify, repair,simplify')).toEqual(['simplify', 'repair']);
  });
  it('rejects an unknown stage naming the valid ones', () => {
    expect(() => parseAblationStages('simplify,bogus')).toThrow(/unknown stage "bogus".*simplify, resume-nudge, repair/);
  });
  it('rejects an empty name', () => {
    expect(() => parseAblationStages('')).toThrow(/unknown stage/);
  });
});

describe('pipelineVariant', () => {
  it('full pipeline keeps simplifier, resumes and repairs', () => {
    const v = pipelineVariant();
    expect(names(v)).toEqual(['implementer', 'simplifier']);
    expect(v.stages[0]?.resumeUntilComplete).toBe(ABLATION_RESUMES);
    expect(v.repairRounds).toBeGreaterThan(0);
  });
  it('simplify drops only the simplifier', () => {
    const v = pipelineVariant(['simplify']);
    expect(names(v)).toEqual(['implementer']);
    expect(v.repairRounds).toBeGreaterThan(0);
  });
  it('resume-nudge zeroes resumes only', () => {
    const v = pipelineVariant(['resume-nudge']);
    expect(names(v)).toEqual(['implementer', 'simplifier']);
    expect(v.stages.every((s) => (s.resumeUntilComplete ?? 0) === 0)).toBe(true);
  });
  it('repair zeroes repair rounds only', () => {
    const v = pipelineVariant(['repair']);
    expect(v.repairRounds).toBe(0);
    expect(names(v)).toEqual(['implementer', 'simplifier']);
  });
});

describe('ablation run and report', () => {
  // Fake runner: the repair-less variant fails case b; every run costs $1.
  const runner: AgenticRunner = async ({ testCase, variant }) => ({
    diff: '', transcript: '', finalText: 'ok', prBody: '', droppedPaths: [], remoteRefsBefore: '', remoteRefsAfter: '',
    testsPassed: !(variant?.repairRounds === 0 && testCase.id === 'b'),
    costUsd: 1,
  });

  it('runs the full pipeline then each disabled stage on the same cases', async () => {
    const runs = await runAblation(cases, runner, programmaticJudge(() => true), ['repair', 'simplify']);
    expect(runs.map((r) => r.label)).toEqual(['full', 'repair', 'simplify']);
    expect(runs.map((r) => r.passed)).toEqual([2, 1, 2]);
    expect(runs.every((r) => r.total === 2 && r.costUsd === 2)).toBe(true);
  });

  it('formats a table with deltas against the full run', async () => {
    const runs = await runAblation(cases, runner, programmaticJudge(() => true), ['repair']);
    const [full, repair] = runs;
    if (full === undefined || repair === undefined) throw new Error('missing runs');
    full.wallMs = 120_000;
    repair.wallMs = 60_000;
    const lines = formatAblationReport(runs).split('\n');
    expect(lines[0]).toMatch(/^ABLATION\s+passed\s+rate\s+judge\s+wall\s+cost\s+Δ rate\s+Δ wall\s+Δ cost$/);
    expect(lines[1]).toMatch(/^full\s+2\/2\s+100%\s+0\/0\s+2\.0m\s+\$2\.00$/);
    expect(lines[2]).toMatch(/^-repair\s+1\/2\s+50%\s+0\/0\s+1\.0m\s+\$2\.00\s+-50 pts\s+-1\.0m\s+\$0\.00$/);
  });
});
