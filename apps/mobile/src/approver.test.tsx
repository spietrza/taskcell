import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Linking } from 'react-native';
import { ApproverSettings as Settings } from './ApproverMode';
import { HubProvider } from './hubContext';
import type { Credentials } from './credentials';

jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(async () => null), setItemAsync: jest.fn(), deleteItemAsync: jest.fn() }));

const creds: Credentials = { url: 'http://hub.local:4317', token: 't', kind: 'owner' };
const card = (o: object = {}) => ({ status: 'ok', period: '90d', mode: 'shadow', policyFound: true, actOffered: true, threshold: 20, judged: 10, approves: 5, escalates: 5, approvesRight: 5, approvesWrong: 0, approvesPending: 0, barMet: true, byRiskClass: [], topReasons: [], ...o });

function hub(c: object, write = true, setError?: string): { fetchImpl: typeof fetch; sets: unknown[] } {
  const sets: unknown[] = [];
  const fetchImpl = (async (input: string, init?: { body?: string }) => {
    if (input.endsWith('/events')) return { ok: false, status: 404, body: null };
    const cmd = input.split('/rpc/')[1]!;
    const reply = (result: unknown) => ({ status: 200, json: async () => ({ result }) });
    if (cmd === 'list_projects') return reply([{ path: '/r', name: 'o/r' }]);
    if (cmd === 'read_approver_scorecard') return reply(c);
    if (cmd === 'caller_capabilities') return reply({ project: { canChangeSettings: { allowed: write } } });
    if (cmd === 'set_approver_mode') {
      sets.push(JSON.parse(init!.body!));
      if (setError) return { status: 400, json: async () => ({ error: { message: setError } }) };
      return reply({ branch: 'b', prUrl: 'https://github.com/o/r/pull/9', mode: 'act' });
    }
    return reply(null);
  }) as unknown as typeof fetch;
  return { fetchImpl, sets };
}
const renderIt = async (fetchImpl: typeof fetch, current = 'Shadow') => {
  await render(<HubProvider credentials={creds} fetchImpl={fetchImpl}><Settings /></HubProvider>);
  await screen.findByText(`${current} (current)`);
};

test('shows the mode from the scorecard with explanations', async () => {
  await renderIt(hub(card()).fetchImpl);
  expect(screen.getByText(/Merges nothing\./)).toBeTruthy();
  expect(screen.getByLabelText('o/r: set Off')).toBeTruthy();
});

test('Act is hidden when not offered', async () => {
  await renderIt(hub(card({ actOffered: false })).fetchImpl);
  expect(screen.queryByLabelText('o/r: set Act')).toBeNull();
  expect(screen.getByText('Act')).toBeTruthy();
  expect(screen.getByText(/Merges the factory pull requests it approves/)).toBeTruthy();
});

test('a change opens a PR and shows its link; mode stays', async () => {
  const { fetchImpl, sets } = hub(card());
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true as never);
  await renderIt(fetchImpl);
  await fireEvent.press(screen.getByLabelText('o/r: set Act'));
  await fireEvent.press(await screen.findByText('https://github.com/o/r/pull/9'));
  expect(sets).toEqual([{ repoPath: '/r', mode: 'act' }]);
  expect(open).toHaveBeenCalledWith('https://github.com/o/r/pull/9');
  expect(screen.getByText('Shadow (current)')).toBeTruthy();
});

test('Act below the bar needs confirmation', async () => {
  const { fetchImpl, sets } = hub(card({ barMet: false }));
  await renderIt(fetchImpl);
  await fireEvent.press(screen.getByLabelText('o/r: set Act'));
  await screen.findByText(/The bar is not met/);
  expect(sets).toEqual([]);
  await fireEvent.press(screen.getByText('Turn Act on anyway'));
  await waitFor(() => expect(sets).toEqual([{ repoPath: '/r', mode: 'act', confirmBelowBar: true }]));
});

test('read-only without write access', async () => {
  await renderIt(hub(card(), false).fetchImpl);
  await waitFor(() => expect(screen.queryByLabelText('o/r: set Off')).toBeNull());
  expect(screen.getByText('You cannot change this setting.')).toBeTruthy();
});

test('a hub error is shown', async () => {
  await renderIt(hub(card(), true, 'act refused').fetchImpl);
  await fireEvent.press(screen.getByLabelText('o/r: set Off'));
  expect(await screen.findByText('act refused')).toBeTruthy();
});

test('the current mode comes from the scorecard', async () => {
  await renderIt(hub(card({ mode: 'act' })).fetchImpl, 'Act');
  expect(screen.queryByText('Shadow (current)')).toBeNull();
  expect(screen.getByLabelText('o/r: set Shadow')).toBeTruthy();
});

test('a failed capability read stays read-only and shows the error', async () => {
  const base = hub(card()).fetchImpl;
  const fetchImpl = (async (input: string, init?: unknown) =>
    input.endsWith('/rpc/caller_capabilities') ? { status: 500, json: async () => ({ error: { message: 'caps down' } }) } : (base as any)(input, init)) as unknown as typeof fetch;
  await renderIt(fetchImpl);
  expect(await screen.findByText('caps down')).toBeTruthy();
  expect(screen.queryByLabelText('o/r: set Off')).toBeNull();
});

test('no edit controls before capabilities are known', async () => {
  const base = hub(card()).fetchImpl;
  const fetchImpl = (async (input: string, init?: unknown) =>
    input.endsWith('/rpc/caller_capabilities') ? new Promise(() => undefined) : (base as any)(input, init)) as unknown as typeof fetch;
  await renderIt(fetchImpl);
  expect(screen.queryByLabelText('o/r: set Off')).toBeNull();
});

function liveHub(caps: () => unknown): { fetchImpl: typeof fetch; changed: () => void } {
  const base = hub(card({ barMet: false })).fetchImpl;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const fetchImpl = (async (input: string, init?: unknown) => {
    if (input.endsWith('/events')) return { ok: true, status: 200, body: new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) }) };
    if (input.endsWith('/rpc/caller_capabilities')) return caps();
    return (base as any)(input, init);
  }) as unknown as typeof fetch;
  return { fetchImpl, changed: () => controller.enqueue(new TextEncoder().encode('event: vanguard:changed\ndata: "/r"\n\n')) };
}
const capsReply = (allowed: boolean) => ({ status: 200, json: async () => ({ result: { project: { canChangeSettings: { allowed } } } }) });

test('a failed capability refresh turns the controls off', async () => {
  let fail = false;
  const { fetchImpl, changed } = liveHub(() => (fail ? { status: 500, json: async () => ({ error: { message: 'caps down' } }) } : capsReply(true)));
  await renderIt(fetchImpl);
  await screen.findByLabelText('o/r: set Off');
  fail = true;
  changed();
  expect(await screen.findByText('caps down')).toBeTruthy();
  expect(screen.queryByLabelText('o/r: set Off')).toBeNull();
});

test('a denial after the confirmation opens removes it', async () => {
  let allowed = true;
  const { fetchImpl, changed } = liveHub(() => capsReply(allowed));
  await renderIt(fetchImpl);
  await fireEvent.press(await screen.findByLabelText('o/r: set Act'));
  await screen.findByText('Turn Act on anyway');
  allowed = false;
  changed();
  await screen.findByText('You cannot change this setting.');
  expect(screen.queryByText('Turn Act on anyway')).toBeNull();
});

test('a capability error is shown while the scorecard is still loading', async () => {
  const fetchImpl = (async (input: string) => {
    if (input.endsWith('/events')) return { ok: false, status: 404, body: null };
    const cmd = input.split('/rpc/')[1]!;
    if (cmd === 'list_projects') return { status: 200, json: async () => ({ result: [{ path: '/r', name: 'o/r' }] }) };
    if (cmd === 'caller_capabilities') return { status: 500, json: async () => ({ error: { message: 'caps failed' } }) };
    return new Promise(() => undefined);
  }) as unknown as typeof fetch;
  await render(<HubProvider credentials={creds} fetchImpl={fetchImpl}><Settings /></HubProvider>);
  expect(await screen.findByText('caps failed')).toBeTruthy();
  expect(screen.getByText('Loading…')).toBeTruthy();
});
