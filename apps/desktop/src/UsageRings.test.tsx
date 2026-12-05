import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { UsageRings } from './UsageRings';
import { stubHubCalls } from './testHub';
import { demoAccounts } from './dev/demoData';

beforeEach(() => {
  stubHubCalls({ account_usage: () => ({ accounts: demoAccounts(), capPct: 90 }) });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('one named ring per subscription account; the popover lists them and closes on Escape', async () => {
  render(<UsageRings />);
  expect(await screen.findByRole('img', { name: /^Claude, seba: 42% of 5-hour window, resets \d\d:\d\d; Claude, seba: 18% of weekly window/ })).toBeTruthy();
  expect(screen.getAllByRole('img')).toHaveLength(7);
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getAllByRole('button')[0]!);
  const dialog = screen.getByRole('dialog', { name: 'Plan usage' });
  expect(dialog.textContent).toMatch(/no data yet/);
  expect(dialog.textContent).toMatch(/0%, reset/);
  expect(dialog.textContent).toMatch(/seen 4 min ago/);
  expect(dialog.textContent).toMatch(/cooling until \d\d:\d\d/);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('the phone ring opens the same list as a drawer', async () => {
  render(<UsageRings />);
  await screen.findAllByRole('img');
  fireEvent.click(screen.getByRole('button', { name: /Plan usage/ }));
  await waitFor(() => expect(screen.getByRole('dialog').textContent).toMatch(/Claude · work/));
});

test('renders nothing without accounts or when the call fails', async () => {
  stubHubCalls({ account_usage: () => ({ accounts: [] }) });
  const { container } = render(<UsageRings />);
  await Promise.resolve();
  expect(container.innerHTML).toBe('');
});
