import { describe, it, expect } from 'vitest';
import { handoffMarker, handoffPing, maintainerLogin } from './handoff.js';

describe('handoff', () => {
  it('pings the configured maintainer, else the repo owner', () => {
    expect(maintainerLogin('o/r', { TASKCELL_MAINTAINER: '@boss' })).toBe('boss');
    expect(maintainerLogin('o/r', {})).toBe('o');
    expect(maintainerLogin('o/r', { TASKCELL_MAINTAINER: 'bad login' })).toBe('o');
    expect(handoffPing('o/r', 'cap', 'abc')).toContain(handoffMarker('cap', 'abc'));
  });
});
