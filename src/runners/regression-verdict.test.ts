import { describe, it, expect } from 'vitest';
import { forceRegressionVerdict } from './review-render.js';
import { extractReviewVerdict } from './review-prompt.js';
import { collectReviewFacts } from '../approver/facts.js';
import { buildPullRequestReviewComment, pullRequestReviewMarker } from './pr-review.js';
import { reviewBlockingFindings } from './pr-feedback.js';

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
  it('forces BLOCKING for a finding with no regression classification', () => {
    const text = `Verdict: NO BLOCKING FINDINGS\n\n<findings>${JSON.stringify({ findings: [{ severity: 'low', kind: 'correctness', title: 'Unclassified', evidence: 'e' }] })}</findings>`;
    const out = forceRegressionVerdict(text);
    expect(extractReviewVerdict(out)).toBe('blocking');
    expect(out).toContain('finding F1 (Unclassified) has no regression classification');
  });
  it('forces BLOCKING when a malformed sibling makes the block fail validation, and the approver still reads the true flag', () => {
    const findings = [
      { severity: 'medium', kind: 'correctness', title: 'Drops legacy input', evidence: 'e', regression: true },
      { severity: 'low', kind: 'style', title: 'Naming', evidence: 'e', regression: 'true' },
    ];
    const text = `Verdict: NO BLOCKING FINDINGS\n\n<findings>${JSON.stringify({ findings })}</findings>`;
    const out = forceRegressionVerdict(text);
    expect(extractReviewVerdict(out)).toBe('blocking');
    expect(out).toContain('the findings block flags a regression');
    const facts = collectReviewFacts({ reviews: [{ author: 'bot', body: `## Taskcell Review\n\n${text}\n\n${pullRequestReviewMarker('abc1234')}`, submittedAt: '1', state: 'COMMENTED', commitSha: 'abc1234' }] } as never, { reviewAuthors: ['bot'] } as never);
    expect(facts.regression).toBe(true);
  });
  it('forces BLOCKING when the block fails validation with no regression flag', () => {
    const text = `Verdict: NO BLOCKING FINDINGS\n\n<findings>${JSON.stringify({ findings: [{ severity: 'low', kind: 'style', title: 'Naming', evidence: 'e', regression: 'no' }] })}</findings>`;
    expect(forceRegressionVerdict(text)).toContain('the findings block failed validation');
  });
});

describe('a mixed review', () => {
  const findings = [
    { severity: 'high', kind: 'correctness', title: 'Crashes on empty', evidence: 'e1', regression: false },
    { severity: 'medium', kind: 'correctness', title: 'Drops legacy input', evidence: 'e2', regression: true },
    { severity: 'low', kind: 'style', title: 'Naming', evidence: 'e3', regression: false },
  ];
  const body = buildPullRequestReviewComment(`Verdict: BLOCKING\nRisk: low — x\n\n<findings>${JSON.stringify({ findings })}</findings>`, 'abc1234', {});

  it('renders a medium regression under Blocking', () => {
    const blocking = body.slice(body.indexOf('### Blocking'), body.indexOf('### Non-blocking'));
    expect(blocking).toContain('Drops legacy input');
    expect(blocking).toContain('Crashes on empty');
    expect(body.slice(body.indexOf('### Non-blocking'))).not.toContain('**Drops legacy input**');
  });
  it('puts the medium regression in the revision checklist beside the high finding', () => {
    expect(reviewBlockingFindings(body)).toEqual(['[high] Crashes on empty — e1', '[medium] Drops legacy input — e2']);
  });
});
