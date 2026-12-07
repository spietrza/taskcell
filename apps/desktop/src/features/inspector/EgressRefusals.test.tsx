import { test, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const call = vi.fn();
const caps = vi.fn();
vi.mock('../../transport', () => ({ hub: () => ({ call }) }));
vi.mock('../../ipc', () => ({ callerCapabilities: () => caps() }));

import { EgressRefusals } from './EgressRefusals';

beforeEach(() => {
  call.mockReset();
  call.mockImplementation(async (cmd: string) => (cmd === 'list_egress_hosts' ? { hosts: [{ host: 'old.example.com', addedAt: 'x', addedBy: 'o', unused: true }], unusedDays: 30 } : undefined));
});

test('lists refused hosts and lets an owner allow one after confirming', async () => {
  caps.mockResolvedValue({ owner: true });
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<EgressRefusals project="/r" refused={[{ host: 'mirror.example.com', port: 443, count: 3 }]} />);
  expect(screen.getByText('mirror.example.com:443')).toBeInTheDocument();
  fireEvent.click(await screen.findByRole('button', { name: 'Allow for this project' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('allow_egress_host', { repoPath: '/r', host: 'mirror.example.com' }));
  expect(screen.getByText('old.example.com')).toBeInTheDocument();
});

test('a member sees refused hosts but no allow or remove button', async () => {
  caps.mockResolvedValue({ owner: false });
  render(<EgressRefusals project="/r" refused={[{ host: 'mirror.example.com', port: 443, count: 1 }]} />);
  expect(await screen.findByText('old.example.com')).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
});
