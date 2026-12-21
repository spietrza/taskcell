import { describe, it, expect } from 'vitest';
import { forceRegressionVerdict } from './review-render.js';
import { extractReviewVerdict } from './review-prompt.js';
import { collectReviewFacts } from '../approver/facts.js';
import { buildPullRequestReviewComment } from './pr-review.js';

const reply = (verdict: string, regression: boolean): string =>
  `Verdict: ${verdict}\nRisk: low — x\n\n<findings>${JSON.stringify({ findings: [{ severity: 'medium', kind: 'correctness', title: 'Drops legacy input', evidence: 'e', regression }] })}</findings>`;

describe('forceRegressionVerdict', () => {
  it('forces BLOCKING for a medium regression and names the finding', () => {
    const out = forceRegressionVerdict(reply('NO BLOCKING FINDINGS', true));
    expect(extractReviewVerdict(out)).toBe('blocking');
    expect(out).toContain('finding F1 (Drops legacy input)');
  });
  it('does not force a finding flagged as no regression (a stated intended removal)', () => {
    const text = reply('NO BLOCKING FINDINGS', false);
    expect(forceRegressionVerdict(text)).toBe(text);
  });
  it('the posted comment is BLOCKING and carries the approver regression fact', () => {
    const body = buildPullRequestReviewComment(forceRegressionVerdict(reply('NO BLOCKING FINDINGS', true)), 'abc1234', {});
    expect(body).toContain('Verdict: BLOCKING');
    const facts = collectReviewFacts({ reviews: [{ author: 'bot', body, submittedAt: '1', state: 'COMMENTED', commitSha: 'abc1234' }] } as never, { reviewAuthors: ['bot'] } as never);
    expect(facts.regression).toBe(true);
  });
});
