import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../ipc', () => ({ listTasksAll: vi.fn(), callerCapabilities: vi.fn(async () => ({})) }));
import { callerCapabilities } from '../../ipc';
import { stubHubCalls, type HubCall } from '../../testHub';
import { PausedPanel, TaskDetailPaused, retryKind, retryWords } from './paused';

const listTasks = vi.fn<HubCall<'list_tasks'>>();
const retryPausedTask = vi.fn<HubCall<'retry_paused_task'>>();
let hubCall: ReturnType<typeof stubHubCalls>;

beforeEach(() => {
  vi.clearAllMocks();
  retryPausedTask.mockResolvedValue({ label: 'ready for agent' });
  hubCall = stubHubCalls({ list_tasks: listTasks, retry_paused_task: retryPausedTask });
});
afterEach(() => vi.restoreAllMocks());

test('the detail shows the state and Retry now calls the hub with the issue number', async () => {
  render(<PausedPanel repoPath="/r" task={{ id: 'gh-7', paused: { reason: 'provider-limit' } }} />);
  expect(screen.getByText('Paused: provider limit')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry now' }));
  await waitFor(() => expect(hubCall).toHaveBeenCalledWith('retry_paused_task', { repoPath: '/r', number: 7 }));
});

test('Retry now is not offered for a card that is not a GitHub issue', () => {
  render(<PausedPanel repoPath="/r" task={{ id: 'linear-dev-7', paused: { reason: 'provider-limit' } }} />);
  expect(screen.queryByRole('button', { name: 'Retry now' })).toBeNull();
});

test('Retry now is closed, with the reason, when the hub refuses remote writes', async () => {
  vi.mocked(callerCapabilities).mockResolvedValueOnce({ project: { canStartTask: { allowed: false, reason: 'the hub refuses remote writes' } } } as never);
  render(<PausedPanel repoPath="/r" task={{ id: 'gh-7', paused: { reason: 'provider-limit' } }} />);
  const button = screen.getByRole('button', { name: 'Retry now' });
  await waitFor(() => expect(button).toBeDisabled());
  expect(button).toHaveAttribute('title', 'the hub refuses remote writes');
});

test('a refusal shows inline', async () => {
  retryPausedTask.mockRejectedValueOnce(new Error('#7 is closed'));
  render(<PausedPanel repoPath="/r" task={{ id: 'gh-7', paused: { reason: 'provider-limit' } }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Retry now' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('#7 is closed');
});

test('the task detail re-reads and clears its paused panel after a retry', async () => {
  listTasks
    .mockResolvedValueOnce({ tasks: [{ id: 'gh-7', title: 't', column: 'queued', state: '', paused: { reason: 'provider-limit' } }], capped: false })
    .mockResolvedValueOnce({ tasks: [{ id: 'gh-7', title: 't', column: 'queued', state: 'ready for agent' }], capped: false });
  render(<TaskDetailPaused project="/r" taskId="gh-7" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Retry now' }));
  await waitFor(() => expect(listTasks).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByText('Paused: provider limit')).toBeNull());
});

test('retry wording includes the date when the retry is not today', () => {
  const now = new Date(2026, 10, 14, 10, 0).getTime();
  const tomorrow = new Date(2026, 10, 15, 9, 0).getTime();
  expect(retryWords({ reason: 'provider-limit', until: new Date(tomorrow).toISOString() }, now)).toBe(
    `after ${new Date(tomorrow).toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${new Date(tomorrow).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
  );
});

test('retryKind: no resume path, waiting, soon and overdue', () => {
  const now = Date.parse('2026-11-14T12:00:00Z');
  const at = (minutesAgo: number): string => new Date(now - minutesAgo * 60_000).toISOString();
  expect(retryKind({ reason: 'provider-limit', until: at(-10) }, now)).toBe('not-retried');
  expect(retryKind({ reason: 'provider-limit', autoRetry: true, until: at(-10) }, now)).toBe('waiting');
  expect(retryKind({ reason: 'provider-limit', autoRetry: true, until: at(29) }, now)).toBe('waiting');
  expect(retryKind({ reason: 'provider-limit', autoRetry: true, until: at(31) }, now)).toBe('overdue');
  expect(retryWords({ reason: 'provider-limit', autoRetry: true, until: at(5) }, now)).toBe('soon');
});

test('a card without a resume path offers Retry now and says it will not retry on its own', () => {
  render(<PausedPanel repoPath="/r" task={{ id: 'gh-7', paused: { reason: 'provider-limit' } }} />);
  expect(screen.getByText('will not be retried on its own')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Retry now' })).toBeInTheDocument();
});
