import { describe, it, expect } from 'vitest';
import { commentDecision } from './publish.js';

describe('approver comment', () => {
  it('renders an alert, reasons and collapsed signals', async () => {
    const bodies: string[] = [];
    const gh = async (args: string[]): Promise<string> => {
      if (args[0] === 'pr' && args[1] === 'comment') bodies.push(args[args.indexOf('--body') + 1]!);
      return JSON.stringify({ comments: [] });
    };
    const decision = { verdict: 'ESCALATE', rulesFired: ['path:irreversible'], auditSample: { p: 0, hit: false } } as never;
    const record = { mode: 'shadow', headSha: 'abc', policyHash: 'ph', signals: { files: 1, lines: 2, testFilesDeleted: 0, testCasesDelta: 0, exportsRemoved: 0, newDependency: false } } as never;
    await commentDecision(gh, 'o/r', 1, decision, record);
    expect(bodies[0]).toMatchSnapshot();
  });
});
