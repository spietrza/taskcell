import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../core/metrics-branch.js', () => ({ readBranchFile: vi.fn(), readBranchMetrics: vi.fn(async () => `${JSON.stringify({ evt: 'run_complete', taskId: 't', ts: '1', stage: 'implementer', costUsd: 1, inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, durationMs: 1000 })}\n`), METRICS_BRANCH_DEFAULT: 'taskcell-metrics' }));
vi.mock('../hub/app-config.js', async (importOriginal) => ({ ...(await importOriginal<object>()), readAppConfig: vi.fn() }));
vi.mock('../core/lead-time-github.js', () => ({ leadTimeRollupForPrUrls: vi.fn(async () => undefined), memoizePrView: (gh: unknown) => gh }));
vi.mock('../core/lessons-stats.js', async (importOriginal) => ({ ...(await importOriginal<object>()), fetchFirstPass: vi.fn(async () => undefined) }));
vi.mock('../core/verified-merges.js', () => ({ verifiedMergeReport: vi.fn(async () => undefined), formatVerifiedMerges: vi.fn() }));
vi.mock('../core/intervention-stats.js', () => ({ interventionReportForPrUrls: vi.fn(async () => undefined), formatInterventions: vi.fn() }));

import { readAppConfig } from '../hub/app-config.js';
import { interventionReportForPrUrls } from '../core/intervention-stats.js';
import { parseCli } from './args.js';
import { statsCommand } from './stats.js';

async function triggerLabelsFor(argv: string[]): Promise<unknown> {
  const command = parseCli(['stats', '--json', '--branch', 'm', '--github-repo', 'o/r', ...argv], '/work');
  if (command.kind !== 'stats') throw new Error(`expected a stats command, got ${command.kind}`);
  await statsCommand(command);
  return vi.mocked(interventionReportForPrUrls).mock.calls[0]?.[4];
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(interventionReportForPrUrls).mockClear();
});

describe('stats trigger labels', () => {
  it("uses the factory's configured trigger label (app.json label) when no flag is given", async () => {
    vi.mocked(readAppConfig).mockResolvedValue({ label: 'go-agent' });
    expect(await triggerLabelsFor([])).toEqual({ agentLabel: 'go-agent' });
  });

  it('prefers the --agent-label flag over the configured label', async () => {
    vi.mocked(readAppConfig).mockResolvedValue({ label: 'go-agent' });
    expect(await triggerLabelsFor(['--agent-label', 'a', '--spec-label', 's'])).toEqual({ agentLabel: 'a', specLabel: 's' });
  });

  it("uses the spec trigger label shared with watch (app.json specLabel) when no flag is given", async () => {
    vi.mocked(readAppConfig).mockResolvedValue({ label: 'go-agent', specLabel: ' go-spec ' });
    expect(await triggerLabelsFor([])).toEqual({ agentLabel: 'go-agent', specLabel: 'go-spec' });
  });

  it('prefers the --spec-label flag over the configured spec label', async () => {
    vi.mocked(readAppConfig).mockResolvedValue({ specLabel: 'go-spec' });
    expect(await triggerLabelsFor(['--spec-label', 's'])).toEqual({ specLabel: 's' });
  });

  it('falls back to the defaults when the factory has no label configured', async () => {
    vi.mocked(readAppConfig).mockResolvedValue({ label: ' ' });
    expect(await triggerLabelsFor([])).toEqual({});
  });

  it.each([null, { label: 42, specLabel: null }])('falls back to the defaults when app.json is %j', async (config) => {
    vi.mocked(readAppConfig).mockResolvedValue(config as never);
    expect(await triggerLabelsFor([])).toEqual({});
  });
});
