import { describe, expect, it, test } from 'vitest';
import { agoWords, dedupePrs, needsYouAlert, needsYouCaption, type NeedsYouCaptionInput } from './needs-you-caption.js';

describe('needsYouCaption', () => {
  test.each<[NeedsYouCaptionInput, string, boolean]>([
    [{ kind: 'pr', reason: 'taskcell:needs-human-review' }, 'PR ready', false],
    [{ kind: 'pr', reason: 'vanguard:needs-human-review' }, 'PR ready', false],
    [{ kind: 'pr', reason: 'changes requested' }, 'Changes requested', false],
    [{ kind: 'pr', reason: 'taskcell:verify-failed' }, 'Verify failed', true],
    [{ kind: 'pr', reason: 'vanguard:verify-failed' }, 'Verify failed', true],
    [{ kind: 'pr', reason: 'x-verify-failed-not-suffix:other' }, 'PR ready', false],
    [{ kind: 'issue', reason: 'needs info' }, 'Question', false],
    [{ kind: 'issue', reason: 'needs info', ask: 'question' }, 'Question', false],
    [{ kind: 'issue', reason: 'needs info', ask: 'too-vague' }, 'Too vague', false],
    [{ kind: 'issue', reason: 'taskcell:verify-failed' }, 'Question', false],
    [{ kind: 'card', reason: 'asked', ask: 'question' }, 'Question', false],
    [{ kind: 'card', reason: 'asked', ask: 'too-vague' }, 'Too vague', false],
    [{ kind: 'card', reason: 'vanguard:verify-failed' }, 'Question', false],
  ])('%j', (item, caption, alert) => {
    expect(needsYouCaption(item)).toBe(caption);
    expect(needsYouAlert(item)).toBe(alert);
  });
});

describe('agoWords', () => {
  it('formats units and boundaries, clamping the future', () => {
    expect(agoWords(-5000)).toBe('0s ago');
    expect(agoWords(59_000)).toBe('59s ago');
    expect(agoWords(60_000)).toBe('1m ago');
    expect(agoWords(3_600_000)).toBe('1h ago');
    expect(agoWords(86_400_000)).toBe('1d ago');
  });
});

describe('dedupePrs', () => {
  it('keeps the first PR per URL and leaves other kinds alone', () => {
    const a = { kind: 'pr', url: 'u1', id: 'a' };
    const b = { kind: 'pr', url: 'u1', id: 'b' };
    const c = { kind: 'issue', url: 'u1', id: 'c' };
    expect(dedupePrs([a, b, c])).toEqual([a, c]);
  });

  it('prefers a copy from a successful read, at the first copy\'s position', () => {
    const stale = { kind: 'pr', url: 'u1', id: 'stale' };
    const other = { kind: 'issue', url: 'u2', id: 'other' };
    const ok = { kind: 'pr', url: 'u1', id: 'ok' };
    expect(dedupePrs([stale, other, ok], (i) => i !== stale)).toEqual([ok, other]);
    expect(dedupePrs([stale, other], (i) => i !== stale)).toEqual([stale, other]);
  });
});

describe('needsYouCaption with a stop reason', () => {
  it('returns the stop caption', () => {
    expect(needsYouCaption({ kind: 'issue', reason: 'taskcell:running', stop: { caption: 'Stalled' } })).toBe('Stalled');
  });
  it('keeps the long-standing caption of a needs-info issue and a changes-requested PR', () => {
    expect(needsYouCaption({ kind: 'issue', reason: 'needs info', ask: 'question', stop: { caption: 'Secret scan' } })).toBe('Question');
    expect(needsYouCaption({ kind: 'pr', reason: 'changes requested', stop: { caption: 'Run failed' } })).toBe('Changes requested');
  });
});
