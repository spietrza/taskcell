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
});
