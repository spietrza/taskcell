import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../core/metrics-branch.js', () => ({ readBranchFile: vi.fn(), readBranchMetrics: vi.fn(), METRICS_BRANCH_DEFAULT: 'taskcell-metrics' }));
vi.mock('../approver/outcome.js', () => ({ collectApproverScorecard: vi.fn() }));

import { readBranchFile, readBranchMetrics } from '../core/metrics-branch.js';
import { collectApproverScorecard } from '../approver/outcome.js';
import { parseCli } from './args.js';
import { statsCommand } from './stats.js';
import type { Command } from './args.js';
import type { ApproverScorecardReport } from '../approver/scorecard.js';

async function runCli(argv: string[]): Promise<void> {
  const command: Command = parseCli(argv, '/work');
  if (command.kind !== 'stats') throw new Error(`expected a stats command, got ${command.kind}`);
  await statsCommand(command);
}

function fakeReport(): ApproverScorecardReport {
  return {
    rows: [
      { repo: 'o/r', prNumber: 1, verdict: 'APPROVE', rulesFired: [], riskClasses: ['general'], humanOutcome: 'merged-as-is', decisionHeadSha: 'h1', timestamp: '2026-01-01T00:00:00.000Z' },
    ],
    byRiskClass: [
      { riskClass: 'general', approveTotal: 1, approveCorrect: 1, escalateTotal: 0, escalateMergedUnchanged: 0, streak: 1 },
    ],
    autoMergeStreakThreshold: 30,
  };
}

let logs: string[];

beforeEach(() => {
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(readBranchFile).mockReset();
  vi.mocked(collectApproverScorecard).mockReset();
});

describe('stats --approver', () => {
  it('reports when the branch has no decisions yet, without calling the scorecard collector', async () => {
    vi.mocked(readBranchFile).mockResolvedValue('');
    await runCli(['stats', '--approver']);
    expect(logs.join('\n')).toContain('No approver decisions');
    expect(collectApproverScorecard).not.toHaveBeenCalled();
  });

  it('parses decisions.jsonl off the metrics branch, builds the scorecard, and prints the text report', async () => {
    const line = JSON.stringify({ repo: 'o/r', prNumber: 1, verdict: 'APPROVE', rulesFired: [], headSha: 'h1', timestamp: '2026-01-01T00:00:00.000Z' });
    vi.mocked(readBranchFile).mockResolvedValue(`${line}\n`);
    vi.mocked(collectApproverScorecard).mockResolvedValue(fakeReport());

    await runCli(['stats', '--approver']);

    expect(collectApproverScorecard).toHaveBeenCalledWith([
      { repo: 'o/r', prNumber: 1, verdict: 'APPROVE', rulesFired: [], headSha: 'h1', timestamp: '2026-01-01T00:00:00.000Z' },
    ]);
    const output = logs.join('\n');
    expect(output).toContain('o/r#1');
    expect(output).toContain('general');
  });

  it('prints the raw report as JSON with --json', async () => {
    const line = JSON.stringify({ repo: 'o/r', prNumber: 1, verdict: 'APPROVE', rulesFired: [], headSha: 'h1', timestamp: '2026-01-01T00:00:00.000Z' });
    vi.mocked(readBranchFile).mockResolvedValue(`${line}\n`);
    vi.mocked(collectApproverScorecard).mockResolvedValue(fakeReport());

    await runCli(['stats', '--approver', '--json']);

    expect(JSON.parse(logs.join(''))).toEqual(fakeReport());
  });

  it('reads decisions.jsonl from the --branch override', async () => {
    vi.mocked(readBranchFile).mockResolvedValue('');
    await runCli(['stats', '--approver', '--branch', 'custom-metrics']);
    expect(readBranchFile).toHaveBeenCalledWith('/work', expect.objectContaining({ branch: 'custom-metrics' }));
  });
});

describe('stats base merges', () => {
  const merge = JSON.stringify({ evt: 'base_merge', ts: '2026-11-10T10:00:00Z', repo: 'o/r', pr: 1, base: 'main', outcome: 'conflicted', conflictedFiles: ['a.ts'], resolvedBy: 'agent', round: 'merge-only' });
  const run = JSON.stringify({ evt: 'run_complete', taskId: 't', stage: 'implementer', costUsd: 1, inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, durationMs: 1000 });

  it('prints the conflict tables on their own when only base_merge lines exist', async () => {
    vi.mocked(readBranchMetrics).mockResolvedValue(`${merge}\n`);
    await runCli(['stats', '--branch', 'm']);
    const out = logs.join('\n');
    expect(out).toContain('BASE MERGES');
    expect(out).toContain('TOP CONFLICTED FILES');
    expect(out).not.toContain('BY TASK');
  });

  it('prints them after the run tables, and adds a conflicts key to --json', async () => {
    vi.mocked(readBranchMetrics).mockResolvedValue(`${run}\n${merge}\n`);
    await runCli(['stats', '--branch', 'm']);
    expect(logs.join('\n')).toMatch(/BY TASK[\s\S]*BASE MERGES/);
    logs.length = 0;
    await runCli(['stats', '--branch', 'm', '--json']);
    expect(JSON.parse(logs.join('\n')).conflicts.total).toEqual({ merges: 1, conflicts: 1, autoResolved: 1, leftForHuman: 0 });
  });
});

describe('stats lessons', () => {
  const line = (extra: object): string => JSON.stringify({ evt: 'run_complete', taskId: 't', ts: '1', stage: 'implementer', costUsd: 1, inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, durationMs: 1000, ...extra });

  it('prints a LESSONS section, with no data for the first-pass rate without --github-repo', async () => {
    vi.mocked(readBranchMetrics).mockResolvedValue(`${line({ lessonsLoaded: 2 })}\n`);
    await runCli(['stats', '--branch', 'm']);
    const out = logs.join('\n');
    expect(out).toContain('runs with lessons      1 of 1');
    expect(out).toContain('first-pass rate        no data');
  });

  it('reads old records without the field as no data, and adds a lessons key to --json', async () => {
    vi.mocked(readBranchMetrics).mockResolvedValue(`${line({})}\n`);
    await runCli(['stats', '--branch', 'm']);
    expect(logs.join('\n')).toContain('runs with lessons      no data');
    logs.length = 0;
    await runCli(['stats', '--branch', 'm', '--json']);
    expect(JSON.parse(logs.join('\n')).lessons.runs).toBe(0);
  });
});

describe('stats --skills', () => {
  const rec = (o: object): string => JSON.stringify({ evt: 'run_complete', costUsd: 1, ts: new Date().toISOString(), ...o });

  it('prints the per-skill table from branch metrics', async () => {
    vi.mocked(readBranchMetrics).mockResolvedValue([rec({ taskId: 't', skillsUsed: ['simplify'] }), rec({ taskId: 't', skillsUsed: [], verdict: 'pass' })].join('\n'));
    await runCli(['stats', '--skills', '--branch', 'm', '--since', '30d']);
    expect(logs.join('\n')).toContain('simplify');
    expect(logs.join('\n')).toContain('Observational, not causal');
  });

  it('rejects a malformed --since before reading metrics', () => {
    vi.mocked(readBranchMetrics).mockClear();
    expect(parseCli(['stats', '--skills', '--branch', 'm', '--since', 'soon'], '/work')).toMatchObject({ kind: 'error' });
    expect(readBranchMetrics).not.toHaveBeenCalled();
  });
});

describe('stats exit reasons', () => {
  const line = (exitReason: string): string => JSON.stringify({ evt: 'run_complete', taskId: 't', ts: '1', stage: 'implementer', exitReason, costUsd: 1, durationMs: 1000 });

  it('shows idle stops apart from timeouts in text and --json', async () => {
    vi.mocked(readBranchMetrics).mockResolvedValue([line('idle'), line('timeout')].join('\n'));
    await runCli(['stats', '--branch', 'm']);
    const out = logs.join('\n');
    expect(out).toMatch(/BY EXIT REASON[\s\S]*implementer\s+idle\s+1[\s\S]*implementer\s+timeout\s+1/);
    logs.length = 0;
    await runCli(['stats', '--branch', 'm', '--json']);
    expect(JSON.parse(logs.join('\n')).byExitReason).toEqual([
      { stage: 'implementer', exitReason: 'idle', runs: 1 },
      { stage: 'implementer', exitReason: 'timeout', runs: 1 },
    ]);
  });
});
