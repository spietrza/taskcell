import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../core/metrics-branch.js', () => ({ readBranchFile: vi.fn(), readBranchMetrics: vi.fn(async () => `${JSON.stringify({ evt: 'run_complete', taskId: 't', ts: '1', stage: 'implementer', costUsd: 1, inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, durationMs: 1000 })}\n`), METRICS_BRANCH_DEFAULT: 'taskcell-metrics' }));
vi.mock('../hub/app-config.js', async (importOriginal) => ({ ...(await importOriginal<object>()), readAppConfig: vi.fn() }));
vi.mock('../core/lead-time-github.js', async (importOriginal) => ({ ...(await importOriginal<object>()), leadTimeRollupForPrUrls: vi.fn(async () => undefined), memoizePrView: (gh: unknown) => gh }));
vi.mock('../core/lessons-stats.js', async (importOriginal) => ({ ...(await importOriginal<object>()), fetchFirstPass: vi.fn(async () => undefined) }));
vi.mock('../core/verified-merges.js', () => ({ verifiedMergeReport: vi.fn(async () => undefined), formatVerifiedMerges: vi.fn() }));
vi.mock('../core/intervention-stats.js', () => ({ interventionReportForPrUrls: vi.fn(async () => undefined), formatInterventions: vi.fn() }));
vi.mock('../core/outcomes.js', async (importOriginal) => ({ ...(await importOriginal<object>()), outcomeReport: vi.fn(async () => ({ rows: [{ outcome: 'merged', prUrl: 'https://github.com/o/r/pull/1' }] })), formatOutcomes: vi.fn(() => 'outcomes') }));
vi.mock('../core/outcome-summary.js', async (importOriginal) => ({ ...(await importOriginal<object>()), outcomeSummary: vi.fn(() => ({})), formatOutcomeSummary: vi.fn(() => 'summary') }));

import { readAppConfig } from '../hub/app-config.js';
import { interventionReportForPrUrls } from '../core/intervention-stats.js';
import { parseCli } from './args.js';
import { statsCommand } from './stats.js';

async function interventionsCall(argv: string[]): Promise<unknown[] | undefined> {
  const command = parseCli(['stats', '--json', '--branch', 'm', ...argv], '/work');
  if (command.kind !== 'stats') throw new Error(`expected a stats command, got ${command.kind}`);
  await statsCommand(command);
  return vi.mocked(interventionReportForPrUrls).mock.calls[0];
}

const triggerLabelsFor = async (argv: string[]): Promise<unknown> => (await interventionsCall(['--github-repo', 'o/r', ...argv]))?.[4];
const outcomesCall = (argv: string[]): Promise<unknown[] | undefined> => interventionsCall(['--outcomes', ...argv]);

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(interventionReportForPrUrls).mockClear();
  vi.mocked(readAppConfig).mockClear();
});

describe('stats --outcomes trigger labels', () => {
  it('passes the configured label to the interventions report', async () => {
    vi.mocked(readAppConfig).mockResolvedValue({ label: 'go-agent' });
    const call = await outcomesCall(['--github-repo', 'o/r']);
    expect(call?.[1]).toEqual(['https://github.com/o/r/pull/1']);
    expect(call?.[4]).toEqual({ agentLabel: 'go-agent' });
  });

  it('prefers the flags over app.json', async () => {
    vi.mocked(readAppConfig).mockResolvedValue({ label: 'go-agent', specLabel: 'go-spec' });
    const call = await outcomesCall(['--github-repo', 'o/r', '--agent-label', 'a', '--spec-label', 's']);
    expect(call?.[4]).toEqual({ agentLabel: 'a', specLabel: 's' });
  });

  it('skips interventions and app.json without --github-repo', async () => {
    expect(await outcomesCall([])).toBeUndefined();
    expect(readAppConfig).not.toHaveBeenCalled();
  });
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
