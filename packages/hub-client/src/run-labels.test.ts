import { describe, expect, it } from 'vitest';
import { ASKED_WORDS, runStateWord } from './run-labels.js';

describe('runStateWord', () => {
  it('a provider stop wins over everything', () => {
    expect(runStateWord({ anyFailed: true, stoppedBy: 'anthropic' })).toBe('stopped: provider limit');
  });
  it('the asked words are the literal people see', () => {
    expect(ASKED_WORDS).toBe('Waiting for your answer');
  });
  it('a run that asked is waiting on the person, unless its card is done', () => {
    expect(runStateWord({ anyFailed: false, asked: 'which?' })).toBe('Waiting for your answer');
    expect(runStateWord({ anyFailed: false, asked: 'which?', cardDone: true })).toBe('stopped to ask');
  });
  it('failed gates or verify read failed', () => {
    expect(runStateWord({ anyFailed: true })).toBe('failed');
    expect(runStateWord({ anyFailed: false, verifyFailed: true })).toBe('failed');
  });
  it('a finished run reads merged, PR open, done or passed', () => {
    expect(runStateWord({ anyFailed: false, prUrl: 'u', prState: 'merged' })).toBe('merged');
    expect(runStateWord({ anyFailed: false, prUrl: 'u' })).toBe('PR open');
    expect(runStateWord({ anyFailed: false, cardDone: true })).toBe('done, no PR');
    expect(runStateWord({ anyFailed: false })).toBe('passed');
  });
});
