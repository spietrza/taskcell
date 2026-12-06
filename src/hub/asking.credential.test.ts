import { describe, expect, it } from 'vitest';
import { credentialItems } from './asking.js';
import type { RunSummary } from '../wire.js';

const run = (auth?: boolean): RunSummary => ({ taskId: 't', timestamp: 'x', stages: ['reviewer'], totalCostUsd: 0, anyFailed: false, ...(auth !== undefined ? { reviewFallback: { provider: 'codex', auth } } : {}) });

describe('credentialItems', () => {
  it('shows one item for repeated primary auth failures, not one per run', () => {
    const items = credentialItems([run(true), run(true), run(true)]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'credential:codex', kind: 'credential' });
    expect(items[0]!.lastComment!.body).toContain('codex login');
  });
  it('shows nothing for one failure, a non-auth fallback, or a recovered primary', () => {
    expect(credentialItems([run(true), run()])).toEqual([]);
    expect(credentialItems([run(false), run(false)])).toEqual([]);
    expect(credentialItems([run(), run(), run(), run(), run(), run(true), run(true)])).toEqual([]);
  });
});
