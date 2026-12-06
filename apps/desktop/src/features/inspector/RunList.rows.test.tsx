import { withOutcome } from '../../dev/fixtureOutcome';
import { test, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { RunList, runKey } from './RunList';
import type { ActiveRun } from '../../taskcell-output';

const noop = (): void => {};

test('a row shows the repository, the board title with the issue number, a PR chip and the age; the open run\'s row is marked', () => {
  const run = { taskId: 'gh-acme-shop-214', timestamp: '2026-07-06T19:12:02.123Z', stages: ['implementer'], totalCostUsd: 0.1, anyFailed: false, prUrl: 'https://github.com/o/r/pull/5', repoPath: '/r/shop', repoName: 'shop' };
  const titles = new Map([['/r/shop|gh-214', 'CSV export skips corrections']]);
  render(<RunList runs={[run].map(withOutcome)} active={[]} showRepo titles={titles} selected={runKey('/r/shop', run.taskId, run.timestamp)} onSelect={noop} onOpenActive={noop} />);
  const row = screen.getByTestId('run-row');
  expect(row).toHaveTextContent('shop');
  expect(row).toHaveTextContent('gh-214CSV export skips corrections');
  expect(row).toHaveTextContent('PR open');
  expect(row).toHaveAttribute('aria-current', 'true');
});

test('without a board title the row shows the task id; a running row opens its pane, shown beside the rows', () => {
  const onOpenActive = vi.fn();
  const active: ActiveRun[] = [{ taskId: 'task-live', sessionFile: '/x.jsonl', lastActivityMs: Date.now() }];
  render(<RunList runs={[]} active={active} onSelect={noop} onOpenActive={onOpenActive} pane={<p>the pane</p>} />);
  expect(screen.getByText('the pane')).toBeInTheDocument();
  expect(screen.getByTestId('run-row')).not.toHaveAttribute('aria-current');
  fireEvent.click(screen.getByText('task-live'));
  expect(onOpenActive).toHaveBeenCalledWith(active[0]);
});

test('every row shows its station: an open PR on PR, a failed gate red on Gates, a live run in the cell', () => {
  const base = { timestamp: '2026-07-06T19:12:02.123Z', totalCostUsd: 0, anyFailed: false };
  const runs = [
    { ...base, taskId: 'gh-1', stages: ['implementer'], prUrl: 'https://github.com/o/r/pull/5' },
    { ...base, taskId: 'gh-2', stages: ['implementer', 'verify'], verifyFailed: true as const },
  ];
  render(<RunList runs={runs.map(withOutcome)} active={[{ taskId: 'gh-3', sessionFile: '/x', lastActivityMs: Date.now() }]} onSelect={noop} onOpenActive={noop} />);
  const [live, pr, failed] = screen.getAllByTestId('run-row');
  expect(live!.querySelector('[role="img"]')).toHaveAttribute('aria-label', 'Station: Sealed cell');
  expect(pr!.querySelector('[role="img"]')).toHaveAttribute('aria-label', 'Station: Pull request');
  expect(failed!.querySelector('[role="img"]')).toHaveAttribute('aria-label', 'Station: Gates (failed)');
});

test('a row\'s avatar is its project\'s colour and initials, and the card id comes before the title', () => {
  const run = { taskId: 'gh-acme-shop-214', timestamp: '2026-07-06T19:12:02.123Z', stages: [], totalCostUsd: 0, anyFailed: false, repoPath: '/r/shop' };
  const titles = new Map([['/r/shop|gh-214', 'A very long title that truncates']]);
  render(<RunList runs={[run].map(withOutcome)} active={[]} titles={titles} identity={(p) => (p === '/r/shop' ? { name: 'acme-shop', color: '#112233' } : undefined)} onSelect={noop} onOpenActive={noop} />);
  const row = screen.getByTestId('run-row');
  const avatar = row.querySelector('[aria-hidden]') as HTMLElement;
  expect(avatar).toHaveTextContent('AS');
  expect(avatar).toHaveStyle({ backgroundColor: '#112233' });
  expect(row).toHaveTextContent(/^ASgh-214A very long title/);
});

test('an identity\'s own initials win: projects that share a name prefix read apart', () => {
  const run = { taskId: 'hub-4', timestamp: '2026-07-06T19:12:02.123Z', stages: [], totalCostUsd: 0, anyFailed: false, repoPath: '/r/local' };
  render(<RunList runs={[run].map(withOutcome)} active={[]} identity={() => ({ name: 'taskcell-demo-local', color: '#112233', initials: 'LO' })} onSelect={noop} onOpenActive={noop} />);
  expect(screen.getByTestId('run-row').querySelector('[aria-hidden]')).toHaveTextContent('LO');
});

test('a run that moved to a fallback entry carries a fallback chip naming the provider and what it passed over', () => {
  const base = { timestamp: '2026-07-06T19:12:02.123Z', stages: ['implementer'], totalCostUsd: 0, anyFailed: false };
  const runs = [
    { ...base, taskId: 'gh-1', ranOn: { entry: 'cursor/m1', pick: 'skip-limit', skipped: ['claude/ until 2026-07-06T20:00:00.000Z'] } },
    { ...base, taskId: 'gh-2' },
  ];
  render(<RunList runs={runs.map(withOutcome)} active={[]} onSelect={noop} onOpenActive={noop} />);
  const chip = screen.getByText('fallback: cursor');
  expect(chip.closest('[title]')).toHaveAttribute('title', 'ran on cursor/m1 · claude/ until 2026-07-06T20:00:00.000Z');
  expect(screen.getAllByText(/^fallback:/)).toHaveLength(1);
});

test('a run that fell back and also moved onto a paid account shows both chips', () => {
  const run = { taskId: 'gh-3', timestamp: '2026-07-06T19:12:02.123Z', stages: ['implementer'], totalCostUsd: 0, anyFailed: false, ranOn: { entry: 'cursor/m1', pick: 'skip-limit' }, paidFallback: 'work-api-key' };
  render(<RunList runs={[run].map(withOutcome)} active={[]} onSelect={noop} onOpenActive={noop} />);
  expect(screen.getByText('fallback: cursor')).toBeInTheDocument();
  expect(screen.getByText('paid usage').closest('[title]')).toHaveAttribute('title', 'moved to paid usage: work-api-key, subscription accounts were cooling');
});

test('a CI run shows each stage timing from its metric line, beside a review-fallback badge too', () => {
  const stageTiming = [{ stage: 'implementer', modelMs: 1000, toolMs: 2000, toolCalls: 1, toolErrors: 0, slowest: [{ tool: 'Bash', label: 'pnpm test', ms: 2000 }] }];
  const base = { timestamp: '2026-07-06T19:12:02.123Z', stages: ['implementer'], totalCostUsd: 0, anyFailed: false, source: 'ci' as const, stageTiming };
  const runs = [{ ...base, taskId: 'ci-1' }, { ...base, taskId: 'ci-2', reviewFallback: { provider: 'codex', auth: false } }];
  render(<RunList runs={runs.map(withOutcome)} active={[]} onSelect={noop} onOpenActive={noop} />);
  const rows = screen.getAllByTestId('run-row');
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(row).toHaveTextContent('implementer: model 1.0s · tool 2.0s (1 call) · slowest: Bash 2.0s pnpm test');
  const fellBack = rows.find((row) => row.textContent?.includes('review: fallback'));
  expect(fellBack).toBeDefined();
  expect(fellBack).toHaveTextContent('implementer: model 1.0s');
});
