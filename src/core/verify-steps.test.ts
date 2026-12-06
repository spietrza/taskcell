import { describe, expect, it } from 'vitest';
import { renderStepSummary } from './step-summary.js';
import { formatVerifyStepStats, verifyStepReport } from './stats.js';
import { formatVerifyStepsLine, medianVerifySteps, parseVerifySteps, sanitizeVerifySteps, verifyStepsNote } from './verify-steps.js';

describe('verify steps', () => {
  it('keeps only plain step names, at most 16 (keys are agent-controlled and published unredacted)', () => {
    const bad = { 'a\nb': 1, '\u001b[31mred': 2, ['ghp_' + 'x'.repeat(36)]: 3, 'Install': 4, '': 5, ['x'.repeat(33)]: 6 };
    expect(sanitizeVerifySteps({ ...bad, install: 10, 'desktop:test': 20 })).toEqual({ install: 10, 'desktop:test': 20 });
    expect(sanitizeVerifySteps(bad)).toBeUndefined();
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`s${i}`, i]));
    expect(Object.keys(sanitizeVerifySteps(many) ?? {})).toHaveLength(16);
    expect(parseVerifySteps(`taskcell-verify-steps {"lint":1,"a b":2}`)).toEqual({ lint: 1 });
  });

  it('round-trips the marker line, taking the last one and ignoring malformed ones', () => {
    const line = formatVerifyStepsLine({ install: 1500, typecheck: 40100 });
    expect(parseVerifySteps(`noise\n${line}\n`)).toEqual({ install: 1500, typecheck: 40100 });
    expect(parseVerifySteps(`${line}\n${formatVerifyStepsLine({ test: 5 })}`)).toEqual({ test: 5 });
    expect(parseVerifySteps('taskcell-verify-steps {oops')).toBeUndefined();
    expect(parseVerifySteps('nothing here')).toBeUndefined();
  });

  it('shows the per-round step times in the run summary', () => {
    const md = renderStepSummary({ taskId: 't', flow: 'f', provider: 'p', outcomes: [], exit: 'completed', notes: [verifyStepsNote(1, { install: 12300, lint: 2000 })] });
    expect(md).toContain('- Note: verify round 1 steps: install 12.3s · lint 2.0s');
  });

  it('takes the median per step', () => {
    expect(medianVerifySteps([{ test: 10 }, { test: 30, lint: 4 }, { test: 20 }])).toEqual([
      { step: 'test', medianMs: 20, rounds: 3 },
      { step: 'lint', medianMs: 4, rounds: 1 },
    ]);
    expect(medianVerifySteps([{ test: 10 }, { test: 30 }])[0]?.medianMs).toBe(20);
  });

  it('prints VERIFY STEPS in taskcell stats from recorded verify lines', () => {
    const text = [
      JSON.stringify({ evt: 'verify', taskId: 'a', passed: true, stepMs: { install: 10000, test: 60000 } }),
      JSON.stringify({ evt: 'verify', taskId: 'b', passed: false, stepMs: { install: 30000, test: 20000 } }),
      JSON.stringify({ evt: 'verify', taskId: 'c', passed: true }),
    ].join('\n');
    const out = formatVerifyStepStats(verifyStepReport(text));
    expect(out).toContain('VERIFY STEPS');
    expect(out).toMatch(/install\s+2\s+20\.0s/);
    expect(out).toMatch(/test\s+2\s+40\.0s/);
    expect(formatVerifyStepStats(verifyStepReport(''))).toBe('');
  });
});
