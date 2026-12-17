import { describe, it, expect } from 'vitest';
import { classifyStop, type StopFacts } from './stop-reason.js';

const REVIEW = 'taskcell:needs-human-review';
const table: [string, StopFacts, string, string[], boolean?][] = [
  ['issue secret', { kind: 'issue', labels: ['taskcell:secret-blocked'] }, 'secret-blocked', ['requeue', 'close']],
  ['pr secret (legacy spelling)', { kind: 'pr', labels: ['vanguard:secret-blocked'] }, 'secret-blocked', ['revise', 'close']],
  ['issue failed', { kind: 'issue', labels: ['taskcell:running'], stale: true, lastComment: 'Taskcell run failed: boom' }, 'run-failed', ['requeue', 'close']],
  ['pr failed', { kind: 'pr', labels: ['taskcell:revising'], stale: true, lastComment: 'Taskcell run failed: boom' }, 'run-failed', ['revise', 'rereview', 'close']],
  ['stale', { kind: 'issue', labels: ['taskcell:speccing'], stale: true, age: '5h' }, 'stale-run', ['requeue', 'close']],
  ['verify', { kind: 'pr', labels: ['taskcell:verify-failed'] }, 'verify-failed', ['revise', 'close']],
  ['cap', { kind: 'pr', labels: [REVIEW], capNotice: true, reviewCount: 4 }, 'revise-cap', ['revise', 'rereview', 'close'], true],
  ['loop', { kind: 'pr', labels: [REVIEW], reviewCount: 3 }, 'review-loop', ['revise', 'rereview', 'close']],
  ['human', { kind: 'pr', labels: [REVIEW], reviewCount: 2 }, 'human-review', ['revise', 'rereview', 'close']],
];

describe('classifyStop', () => {
  it.each(table)('%s', (_n, facts, code, actions, noteRequired) => {
    const stop = classifyStop(facts);
    expect(stop?.code).toBe(code);
    expect(stop?.actions).toEqual(actions);
    expect(stop?.noteRequired).toBe(noteRequired);
    expect(stop?.sentence).toMatch(/^[A-Z][^.]*\.$/);
  });

  it('words the age and the review count', () => {
    expect(classifyStop({ kind: 'issue', labels: ['taskcell:running'], stale: true, age: '5h' })?.sentence).toBe('Marked as running, but no run has been active for 5h.');
    expect(classifyStop({ kind: 'pr', labels: [REVIEW], reviewCount: 5 })?.sentence).toBe('Reviewed 5 times without approval.');
  });

  it('first match wins', () => {
    expect(classifyStop({ kind: 'pr', labels: ['taskcell:secret-blocked', 'taskcell:running', 'taskcell:verify-failed'], stale: true, lastComment: 'Taskcell run failed: x' })?.code).toBe('secret-blocked');
    expect(classifyStop({ kind: 'pr', labels: ['taskcell:running', 'taskcell:verify-failed', 'taskcell:needs-human-review'], stale: true, capNotice: true })?.code).toBe('stale-run');
    expect(classifyStop({ kind: 'pr', labels: [REVIEW, 'taskcell:verify-failed'], capNotice: true })?.code).toBe('verify-failed');
    expect(classifyStop({ kind: 'pr', labels: [REVIEW], capNotice: true, reviewCount: 9 })?.code).toBe('revise-cap');
    expect(classifyStop({ kind: 'pr', labels: ['taskcell:running', 'taskcell:verify-failed'], stale: true, lastComment: 'Taskcell run failed: x' })?.code).toBe('run-failed');
    expect(classifyStop({ kind: 'pr', labels: [REVIEW, 'taskcell:verify-failed'], reviewCount: 5 })?.code).toBe('verify-failed');
  });

  it('is undefined when nothing applies; a fresh in-flight item is not a stop', () => {
    expect(classifyStop({ kind: 'issue', labels: ['needs info'] })).toBeUndefined();
    expect(classifyStop({ kind: 'issue', labels: ['taskcell:running'], stale: false })).toBeUndefined();
    expect(classifyStop({ kind: 'issue', labels: [REVIEW] })).toBeUndefined();
  });
});
