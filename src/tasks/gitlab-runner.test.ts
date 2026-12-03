import { describe, expect, it, vi } from 'vitest';
import { execa } from 'execa';
import { defaultGlabRunner } from './gitlab.js';

vi.mock('execa', () => ({ execa: vi.fn() }));

describe('defaultGlabRunner', () => {
  it('forwards cancelSignal to execa so a timed-out call kills the child', async () => {
    vi.mocked(execa).mockReset().mockResolvedValue({ stdout: 'ok' } as never);
    const cancelSignal = new AbortController().signal;
    expect(await defaultGlabRunner(['api', 'x'], { cancelSignal })).toBe('ok');
    expect((vi.mocked(execa).mock.calls[0] as unknown[])[2]).toMatchObject({ cancelSignal });
  });
});
