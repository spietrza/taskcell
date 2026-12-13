import type { ReactElement } from 'react';
import type { Credentials } from './credentials';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Linking } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { BoardScreen as Board, CardDetail } from './BoardScreen';
import CardDetailRoute from '../app/(tabs)/board/detail';
import { light } from './theme';
import { HubProvider } from './hubContext';
import { switchSession } from './openItem';
import { COLUMNS, failureText, toCards, type HubTask } from './board';

const creds: Credentials = { url: 'http://hub.local:4317', token: 't', kind: 'owner' };
const METRICS = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 47, left: 0, right: 0, bottom: 34 } };
const mockPush = jest.fn();
const mockBack = jest.fn();
let mockTitle: unknown;
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush, back: mockBack, canGoBack: () => true }),
  useLocalSearchParams: () => (mockPush.mock.calls.at(-1)![0] as { params: unknown }).params,
  Stack: { Screen: ({ options }: { options: { title?: string } }) => ((mockTitle = options.title), null) },
}));
let mockCredentials: Credentials | null = creds;
jest.mock('./session', () => ({ useSession: () => ({ credentials: mockCredentials }) }));
beforeEach(() => void (mockCredentials = creds));
const NOW = Date.parse('2026-07-06T12:00:00Z');
const task = (o: Partial<HubTask>): HubTask => ({ id: 'gh-1', title: 'T', column: 'queued', state: 'ready', repoPath: '/r', repoName: 'o/r', ...o });
const view = (at: number, run?: { state: string; prUrl?: string }) => ({ place: { at, failed: false }, ...(run ? { run: { ...run, taskId: 'gh-o-r-3', place: { at, failed: false }, timestamp: '2026-07-06T09:00:00Z' } } : {}) });
const TASKS: HubTask[] = [
  task({ id: 'gh-6', title: 'Merged one', column: 'done', view: view(6) }),
  task({ id: 'gh-3', title: 'In review', column: 'review', url: 'https://github.com/o/r/issues/3', labels: ['bug'], view: view(5, { state: 'PR open', prUrl: 'https://github.com/o/r/pull/3' }) }),
  task({ id: 'gh-2', title: 'Building', column: 'running', stage: 'implementer', view: view(2) }),
  task({ id: 'gh-1', title: 'Queued one', column: 'queued', view: view(0) }),
];

test('cards sit in the column of the place the hub sent, in the desktop\'s order', () => {
  expect(COLUMNS.map((c) => c.label)).toEqual(['Card', 'Spec', 'Cell', 'Gates', 'Review / PR', 'Done']);
  const cards = toCards([...TASKS, task({ id: 'gh-4', column: 'claimed', view: view(1) }), task({ id: 'gh-5', column: 'verify-failed', stage: 'verify', view: view(3) })], NOW);
  expect(cards.map((c) => [c.task.id, c.column])).toEqual([
    ['gh-1', 'card'], ['gh-4', 'spec'], ['gh-2', 'cell'], ['gh-5', 'gates'], ['gh-3', 'review'], ['gh-6', 'done'],
  ]);
  const review = cards.find((c) => c.task.id === 'gh-3')!;
  expect(review.prUrl).toBe('https://github.com/o/r/pull/3');
  expect(review.age).toBe('3h ago');
});

test('a card without a run shows its tracker state; one with a run shows the hub\'s state word', () => {
  const [a, b] = toCards([task({ id: 'gh-3', column: 'review', view: view(4) }), task({ id: 'gh-4', column: 'done', view: view(6, { state: 'merged', prUrl: 'https://github.com/o/r/pull/4' }) })], NOW);
  expect([a!.status, a!.runStatus, a!.prUrl]).toEqual(['ready', null, null]);
  expect([b!.status, b!.runStatus, b!.prUrl]).toEqual(['merged', 'merged', 'https://github.com/o/r/pull/4']);
});

test('non-https links are dropped', () => {
  const [c] = toCards([task({ url: 'javascript:alert(1)', column: 'review', view: view(5, { state: 'PR open', prUrl: 'http://x' }) })], NOW);
  expect(c!.issueUrl).toBeNull();
  expect(c!.prUrl).toBeNull();
});

/** A fake hub: tasks/runs answers, optional failure, a feedable /events stream, a read counter. */
function hub(): { fetchImpl: typeof fetch; reads: () => number; emit: (f: string) => void; failNext: () => void } {
  let reads = 0;
  let fail = false;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const fetchImpl = (async (input: string, init?: { body?: string }) => {
    if (input.endsWith('/events')) return { ok: true, status: 200, body: new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) }) };
    if (input.includes('list_tasks_all')) {
      reads += 1;
      if (fail) throw new Error('Network request failed');
      return { status: 200, json: async () => ({ result: { tasks: TASKS, capped: false, failures: [] } }) };
    }
    if (input.includes('read_run')) return JSON.parse(init?.body ?? '{}').taskId !== 'gh-o-r-3' ? { status: 200, json: async () => ({ result: { stages: [] } }) } :  { status: 200, json: async () => ({ result: { stages: [], summary: '- Changed the <b>card</b>' } }) };
    return { status: 200, json: async () => ({ result: {} }) };
  }) as unknown as typeof fetch;
  return { fetchImpl, reads: () => reads, emit: (f) => controller.enqueue(new TextEncoder().encode(f)), failNext: () => void (fail = true) };
}
const frame = (name: string): string => `event: ${name}\ndata: "/r"\n\n`;
let current: typeof fetch;
const renderBoard = (fetchImpl: typeof fetch): ReturnType<typeof render> =>
  render(<SafeAreaProvider initialMetrics={METRICS}><BoardScreen credentials={creds} fetchImpl={(current = fetchImpl)} /></SafeAreaProvider>);
/** Tap a card, then show the pushed detail screen it navigates to. */
const openCard = async (title: string): Promise<void> => {
  await fireEvent.press(await screen.findByText(title));
  expect((mockPush.mock.calls.at(-1)![0] as { pathname: string }).pathname).toBe('/board/detail');
  // The pushed route resolves the card from the list's own data: it sends no board read of its own.
  const live = current as unknown as (i: string, n?: unknown) => Promise<unknown>;
  let boardReads = 0;
  const counting = ((input: string, init?: unknown) => ((boardReads += input.includes('list_tasks_all') ? 1 : 0), live(input, init))) as unknown as typeof fetch;
  await screen.rerender(route(counting));
  expect(mockTitle).toBe(title);
  await screen.findByTestId('card-view');
  await new Promise((r) => setTimeout(r, 50));
  expect(boardReads).toBe(0);
};
const route = (fetchImpl?: typeof fetch): ReactElement => (
  <SafeAreaProvider initialMetrics={METRICS}><HubProvider credentials={creds} {...(fetchImpl ? { fetchImpl } : {})}><CardDetailRoute /></HubProvider></SafeAreaProvider>
);

test('an opened card is shown only to the session that opened it; a session switch drops it', async () => {
  await renderBoard(hub().fetchImpl);
  await fireEvent.press(await screen.findByText(/Review \/ PR 1/));
  await openCard('In review');
  mockCredentials = { url: 'http://hub.local:4317', token: 'other', kind: 'member', name: 'Eve' };
  await screen.rerender(route());
  expect(screen.queryByTestId('card-view')).toBeNull();
  expect(mockTitle).toBe('Card');
  await screen.unmount();
  switchSession(mockCredentials); // what SessionProvider does on the credential change
  mockCredentials = creds;
  await render(route());
  expect(screen.queryByTestId('card-view')).toBeNull();
});

test('an opened card is released with its route', async () => {
  await renderBoard(hub().fetchImpl);
  await fireEvent.press(await screen.findByText(/Review \/ PR 1/));
  await openCard('In review');
  await screen.unmount();
  await render(route());
  expect(screen.queryByTestId('card-view')).toBeNull();
});

test('the card detail route says when the hub has rejected the session', async () => {
  const dead = (async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'invalid hub token' } }) })) as unknown as typeof fetch;
  await renderBoard(hub().fetchImpl);
  await fireEvent.press(await screen.findByText(/Review \/ PR 1/));
  await fireEvent.press(await screen.findByText('In review'));
  await screen.rerender(route(dead));
  expect(await screen.findByText('Token rejected, reconnect in Settings.')).toBeTruthy();
  expect(screen.getByTestId('card-view')).toBeTruthy();
});

test('card view shows title, repository, status, https links and latest run', async () => {
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined as never);
  await renderBoard(hub().fetchImpl);
  await fireEvent.press(await screen.findByText(/Review \/ PR 1/));
  await openCard('In review');
  expect(await screen.findByText('Review / PR')).toBeTruthy();
  expect(screen.getByText(/^o\/r · /)).toBeTruthy();
  expect(screen.getByText('Latest run: PR open')).toBeTruthy();
  expect(screen.getByText('Labels: bug')).toBeTruthy();
  await fireEvent.press(screen.getByText('Open issue'));
  expect(open).toHaveBeenCalledWith('https://github.com/o/r/issues/3');
  await fireEvent.press(screen.getByText('Open pull request'));
  expect(open).toHaveBeenCalledWith('https://github.com/o/r/pull/3');
});

test('a running card shows the running colour even when its previous run failed', async () => {
  const [card] = toCards([task({ id: 'gh-2', title: 'Building', column: 'running', view: view(2, { state: 'failed' }) })], NOW);
  await render(<SafeAreaProvider initialMetrics={METRICS}><HubProvider credentials={creds}><CardDetail card={card!} /></HubProvider></SafeAreaProvider>);
  expect(screen.getByText('Cell').props.style.color).toBe(light.primary);
});

const PR_ITEM = { id: 'o/r#3', kind: 'pr' as const, number: 3, repoSlug: 'o/r', title: 'In review', url: 'https://github.com/o/r/pull/3', reason: 'taskcell:needs-human-review' };

test('a PR awaiting review shows the needs-you colour, not the PR-open one', async () => {
  const [card] = toCards([task({ id: 'gh-3', title: 'In review', column: 'review', view: { ...view(5, { state: 'PR open', prUrl: PR_ITEM.url }), waiting: PR_ITEM } })], NOW);
  await render(<SafeAreaProvider initialMetrics={METRICS}><HubProvider credentials={creds}><CardDetail card={card!} /></HubProvider></SafeAreaProvider>);
  expect(screen.getByText('Review / PR').props.style.color).toBe(light.warning);
});

test('an open card detail follows the board\'s reads: a hub update shows while it is open', async () => {
  const h = hub();
  const original = TASKS[1]!;
  try {
    await renderBoard(h.fetchImpl);
    await fireEvent.press(await screen.findByText(/Review \/ PR 1/));
    await fireEvent.press(await screen.findByText('In review'));
    // The pushed detail sits above the still-mounted board, both in the session's one hub connection.
    await screen.rerender(
      <SafeAreaProvider initialMetrics={METRICS}>
        <HubProvider credentials={creds} fetchImpl={h.fetchImpl}><Board /><CardDetailRoute /></HubProvider>
      </SafeAreaProvider>,
    );
    const detail = await screen.findByTestId('card-view');
    expect(within(detail).getByText('Latest run: PR open')).toBeTruthy();
    expect(within(detail).getByText('Review / PR').props.style.color).toBe(light.caption);
    TASKS[1] = { ...original, title: 'In review (updated)', view: { ...view(5, { state: 'passed', prUrl: PR_ITEM.url }), waiting: PR_ITEM } };
    h.emit(frame('vanguard:changed'));
    expect(await within(screen.getByTestId('card-view')).findByText('Latest run: passed')).toBeTruthy();
    expect(within(screen.getByTestId('card-view')).getByText('Review / PR').props.style.color).toBe(light.warning);
    expect(mockTitle).toBe('In review (updated)');
  } finally {
    TASKS[1] = original;
  }
});

test('an open card detail closes when the board\'s next read no longer has the card', async () => {
  const h = hub();
  const original = [...TASKS];
  try {
    await renderBoard(h.fetchImpl);
    await fireEvent.press(await screen.findByText(/Review \/ PR 1/));
    await fireEvent.press(await screen.findByText('In review'));
    await screen.rerender(
      <SafeAreaProvider initialMetrics={METRICS}>
        <HubProvider credentials={creds} fetchImpl={h.fetchImpl}><Board /><CardDetailRoute /></HubProvider>
      </SafeAreaProvider>,
    );
    expect(await screen.findByTestId('card-view')).toBeTruthy();
    mockBack.mockClear();
    TASKS.splice(1, 1);
    h.emit(frame('vanguard:changed'));
    await waitFor(() => expect(screen.queryByTestId('card-view')).toBeNull());
    expect(mockBack).toHaveBeenCalled();
  } finally {
    TASKS.splice(0, TASKS.length, ...original);
  }
});

test('card view shows the latest run\'s summary as text; a card without a run shows none', async () => {
  await renderBoard(hub().fetchImpl);
  await fireEvent.press(await screen.findByText(/Review \/ PR 1/));
  await openCard('In review');
  expect(await screen.findByText('• Changed the <b>card</b>')).toBeTruthy();
  await screen.rerender(<SafeAreaProvider initialMetrics={METRICS}><BoardScreen credentials={creds} fetchImpl={current} /></SafeAreaProvider>);
  await fireEvent.press(await screen.findByText(/Card 1/));
  await openCard('Queued one');
  await screen.findByText('Latest run: no run yet');
  expect(screen.queryByText('Summary')).toBeNull();
});

test('only vanguard:changed reloads, coalesced; a failed reload keeps the board', async () => {
  const h = hub();
  await renderBoard(h.fetchImpl);
  await screen.findByText('Queued one');
  expect(h.reads()).toBe(1);
  for (let i = 0; i < 50; i += 1) h.emit(frame('run-update'));
  await new Promise((r) => setTimeout(r, 50));
  expect(h.reads()).toBe(1);
  h.emit(Array.from({ length: 20 }, () => frame('vanguard:changed')).join(''));
  await waitFor(() => expect(h.reads()).toBeGreaterThan(1));
  await new Promise((r) => setTimeout(r, 100));
  expect(h.reads()).toBeLessThanOrEqual(3);
  h.failNext();
  h.emit(frame('vanguard:changed'));
  expect(await screen.findByText(/Could not refresh from .*Network request failed/)).toBeTruthy();
  expect(screen.getByText('Queued one')).toBeTruthy();
  expect(screen.queryByText('Hub unreachable')).toBeNull();
});

test('loading, empty and unreachable states', async () => {
  await renderBoard((() => new Promise(() => undefined)) as unknown as typeof fetch);
  expect(screen.getByText('Loading…')).toBeTruthy();
});

test('says so when there are no cards', async () => {
  const f = (async (input: string) => {
    if (input.endsWith('/events')) return { ok: false, status: 404, body: null };
    return { status: 200, json: async () => ({ result: input.includes('list_tasks_all') ? { tasks: [], capped: false, failures: [] } : { runs: [], failures: [] } }) };
  }) as unknown as typeof fetch;
  await renderBoard(f);
  expect(await screen.findByText('No cards yet')).toBeTruthy();
});

test('a repository without a task source is a setup hint, not a read error', async () => {
  const failures = [
    { repoPath: '/r/a', repoName: 'alpha', error: 'Set a Task Source in Settings to load the board.' },
    { repoPath: '/r/b', repoName: 'beta', error: 'gh: not logged in' },
  ];
  const f = (async (input: string) => {
    if (input.endsWith('/events')) return { ok: false, status: 404, body: null };
    return { status: 200, json: async () => ({ result: input.includes('list_tasks_all') ? { tasks: [], capped: false, failures } : { runs: [], failures: [] } }) };
  }) as unknown as typeof fetch;
  await renderBoard(f);
  fireEvent.press(await screen.findByText('1 repo has no card source'));
  expect(await screen.findByText(/No card source yet: alpha\./)).toBeTruthy();
  expect(screen.getByText('Could not read beta: gh: not logged in')).toBeTruthy();
  expect(screen.queryByText(/Could not read alpha/)).toBeNull();
});

test('notices collapse into one dismissible banner and empty stage chips are hidden', async () => {
  const failures = [{ repoPath: '/r/a', repoName: 'alpha', error: 'Set a Task Source in Settings to load the board.' }];
  const f = (async (input: string) => {
    if (input.endsWith('/events')) return { ok: false, status: 404, body: null };
    return { status: 200, json: async () => ({ result: input.includes('list_tasks_all') ? { tasks: [task({})], capped: true, failures } : { runs: [], failures: [] } }) };
  }) as unknown as typeof fetch;
  await renderBoard(f);
  const summary = await screen.findByText('1 repo has no card source · some cards missing');
  expect(summary.props.numberOfLines).toBe(1);
  expect(screen.queryByText(/Choose one in the hub's Settings/)).toBeNull();
  expect(screen.queryByText(/Some cards are missing/)).toBeNull();
  expect(screen.queryByText(/^No card source yet/)).toBeNull();
  fireEvent.press(summary);
  const detail = await screen.findByText(/No card source yet: alpha\..*Some cards are missing/);
  expect(detail.props.numberOfLines).toBeUndefined();
  expect(screen.queryByText('Spec 0')).toBeNull();
  expect(screen.queryByText('Gates 0')).toBeNull();
  fireEvent.press(screen.getByLabelText('Dismiss notice'));
  await waitFor(() => expect(screen.queryByText(/Some cards are missing/)).toBeNull());
  expect(screen.queryByText(/no card source/)).toBeNull();
  expect(screen.queryByLabelText('Dismiss notice')).toBeNull();
});

test('the selected stage chip stays even when empty, other empty chips are hidden', async () => {
  const f = (async (input: string) => {
    if (input.endsWith('/events')) return { ok: false, status: 404, body: null };
    return { status: 200, json: async () => ({ result: input.includes('list_tasks_all') ? { tasks: [], capped: false, failures: [] } : { runs: [], failures: [] } }) };
  }) as unknown as typeof fetch;
  await renderBoard(f);
  expect(await screen.findByText('Card 0')).toBeTruthy();
  for (const label of ['Spec 0', 'Cell 0', 'Gates 0', 'Review / PR 0', 'Done 0']) expect(screen.queryByText(label)).toBeNull();
});

test('says so when the hub is unreachable', async () => {
  const f = (async (input: string) => {
    if (input.endsWith('/events')) return { ok: false, status: 404, body: null };
    throw new Error('Network request failed');
  }) as unknown as typeof fetch;
  await renderBoard(f);
  expect(await screen.findByText('Hub unreachable')).toBeTruthy();
});

/** The screen inside the session's one hub connection, as the app provides it. */
function BoardScreen({ credentials, fetchImpl }: { credentials: Credentials; fetchImpl?: typeof fetch }): ReactElement {
  return (
    <HubProvider credentials={credentials} fetchImpl={fetchImpl}>
      <Board />
    </HubProvider>
  );
}

test('a project whose folder is gone gets a short notice with no path', async () => {
  const failures = [{ repoPath: '/tmp/x/smoke', repoName: 'smoke', error: 'repoPath does not exist: /tmp/x/smoke', kind: 'missing-repo' }];
  const f = (async (input: string) => {
    if (input.endsWith('/events')) return { ok: false, status: 404, body: null };
    return { status: 200, json: async () => ({ result: input.includes('list_tasks_all') ? { tasks: [], capped: false, failures } : { runs: [], failures: [] } }) };
  }) as unknown as typeof fetch;
  await renderBoard(f);
  expect(await screen.findByText("smoke's folder is missing. Remove the project under Projects on the hub's Home on the computer.")).toBeTruthy();
  expect(screen.queryByText(/repoPath|\/tmp/)).toBeNull();
});

test('a read failure other than a missing folder keeps the path when the repo has no name', () => {
  expect(failureText({ repoName: '', repoPath: '/r', error: 'tracker down' })).toBe('Could not read /r: tracker down');
  expect(failureText({ repoName: '', repoPath: '/r', error: 'gone', kind: 'missing-repo' })).toBe("A project's folder is missing. Remove the project under Projects on the hub's Home on the computer.");
});
