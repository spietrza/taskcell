import { describe, it, expect, vi } from 'vitest';
import { runReviewPasses } from './review-passes.js';

const GOOD = { text: 'Verdict: NO BLOCKING FINDINGS\nNo blocking findings.', completed: true };

describe('runReviewPasses', () => {
  it('returns the first pass when usable, without a retry', async () => {
    const review = vi.fn(async () => GOOD);
    expect(await runReviewPasses(review, 'd', () => {}, 'x')).toEqual({ kind: 'usable', outcome: GOOD });
    expect(review).toHaveBeenCalledTimes(1);
  });

  it('retries once and returns the retry when usable', async () => {
    const review = vi.fn(async (o: { isRetry: boolean }) => (o.isRetry ? GOOD : { text: 'partial', completed: false }));
    const lines: string[] = [];
    expect((await runReviewPasses(review, 'd', (l) => lines.push(l), 'x')).kind).toBe('usable');
    expect(review).toHaveBeenNthCalledWith(2, { isRetry: true });
    expect(lines).toContain('x: incomplete -> retry (verdict first, larger budget)');
  });

  it('reports the reason and detail when both passes lack a verdict', async () => {
    const review = vi.fn(async () => ({ text: '', completed: false, turns: 2, model: 'm' }));
    const result = await runReviewPasses(review, 'a\nb', () => {}, 'x');
    expect(review).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ kind: 'incomplete', reason: 'empty-result' });
    if (result.kind === 'incomplete') expect(result.detail).toBe('Diff: 2 lines; last pass produced 0 characters of output. Model: m.');
  });

  it('retries a pass whose findings leave a regression unclassified, and keeps pass 1 when the retry does too', async () => {
    const unclassified = { text: `Verdict: NO BLOCKING FINDINGS\n<findings>[{"severity":"low","kind":"style","title":"t","evidence":"e"}]</findings>`, completed: true };
    const classified = { text: unclassified.text.replace('"e"}', '"e","regression":false}'), completed: true };
    const fixes = vi.fn(async (o: { isRetry: boolean }) => (o.isRetry ? classified : unclassified));
    expect(await runReviewPasses(fixes, 'd', () => {}, 'x')).toEqual({ kind: 'usable', outcome: classified });
    const never = vi.fn(async () => unclassified);
    expect(await runReviewPasses(never, 'd', () => {}, 'x')).toEqual({ kind: 'usable', outcome: { ...unclassified, completed: false } });
    expect(never).toHaveBeenCalledTimes(2);
  });

  it('keeps a BLOCKING pass 1 with a regression when the classification retry is clean and drops it', async () => {
    const findings = [
      { severity: 'medium', kind: 'correctness', title: 'Drops legacy input', evidence: 'e', regression: true },
      { severity: 'low', kind: 'style', title: 'Naming', evidence: 'e' },
    ];
    const first = { text: `Verdict: BLOCKING\n<findings>${JSON.stringify({ findings })}</findings>`, completed: true };
    const clean = { text: 'Verdict: NO BLOCKING FINDINGS\nNo blocking findings.', completed: true };
    const review = vi.fn(async (o: { isRetry: boolean }) => (o.isRetry ? clean : first));
    expect(await runReviewPasses(review, 'd', () => {}, 'x')).toEqual({ kind: 'usable', outcome: { ...first, completed: false } });
    const blockingNoRegression = { text: 'Verdict: BLOCKING\n<findings>[]</findings>', completed: true };
    const dropsFlag = vi.fn(async (o: { isRetry: boolean }) => (o.isRetry ? blockingNoRegression : first));
    expect(await runReviewPasses(dropsFlag, 'd', () => {}, 'x')).toEqual({ kind: 'usable', outcome: { ...first, completed: false } });
    expect(dropsFlag).toHaveBeenCalledTimes(1);
  });

  it('never retries a BLOCKING pass 1, so a retry cannot drop one of its blockers', async () => {
    const findings = [
      { severity: 'medium', kind: 'correctness', title: 'Drops legacy input', evidence: 'e', regression: true },
      { severity: 'medium', kind: 'security', title: 'Weakens authorization', evidence: 'e', regression: true },
      { severity: 'low', kind: 'style', title: 'Naming', evidence: 'e' },
    ];
    const first = { text: `Verdict: BLOCKING\n<findings>${JSON.stringify({ findings })}</findings>`, completed: true };
    const keepsOne = { text: `Verdict: BLOCKING\n<findings>${JSON.stringify({ findings: [{ ...findings[0], regression: true }] })}</findings>`, completed: true };
    const review = vi.fn(async (o: { isRetry: boolean }) => (o.isRetry ? keepsOne : first));
    expect(await runReviewPasses(review, 'd', () => {}, 'x')).toEqual({ kind: 'usable', outcome: { ...first, completed: false } });
    expect(review).toHaveBeenCalledTimes(1);
  });

  it('never retries a clean pass 1 with an unclassified high finding, so a clean retry cannot drop it', async () => {
    const first = { text: `Verdict: NO BLOCKING FINDINGS\n<findings>[{"severity":"high","kind":"correctness","title":"t","evidence":"e"}]</findings>`, completed: true };
    const clean = { text: 'Verdict: NO BLOCKING FINDINGS\n<findings>[]</findings>', completed: true };
    const review = vi.fn(async (o: { isRetry: boolean }) => (o.isRetry ? clean : first));
    expect(await runReviewPasses(review, 'd', () => {}, 'x')).toEqual({ kind: 'usable', outcome: { ...first, completed: false } });
    expect(review).toHaveBeenCalledTimes(1);
  });

  it('never retries a clean pass 1 whose high finding sits beside a malformed one', async () => {
    const first = { text: `Verdict: NO BLOCKING FINDINGS\n<findings>[{"severity":"high","kind":"correctness","title":"t","evidence":"e","regression":false},{"severity":"bogus"}]</findings>`, completed: true };
    const clean = { text: 'Verdict: NO BLOCKING FINDINGS\n<findings>[]</findings>', completed: true };
    const review = vi.fn(async (o: { isRetry: boolean }) => (o.isRetry ? clean : first));
    expect(await runReviewPasses(review, 'd', () => {}, 'x')).toEqual({ kind: 'usable', outcome: { ...first, completed: false } });
    expect(review).toHaveBeenCalledTimes(1);
  });

  it('publishes pass 1 as incomplete when the classification retry throws', async () => {
    const first = { text: `Verdict: NO BLOCKING FINDINGS\n<findings>[{"severity":"low","kind":"style","title":"t","evidence":"e"}]</findings>`, completed: true };
    const review = vi.fn(async (o: { isRetry: boolean }) => {
      if (o.isRetry) throw new Error('provider down');
      return first;
    });
    expect(await runReviewPasses(review, 'd', () => {}, 'x')).toEqual({ kind: 'usable', outcome: { ...first, completed: false } });
    expect(review).toHaveBeenCalledTimes(2);
  });

  it('retries a clean pass 1 whose findings block never closes', async () => {
    const truncated = { text: 'Verdict: NO BLOCKING FINDINGS\n<findings>[{"severity":"low","kind":"style"', completed: true };
    const review = vi.fn(async () => truncated);
    expect(await runReviewPasses(review, 'd', () => {}, 'x')).toEqual({ kind: 'usable', outcome: { ...truncated, completed: false } });
    expect(review).toHaveBeenCalledTimes(2);
  });
});
