import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../core/metrics-branch.js', () => ({
  readBranchMetrics: async () => [
    { evt: 'run_complete', taskId: 't', ts: '2026-01-01T00:00:01Z', stage: 'implementer', costUsd: 1, inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, durationMs: 1000 },
    { evt: 'assigned', taskId: 't', ts: '2026-01-01T00:00:01Z' },
  ].map((l) => JSON.stringify(l)).join('\n'),
}));
vi.mock('../hub/app-config.js', async (importOriginal) => ({ ...(await importOriginal<object>()), readAppConfig: vi.fn(async () => null) }));
vi.mock('../hub/hub-gh.js', () => ({ hubIdentity: vi.fn() }));
vi.mock('../core/verified-merges.js', () => ({ verifiedMergeReport: vi.fn(async () => undefined), formatVerifiedMerges: vi.fn() }));

import { hubIdentity } from '../hub/hub-gh.js';
import { verifiedMergeReport } from '../core/verified-merges.js';
import { parseCli } from './args.js';
import { statsCommand } from './stats.js';

async function authorsFor(argv: string[] = []): Promise<readonly string[] | undefined> {
  const command = parseCli(['stats', '--json', '--branch', 'm', '--github-repo', 'o/r', ...argv], '/work');
  if (command.kind !== 'stats') throw new Error(`expected a stats command, got ${command.kind}`);
  vi.mocked(hubIdentity).mockClear();
  vi.mocked(verifiedMergeReport).mockClear();
  await statsCommand(command);
  expect(hubIdentity).toHaveBeenCalledTimes(1);
  expect(verifiedMergeReport).toHaveBeenCalledTimes(1);
  return vi.mocked(verifiedMergeReport).mock.calls[0]?.[3];
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(hubIdentity).mockReset();
});

describe('stats review authors', () => {
  it.each([[[]], [['--outcomes']]])('passes the resolved hub identity (%j)', async (argv) => {
    vi.mocked(hubIdentity).mockResolvedValue('taskcell-app[bot]');
    expect(await authorsFor(argv)).toEqual(['github-actions', 'taskcell-app[bot]']);
  });

  it('keeps runs near the outcomes cutoff when the hub lookup takes time', async () => {
    const now = Date.parse('2026-01-02T00:00:00Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.mocked(hubIdentity).mockImplementation(async () => {
      clock.mockReturnValue(now + 2000);
      return undefined;
    });
    expect(await authorsFor(['--outcomes', '--since', '1d'])).toBeUndefined();
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]?.[0])).toMatchObject({ rows: [{ taskId: 't' }] });
  });

  it('keeps assignments near the --since cutoff when the hub lookup takes time (default --json)', async () => {
    const now = Date.parse('2026-01-02T00:00:00Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.mocked(hubIdentity).mockImplementation(async () => {
      clock.mockReturnValue(now + 2000);
      return undefined;
    });
    expect(await authorsFor(['--since', '1d'])).toBeUndefined();
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]?.[0])).toMatchObject({ assignments: { assigned: 1 } });
  });

  it('passes no extra author when hubIdentity rejects or returns undefined', async () => {
    vi.mocked(hubIdentity).mockRejectedValue(new Error('no auth'));
    expect(await authorsFor()).toBeUndefined();
    vi.mocked(hubIdentity).mockResolvedValue(undefined);
    expect(await authorsFor()).toBeUndefined();
  });
});
