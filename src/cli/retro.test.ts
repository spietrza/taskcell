import { describe, it, expect } from 'vitest';
import { parseCli } from './args.js';

describe('retro flags', () => {
  it('parses defaults and flags', () => {
    expect(parseCli(['retro'], '/w')).toMatchObject({ kind: 'retro', json: false });
    expect(parseCli(['retro', '--branch', 'b', '--since', '7d', '--json', '--repo', '/x'], '/w')).toMatchObject({ kind: 'retro', json: true, branch: 'b', since: '7d' });
  });
  it('rejects a bad --since', () => {
    expect(parseCli(['retro', '--since', 'soon'], '/w')).toMatchObject({ kind: 'error' });
    expect(parseCli(['retro', '--since', '0d'], '/w')).toMatchObject({ kind: 'error' });
  });
});
