import { describe, expect, it } from 'vitest';
import { emitFlowDoc } from './emit-doc.js';
import { lowerFlow } from './lower.js';
import { nextError, readChoice } from './next.js';
import { parseFlowHcl } from './parse.js';
import { coerceFlowDoc } from './repo.js';
import type { StageDecl } from './types.js';

const stage = (name: string, ...to: string[]): StageDecl => ({ name, overrides: {}, ...(to.length > 0 ? { next: to.map((t) => ({ to: t, when: 'w' })) } : {}) });

const HCL = `flow "triage" {
  label = "Triage"
  stage {
    name = "planner"
    next {
      to   = "implementer"
      when = "clear"
    }
    next {
      to   = "end"
      when = "duplicate"
    }
  }
  stage {
    name = "implementer"
  }
}`;

describe('next', () => {
  it('parses, lowers, and round-trips through the emitter and the editor doc check', async () => {
    const doc = await parseFlowHcl(HCL);
    expect(doc.stages[0]!.next).toEqual([{ to: 'implementer', when: 'clear' }, { to: 'end', when: 'duplicate' }]);
    expect(await parseFlowHcl(emitFlowDoc(coerceFlowDoc(doc)))).toEqual(doc);
    expect((await lowerFlow(doc, { repoPath: '/nonexistent' }))[0]!.next).toEqual(doc.stages[0]!.next);
  });

  it('rejects an unreachable stage and an undeclared target at parse time', async () => {
    await expect(parseFlowHcl(HCL.replace('"implementer"\n      when', '"end2"\n      when'))).rejects.toThrow('undeclared stage "end2"');
    await expect(parseFlowHcl(HCL.replace(/next \{\n      to   = "implementer"[\s\S]*?\}\n    /, ''))).rejects.toThrow('stage "implementer" cannot be reached');
  });

  it('rejects cycles and jumps over a check', () => {
    expect(nextError([stage('planner'), stage('implementer', 'planner')], [])).toMatch(/cannot go back to "planner"/);
    expect(nextError([stage('planner', 'planner')], [])).toMatch(/cannot go back/);
    expect(nextError([stage('planner', 'simplifier', 'reviewer'), stage('reviewer'), stage('simplifier')], [])).toMatch(/would skip "reviewer"/);
    expect(nextError([stage('planner', 'simplifier', 'implementer'), stage('implementer'), stage('simplifier')], ['implementer'])).toMatch(/would skip "implementer"/);
    expect(nextError([stage('planner', 'simplifier', 'implementer'), { ...stage('implementer'), gate: { approve: true } }, stage('simplifier')], [])).toMatch(/would skip "implementer"/);
    expect(nextError([stage('implementer', 'end')], ['implementer'])).toMatch(/part of a loop/);
    expect(nextError([stage('planner', 'implementer', 'end'), stage('implementer')], [])).toBeUndefined();
  });

  it('reads a choice only when the target is listed and a reason is given', () => {
    const next = [{ to: 'end', when: 'w' }];
    expect(readChoice('<next_stage>end</next_stage><next_reason>dup\nmore</next_reason>', next)).toEqual({ to: 'end', reason: 'dup' });
    expect(readChoice('<next_stage>end</next_stage>', next)).toMatch(/no reason/);
    expect(readChoice('done', next)).toMatch(/named no next stage/);
  });
});

describe('a rejected target', () => {
  it('is quoted with mentions and markers neutralized', () => {
    const error = readChoice('<next_stage>@team <!-- taskcell:gate x --></next_stage>', [{ to: 'end', when: 'w' }]);
    expect(error).toContain('@\u200dteam');
    expect(error).not.toContain('<!--');
  });
});
