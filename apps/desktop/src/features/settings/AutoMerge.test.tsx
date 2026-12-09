import { test, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { mockRpc } from '../../testRpc';
import { AutoMerge } from './AutoMerge';
import type { ApproverScorecard } from '../../wire';

afterEach(() => {
  vi.unstubAllGlobals();
  delete window.__TASKCELL_HUB__;
});

const card = (o: Partial<ApproverScorecard> = {}): ApproverScorecard => ({
  status: 'ok', period: '90d', mode: 'shadow', policyFound: true, actOffered: true, threshold: 30,
  judged: 114, approves: 1, escalates: 113, approvesRight: 1, approvesWrong: 0, approvesPending: 0, barMet: false,
  byRiskClass: [{ riskClass: 'general', approveTotal: 1, approveCorrect: 1, streak: 1 }],
  topReasons: [{ reason: 'size-lines', count: 90 }], ...o,
});

test('shows the 90-day scorecard in plain words, the mode, and the reasons', async () => {
  mockRpc((cmd) => (cmd === 'read_approver_scorecard' ? card() : undefined));
  render(<AutoMerge project="/repo" />);
  expect(await screen.findByText(/1 of 114 pull requests would have been merged automatically; the bar is 30 correct in a row/)).toBeInTheDocument();
  expect(screen.getByText(/The bar is not met/)).toBeInTheDocument();
  expect(screen.getByText(/Shadow — it judges/)).toBeInTheDocument();
  expect(screen.getByText(/size-lines \(90\)/)).toBeInTheDocument();
});

test('no data is an explanation, not zeros', async () => {
  mockRpc((cmd) => (cmd === 'read_approver_scorecard' ? card({ status: 'no-data', hint: 'No approver decisions on the metrics branch yet.', judged: 0, approves: 0, escalates: 0 }) : undefined));
  render(<AutoMerge project="/repo" />);
  expect(await screen.findByText(/No approver decisions on the metrics branch yet/)).toBeInTheDocument();
  expect(screen.queryByText(/0 of 0/)).not.toBeInTheDocument();
});

test('below the bar, act needs the explicit confirmation before the PR is opened', async () => {
  const sent: unknown[] = [];
  mockRpc((cmd, args) => {
    if (cmd === 'read_approver_scorecard') return card();
    if (cmd === 'set_approver_mode') {
      sent.push(args);
      return { branch: 'b', prUrl: 'https://github.com/a/b/pull/3', mode: 'act' };
    }
    return undefined;
  });
  render(<AutoMerge project="/repo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Act' }));
  const open = screen.getByRole('button', { name: 'Open pull request' });
  expect(open).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(open);
  await screen.findByText(/merge it to apply/);
  expect(sent).toEqual([expect.objectContaining({ repoPath: '/repo', mode: 'act', confirmBelowBar: true })]);
});

test('act is not offered while it is blocked, and nothing is written directly', async () => {
  mockRpc((cmd) => (cmd === 'read_approver_scorecard' ? card({ actOffered: false }) : undefined));
  render(<AutoMerge project="/repo" />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Act' })).toBeDisabled());
  expect(screen.getByText(/Act is not available yet/)).toBeInTheDocument();
  // Each mode says what it does, not just its name.
  expect(screen.getByText(/Merges the factory pull requests it approves/)).toBeInTheDocument();
  expect(screen.getByText(/Merges nothing/)).toBeInTheDocument();
});

test('a command in the hub hint is shown as code, and a locked switch says why', async () => {
  mockRpc((cmd) => (cmd === 'read_approver_scorecard' ? card({ status: 'no-data', hint: 'Run `taskcell approve` from your CI workflow.', policyFound: false }) : undefined));
  render(<AutoMerge project="/repo" />);
  const code = await screen.findByText('taskcell approve');
  expect(code.tagName).toBe('CODE');
  expect(screen.queryByText(/`/)).not.toBeInTheDocument();
  expect(screen.getByText(/The mode cannot be changed yet/)).toBeInTheDocument();
  screen.getAllByRole('button').forEach((b) => expect(b).toBeDisabled());
});

test('the mode switch is closed, with the reason, when the hub refuses remote writes', async () => {
  mockRpc((cmd) => (cmd === 'read_approver_scorecard' ? card() : cmd === 'caller_capabilities' ? { project: { canChangeSettings: { allowed: false, reason: 'the hub refuses remote writes' } } } : undefined));
  render(<AutoMerge project="/repo" />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Turn off' })).toHaveAttribute('title', 'the hub refuses remote writes'));
  expect(screen.getByRole('button', { name: 'Turn off' })).toBeDisabled();
});

test('the existing-tests-modified escalation shows under a readable name; the demo scorecard carries it', async () => {
  const { handle } = await import('../../dev/mockBackend');
  const demo = (await handle('read_approver_scorecard', { repoPath: '/repo', period: '90d' })) as ApproverScorecard;
  expect(demo.topReasons.map((r) => r.reason)).toContain('existing-tests-modified');
  mockRpc((cmd) => (cmd === 'read_approver_scorecard' ? demo : undefined));
  render(<AutoMerge project="/repo" />);
  expect(await screen.findByText(/Most often left for you: .*changed existing tests \(5\)/)).toBeInTheDocument();
  expect(screen.queryByText(/existing-tests-modified/)).not.toBeInTheDocument();
});

test('the suppressions-added escalation shows under a readable name; the demo scorecard carries it', async () => {
  const { handle } = await import('../../dev/mockBackend');
  const demo = (await handle('read_approver_scorecard', { repoPath: '/repo', period: '90d' })) as ApproverScorecard;
  expect(demo.topReasons.map((r) => r.reason)).toContain('suppressions-added');
  mockRpc((cmd) => (cmd === 'read_approver_scorecard' ? demo : undefined));
  render(<AutoMerge project="/repo" />);
  expect(await screen.findByText(/added check suppressions \(2\)/)).toBeInTheDocument();
  expect(screen.queryByText(/suppressions-added/)).not.toBeInTheDocument();
});
