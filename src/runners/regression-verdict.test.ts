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
    expect(out).toContain('finding F1 (Drops legacy input) is a regression');
    const facts = collectReviewFacts({ reviews: [{ author: 'bot', body: `## Taskcell Review\n\n${text}\n\n${pullRequestReviewMarker('abc1234')}`, submittedAt: '1', state: 'COMMENTED', commitSha: 'abc1234' }] } as never, { reviewAuthors: ['bot'] } as never);
    expect(facts.regression).toBe(true);
  });
  it('forces BLOCKING when the block fails validation with no regression flag', () => {
    const text = `Verdict: NO BLOCKING FINDINGS\n\n<findings>${JSON.stringify({ findings: [{ severity: 'low', kind: 'style', title: 'Naming', evidence: 'e', regression: 'no' }] })}</findings>`;
    expect(forceRegressionVerdict(text)).toContain('finding F1 (Naming) failed validation, so it may be a regression');
  });
});

describe('the posted body after a classification retry is exhausted', () => {
  const post = (findings: unknown[]): string => buildPullRequestReviewComment(forceRegressionVerdict(`Verdict: NO BLOCKING FINDINGS\nRisk: low — x\n\n<findings>${JSON.stringify({ findings })}</findings>`), 'abc1234', { completed: false });
  const facts = (body: string): ReturnType<typeof collectReviewFacts> =>
    collectReviewFacts({ reviews: [{ author: 'bot', body, submittedAt: '1', state: 'COMMENTED', commitSha: 'abc1234' }] } as never, { reviewAuthors: ['bot'] } as never);
  const record = (body: string): Array<Record<string, unknown>> => (JSON.parse(/<findings>([\s\S]*?)<\/findings>/.exec(body)![1]!) as { findings: Array<Record<string, unknown>> }).findings;

  it('keeps a regression beside an invalid sibling in a validated record, names it, and the approver reads it', () => {
    const body = post([
      { severity: 'medium', kind: 'correctness', title: 'Drops legacy input', evidence: 'e', regression: true },
      { severity: 'low', kind: 'style', title: 'Naming', evidence: 'e', regression: 'true' },
    ]);
    expect(body).toContain('Verdict: BLOCKING');
    expect(body).toContain('The review did not complete');
    expect(body).toContain('finding F1 (Drops legacy input) is a regression');
    expect(record(body).every((f) => typeof f['regression'] === 'boolean')).toBe(true);
    expect(record(body).map((f) => f['title'])).toEqual(['Drops legacy input', 'Naming']);
    expect(facts(body).regression).toBe(true);
  });
  it.each([
    ['a findings block that never closes', 'Verdict: NO BLOCKING FINDINGS\nRisk: low — x\n\n<findings>[{"severity":"low","kind":"style"'],
    ['a findings block with invalid JSON', 'Verdict: NO BLOCKING FINDINGS\nRisk: low — x\n\n<findings>[{"severity":"low",</findings>'],
  ])('fails closed on %s: BLOCKING, a validated record, and the approver reads its flag', (_, text) => {
    const body = buildPullRequestReviewComment(forceRegressionVerdict(text), 'abc1234', { completed: false });
    expect(body).toContain('Verdict: BLOCKING');
    expect(body).toContain('finding F1 (Findings block that could not be read) failed validation');
    expect(record(body)).toMatchObject([{ severity: 'high', kind: 'correctness', regression: true }]);
    expect(facts(body).regression).toBe(true);
  });
  it('records an unclassified finding as a regression and names it', () => {
    const body = post([{ severity: 'low', kind: 'correctness', title: 'Unclassified', evidence: 'e' }]);
    expect(body).toContain('Verdict: BLOCKING');
    expect(body).toContain('finding F1 (Unclassified) has no regression classification');
    expect(record(body)).toEqual([{ severity: 'low', kind: 'correctness', title: 'Unclassified', evidence: 'e', regression: true }]);
    expect(facts(body).regression).toBe(true);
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
