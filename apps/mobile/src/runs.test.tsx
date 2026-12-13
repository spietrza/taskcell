import type { ReactElement } from 'react';
import type { Credentials } from './credentials';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert, Linking } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { RunsScreen as Runs } from './RunsScreen';
import RunDetailRoute from '../app/(tabs)/runs/detail';
import { HubProvider } from './hubContext';
import { MAX_LINES, diffSummary, fallbackTitle } from './runs';

const creds: Credentials = { url: 'http://hub.local:4317', token: 't', kind: 'owner' };
const METRICS = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 47, left: 0, right: 0, bottom: 34 } };
const DIFF = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n+x\n+y\n-z\ndiff --git a/b b/b\n--- a/b\n+++ b/b\n+w\n';
const run = { repoPath: '/r', repoName: 'o/r', taskId: 'gh-3', timestamp: '2026-07-06T09:00:00Z', stages: ['implementer'], totalCostUsd: 0.42, anyFailed: false, prUrl: 'https://github.com/o/r/pull/3' };
/** The hub derives the outcome; the fixtures state the words these tests read. */
const withOutcome = <T extends { anyFailed: boolean; prUrl?: string | undefined; stoppedBy?: string }>(r: T) => ({ ...r, outcome: { state: r.stoppedBy !== undefined ? 'stopped: provider limit' : r.anyFailed ? 'failed' : r.prUrl !== undefined ? 'PR open' : 'passed', place: { at: 5, failed: r.anyFailed } } });

const mockPush = jest.fn();
let mockTitle: unknown;
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush }),
  useLocalSearchParams: () => (mockPush.mock.calls.at(-1)![0] as { params: unknown }).params,
  Stack: { Screen: ({ options }: { options: { title?: string } }) => ((mockTitle = options.title), null) },
}));
jest.mock('./session', () => ({ useSession: () => ({ credentials: { url: 'http://hub.local:4317', token: 't', kind: 'owner' } }) }));

afterEach(() => jest.restoreAllMocks());

type Hub = { fetchImpl: typeof fetch; emit: (f: string) => void; push: (n: number) => void; end: (ts?: string) => void; reads: () => number; reset: () => void };
function hub(): Hub {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let log: { id: number; ts: string; event: string; data: unknown }[] = [];
  let reads = 0;
  const add = (n: number): void => {
    for (let i = 0; i < n; i++) log.push({ id: log.length + 1, ts: new Date().toISOString(), event: 'note', data: `line ${log.length + 1}` });
  };
  const fetchImpl = (async (input: string, init?: { body?: string }) => {
    if (input.endsWith('/events')) return { ok: true, status: 200, body: new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) }) };
    const args = init?.body ? JSON.parse(init.body) : {};
    const reply = (result: unknown) => ({ status: 200, json: async () => ({ result }) });
    if (input.includes('list_runs_all')) return reply({ runs: [run, { ...run, taskId: 'gh-9', timestamp: '2026-07-07T09:00:00Z', anyFailed: true, prUrl: undefined }].map(withOutcome), failures: [] });
    if (input.includes('list_projects')) return reply([{ path: '/r', name: 'o/r' }]);
    if (input.includes('list_tasks_all')) return reply({ tasks: [{ id: 'gh-3', title: 'Fix it', repoPath: '/r', url: 'https://github.com/o/r/issues/3' }, { id: 'gh-5', title: 'Live one', repoPath: '/r', url: 'http://insecure/5' }], capped: false, failures: [] });
    if (input.includes('list_active')) return reply([{ taskId: 'gh-5', sessionFile: 's', lastActivityMs: Date.now() }]);
    if (input.includes('read_run_events')) {
      reads += 1;
      const after = args.after ?? 0;
      const events = log.filter((e) => e.id > after);
      return reply({ events, nextAfter: log.at(-1)?.id ?? after, hasMore: false, truncated: false });
    }
    if (input.includes('read_run')) return reply({ taskId: 'gh-3', timestamp: run.timestamp, stages: [{ record: { stage: 'implementer', completed: true, model: 'opus' }, diff: DIFF }], prUrl: 'https://github.com/o/r/pull/3', ...(args.taskId === 'gh-3' ? { summary: '- Added <script>alert(1)</script> x\n- Risk: low' } : {}), diffUrl: args.taskId === 'gh-9' ? 'https://github.com/o/r/pull/9/files' : 'http://insecure/x', ciUrl: 'https://ci/x' });
    return reply(null);
  }) as unknown as typeof fetch;
  return {
    fetchImpl,
    emit: (f) => controller.enqueue(new TextEncoder().encode(f)),
    push: (n) => add(n),
    end: (ts = new Date().toISOString()) => void log.push({ id: log.length + 1, ts, event: 'api:event', data: { runId: 'x', event: { type: 'run-end' } } }),
    reads: () => reads,
    reset: () => void (log = []),
  };
}
let current: typeof fetch;
const renderRuns = (fetchImpl: typeof fetch): ReturnType<typeof render> =>
  render(<SafeAreaProvider initialMetrics={METRICS}><RunsScreen credentials={creds} fetchImpl={(current = fetchImpl)} /></SafeAreaProvider>);
/** Tap a run's row, then show the pushed detail screen it navigates to. */
const openRun = async (title: string): Promise<void> => {
  await fireEvent.press(await screen.findByText(title));
  expect((mockPush.mock.calls.at(-1)![0] as { pathname: string }).pathname).toBe('/runs/detail');
  await screen.rerender(<SafeAreaProvider initialMetrics={METRICS}><HubProvider credentials={creds} fetchImpl={current}><RunDetailRoute /></HubProvider></SafeAreaProvider>);
  expect(mockTitle).toBe(title);
};

test('active runs are listed above finished ones with title, repo, status, cost and age', async () => {
  await renderRuns(hub().fetchImpl);
  const live = await screen.findByText('Live one');
  const fin = screen.getByText('Fix it');
  const titles = screen.getAllByText(/^(Live one|Fix it|#9 · o\/r)$/).map((n) => n.props.children);
  expect(titles.indexOf('Live one')).toBe(0);
  expect(live).toBeTruthy();
  expect(fin).toBeTruthy();
  expect(screen.getByText(/o\/r · running · \d+s ago/)).toBeTruthy();
  expect(screen.getByText(/o\/r · PR open · \$0\.42 · /)).toBeTruthy();
  expect(screen.getByText('#9 · o/r')).toBeTruthy();
});

test('unreachable hub says so', async () => {
  await renderRuns((async () => { throw new Error('Network request failed'); }) as unknown as typeof fetch);
  expect(await screen.findByText('Hub unreachable')).toBeTruthy();
});

test('an empty hub says no runs yet', async () => {
  const empty = (async (input: string) => ({ status: 200, json: async () => ({ result: input.includes('list_runs_all') ? { runs: [], failures: [] } : input.includes('list_tasks_all') ? { tasks: [], capped: false, failures: [] } : [] }) })) as unknown as typeof fetch;
  await renderRuns(empty);
  expect(await screen.findByText('No runs yet')).toBeTruthy();
});

test('active run view appends lines, stays bounded and stops when the run ends', async () => {
  const h = hub();
  h.push(3);
  await renderRuns(h.fetchImpl);
  await openRun('Live one');
  expect(await screen.findByText(/note "?line 3/)).toBeTruthy();
  expect(screen.getByText('Live transcript')).toBeTruthy();
  h.push(80);
  await act(async () => h.emit('event: vanguard:changed\ndata: "/r"\n\n'));
  await waitFor(() => expect(screen.getByText(/line 83/)).toBeTruthy());
  expect(screen.queryByText(/line 3"?$/)).toBeNull();
  expect(screen.getAllByText(/note|run-end/).length).toBeLessThanOrEqual(MAX_LINES);
  h.end();
  await act(async () => h.emit('event: vanguard:changed\ndata: "/r"\n\n'));
  await waitFor(() => expect(screen.getByText('Transcript (run ended)')).toBeTruthy());
  expect(screen.getByText('ended')).toBeTruthy();
});

test('an older run\'s ended log does not end the active run; its own log is read from the start', async () => {
  const h = hub();
  h.push(2);
  h.end('2026-07-06T10:01:00Z');
  await renderRuns(h.fetchImpl);
  await openRun('Live one');
  await waitFor(() => expect(h.reads()).toBeGreaterThan(0));
  expect(screen.getByText('Live transcript')).toBeTruthy();
  expect(screen.getByText('running')).toBeTruthy();
  expect(screen.getByText('No events yet.')).toBeTruthy();
  h.reset();
  h.push(1);
  await act(async () => h.emit('event: vanguard:changed\ndata: "/r"\n\n'));
  expect(await screen.findByText(/note "?line 1/)).toBeTruthy();
  expect(screen.getByText('running')).toBeTruthy();
});

test('the run view reads only on events for its run', async () => {
  const h = hub();
  h.push(1);
  await renderRuns(h.fetchImpl);
  await openRun('Live one');
  expect(await screen.findByText(/note "?line 1/)).toBeTruthy();
  await waitFor(() => expect(h.reads()).toBeGreaterThan(0));
  const before = h.reads();
  await act(async () => h.emit('event: vanguard:changed\ndata: "/other"\n\n'));
  await act(async () => h.emit('event: api:event\ndata: {"runId":"y","event":{"type":"stage-start"}}\n\n'));
  expect(h.reads()).toBe(before);
  await act(async () => h.emit('event: api:event\ndata: {"runId":"y","event":{"type":"run-start","taskId":"gh-5"}}\n\n'));
  await waitFor(() => expect(h.reads()).toBe(before + 1));
  await act(async () => h.emit('event: api:event\ndata: {"runId":"y","event":{"type":"stage-start"}}\n\n'));
  await waitFor(() => expect(h.reads()).toBe(before + 2));
});

test('an active run view offers no link for a non-https issue url', async () => {
  const h = hub();
  await renderRuns(h.fetchImpl);
  await openRun('Live one');
  await waitFor(() => expect(h.reads()).toBeGreaterThan(0));
  expect(screen.queryByText('Open issue')).toBeNull();
});

test('finished run view shows the timeline, diff summary and https links only', async () => {
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined as never);
  await renderRuns(hub().fetchImpl);
  await openRun('Fix it');
  expect(await screen.findByText('2 files changed, +3 −1')).toBeTruthy();
  expect(screen.getByText('implementer: completed · opus')).toBeTruthy();
  expect(screen.getByText(/^o\/r · \$0.42 · /)).toBeTruthy();
  expect(screen.queryByText('Open files changed')).toBeNull();
  await fireEvent.press(screen.getByText('Open pull request'));
  expect(open).toHaveBeenCalledWith('https://github.com/o/r/pull/3');
  expect(screen.getByText('Open CI run')).toBeTruthy();
  await fireEvent.press(screen.getByText('Open issue'));
  expect(open).toHaveBeenCalledWith('https://github.com/o/r/issues/3');
});

test('a finished run opens its https files-changed page', async () => {
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined as never);
  await renderRuns(hub().fetchImpl);
  await openRun('#9 · o/r');
  await fireEvent.press(await screen.findByText('Open files changed'));
  expect(open).toHaveBeenCalledWith('https://github.com/o/r/pull/9/files');
});

test('the run detail route says when the hub has rejected the session', async () => {
  const dead = (async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'invalid hub token' } }) })) as unknown as typeof fetch;
  await renderRuns(hub().fetchImpl);
  await fireEvent.press(await screen.findByText('Fix it'));
  await screen.rerender(<SafeAreaProvider initialMetrics={METRICS}><HubProvider credentials={creds} fetchImpl={dead}><RunDetailRoute /></HubProvider></SafeAreaProvider>);
  expect(await screen.findByText('Token rejected, reconnect in Settings.')).toBeTruthy();
  expect(screen.getByTestId('run-view')).toBeTruthy();
});

test('a run detail opened with an unknown id shows no crash and no data', async () => {
  mockPush({ pathname: '/runs/detail', params: { id: 'nope' } });
  await render(<SafeAreaProvider initialMetrics={METRICS}><HubProvider credentials={creds}><RunDetailRoute /></HubProvider></SafeAreaProvider>);
  expect(screen.queryByTestId('run-view')).toBeNull();
});

test('the run view shows the summary as plain text; a run without one shows no summary block', async () => {
  await renderRuns(hub().fetchImpl);
  await openRun('Fix it');
  expect(await screen.findByText('Summary')).toBeTruthy();
  expect(screen.getByText('• Added <script>alert(1)</script> x')).toBeTruthy();
  expect(screen.getByText('• Risk: low')).toBeTruthy();
});

test('a run without a summary shows no summary block', async () => {
  await renderRuns(hub().fetchImpl);
  await openRun('#9 · o/r');
  expect(await screen.findByText('Timeline')).toBeTruthy();
  expect(screen.queryByText('Summary')).toBeNull();
});

test('diffSummary counts files and changed lines of the last diff', () => {
  expect(diffSummary([{ record: {} as never, diff: DIFF }])).toEqual({ files: 2, added: 3, removed: 1 });
  expect(diffSummary([{ record: {} as never }])).toBeNull();
});


const runsHub = (runs: unknown[], caps: unknown, retry: { refuse?: string }): { fetchImpl: typeof fetch; calls: { cmd: string; args: unknown }[] } => {
  const calls: { cmd: string; args: unknown }[] = [];
  const fetchImpl = (async (input: string, init?: { body?: string }) => {
    const cmd = input.split('/rpc/')[1] ?? '';
    const reply = (result: unknown) => ({ status: 200, json: async () => ({ result }) });
    if (input.endsWith('/events')) return { ok: false, status: 404, body: null };
    if (cmd === 'list_runs_all') return reply({ runs: (runs as Parameters<typeof withOutcome>[0][]).map(withOutcome), failures: [] });
    if (cmd === 'list_tasks_all') return reply({ tasks: [], capped: false, failures: [] });
    if (cmd === 'list_projects') return reply([]);
    if (cmd === 'caller_capabilities') return reply(caps);
    if (cmd === 'read_run') return reply({ taskId: 'x', timestamp: run.timestamp, stages: [] });
    calls.push({ cmd, args: JSON.parse(init?.body ?? '{}') });
    return retry.refuse ? { status: 400, json: async () => ({ error: { message: retry.refuse } }) } : reply({ label: 'x' });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
};
const ALLOW = { project: { canStartTask: { allowed: true } } };
const confirmWith = (label: string) =>
  jest.spyOn(Alert, 'alert').mockImplementation((...a: unknown[]) => (a[2] as { text: string; onPress?: () => void }[]).find((x) => x.text === label)?.onPress?.());

test.each([
  ['gh-9', { stoppedBy: 'rate-limit' }, 'retry_paused_task', { repoPath: '/r', number: 9 }],
  ['hub-4', { anyFailed: true }, 'hub_task_retry', { repoPath: '/r', id: 'hub-4' }],
])('Re-run of %s calls %s after the dialog; cancel sends nothing', async (taskId, extra, cmd, args) => {
  const { fetchImpl, calls } = runsHub([{ ...run, taskId, prUrl: undefined, anyFailed: false, ...extra }], ALLOW, {});
  await renderRuns(fetchImpl);
  await openRun(fallbackTitle(taskId, 'o/r'));
  const alert = confirmWith('Cancel');
  await fireEvent.press(await screen.findByText('Re-run'));
  expect(alert.mock.calls[0]![1]).toBe(fallbackTitle(taskId, 'o/r'));
  expect(calls).toEqual([]);
  alert.mockRestore();
  confirmWith('Re-run');
  await fireEvent.press(screen.getByText('Re-run'));
  await screen.findByText('Re-run requested.');
  expect(calls).toEqual([{ cmd, args }]);
});

test('Re-run shows a hub refusal; it is absent for a read-only caller and for runs the hub would refuse', async () => {
  const failedGh = { ...run, taskId: 'gh-9', prUrl: undefined, anyFailed: true };
  const refused = runsHub([{ ...run, taskId: 'hub-4', prUrl: undefined, anyFailed: true }], ALLOW, { refuse: 'not failed' });
  const first = await renderRuns(refused.fetchImpl);
  await openRun('hub-4');
  confirmWith('Re-run');
  await fireEvent.press(await screen.findByText('Re-run'));
  await screen.findByText(/not failed/);
  await first.unmount();
  const ro = runsHub([{ ...run, taskId: 'hub-4', prUrl: undefined, anyFailed: true }], { project: { canStartTask: { allowed: false } } }, {});
  const second = await renderRuns(ro.fetchImpl);
  await openRun('hub-4');
  await screen.findByText('failed');
  await waitFor(() => expect(screen.queryByText('Re-run')).toBeNull());
  await second.unmount();
  await renderRuns(runsHub([failedGh], ALLOW, {}).fetchImpl); // a failed (not paused) GitHub run
  await openRun('#9 · o/r');
  await screen.findByText('failed');
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.queryByText('Re-run')).toBeNull();
});

test.each(['gl-3', 'linear-ab12', 'o-r-7'])('a failed %s run offers no Re-run (no retry RPC accepts that id)', async (taskId) => {
  await renderRuns(runsHub([{ ...run, taskId, prUrl: undefined, anyFailed: true }], ALLOW, {}).fetchImpl);
  await openRun(fallbackTitle(taskId, 'o/r'));
  await screen.findByText('failed');
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.queryByText('Re-run')).toBeNull();
});

/** The screen inside the session's one hub connection, as the app provides it. */
function RunsScreen({ credentials, fetchImpl }: { credentials: Credentials; fetchImpl?: typeof fetch }): ReactElement {
  return (
    <HubProvider credentials={credentials} fetchImpl={fetchImpl}>
      <Runs />
    </HubProvider>
  );
}

test('run detail says "1 file changed" for a single file', async () => {
  const base = hub().fetchImpl;
  const one = (async (input: string, init?: { body?: string }) => {
    const res = await (base as unknown as (i: string, n?: unknown) => Promise<{ json?: () => Promise<{ result: { stages?: { diff?: string }[] } }> }>)(input, init);
    if (!input.includes('read_run') || input.includes('read_run_events') || !res.json) return res;
    const body = await res.json();
    body.result.stages = body.result.stages?.map((s) => ({ ...s, diff: DIFF.split('diff --git a/b')[0] }));
    return { ...res, json: async () => body };
  }) as unknown as typeof fetch;
  await renderRuns(one);
  await openRun('Fix it');
  expect(await screen.findByText('1 file changed, +2 −1')).toBeTruthy();
});

test.each([
  ['gh-x-y-35', '#35 · x-y'],
  ['gl-x-y-7', '#7 · x-y'],
  ['gh-35', '#35 · o/r'],
  ['hub-4', 'hub-4'],
])('a run whose task is not on the Board shows a readable title: %s', async (taskId, title) => {
  await renderRuns(runsHub([{ ...run, taskId, prUrl: undefined }], ALLOW, {}).fetchImpl);
  await screen.findByText(title);
  if (taskId !== title) expect(screen.queryByText(taskId)).toBeNull();
  await openRun(title);
  // The title is in the native header, not the body; the status pill proves the detail opened.
  await screen.findByText(/^(failed|PR open|passed)$/);
});
