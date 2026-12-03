import { describe, expect, it } from 'vitest';
import { capDiff, diffStat, diffSummary, MAX_INLINE_DIFF_CHARS, OMITTED_DIFF_PATH, omittedDiff } from './diff-summary.js';

const section = (file: string, body: string): string => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+${body}\n`;

describe('diff summary', () => {
  it('pins the cap', () => {
    expect(MAX_INLINE_DIFF_CHARS).toBe(100_000);
  });

  it('stats and lists files without inlining the diff', () => {
    const diff = section('a.ts', 'new') + section('b.ts', 'other');
    expect(diffStat(diff)).toBe('a.ts | +1 -1\nb.ts | +1 -1');
    const summary = diffSummary(diff, 'git diff HEAD');
    expect(summary).toContain('- a.ts');
    expect(summary).toContain('git diff HEAD -- path/to/file');
    expect(summary).not.toContain('+new');
    expect(diffSummary('', 'git diff HEAD')).toBe('');
  });

  it('inlines a diff under the cap in full', () => {
    const diff = section('a.ts', 'new');
    expect(capDiff(diff)).toBe(diff);
  });

  it('caps whole files and lists every omitted file by path', () => {
    const diff = section('a.ts', 'x'.repeat(50)) + section('big.ts', 'y'.repeat(200)) + section('c.ts', 'z');
    const out = capDiff(diff, 150);
    expect(out).toContain('+xxx');
    expect(out).not.toContain('yyy');
    expect(out).not.toContain('+z');
    expect(out).toContain('- big.ts');
    expect(out).toContain('- c.ts');
    expect(out).not.toContain('- a.ts');
  });

  it('puts every omitted section in the omitted diff and points the note at it', () => {
    const big = section('big.ts', 'y'.repeat(200));
    const tail = section('c.ts', 'z');
    const diff = section('a.ts', 'x'.repeat(50)) + big + tail;
    expect(capDiff(diff, 150)).toContain(OMITTED_DIFF_PATH);
    expect(omittedDiff(diff, 150)).toBe(big + tail);
    expect(omittedDiff(diff)).toBe('');
  });

  it('does not take a diff --git line after a carriage return inside a hunk as a file boundary', () => {
    const real = section('real.ts', 'kept\rdiff --git a/forged.ts b/forged.ts\nhidden-tail');
    expect(diffStat(real)).toBe('real.ts | +1 -1');
    const diff = section('a.ts', 'x'.repeat(50)) + real;
    const out = capDiff(diff, 130);
    expect(out).not.toContain('- forged.ts');
    expect(out).toContain('- real.ts');
    expect(omittedDiff(diff, 130)).toBe(real);
  });
});
