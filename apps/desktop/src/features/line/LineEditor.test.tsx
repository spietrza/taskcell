import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { LineEditor } from './LineEditor';
import { Settings } from '../settings/Settings';
import { NavGuardContext, createNavGuardRegistry, useDiscardGuard } from '../../navGuard';
import * as ipc from '../../ipc';
import { asCode } from './asCode';
import { STATIONS, STATION_SHORT } from '../../stations';
import { stubHubCalls, type HubCall, type HubCallHandlers } from '../../testHub';

vi.mock('../../ipc.js', () => ({
  callerCapabilities: vi.fn(async () => ({ mutationsAllowed: true })),
  apiCapabilitiesCached: vi.fn(async () => ({ flows: [{ name: 'plan' }] })),
}));
vi.mock('../settings/AutoMerge', () => ({ AutoMerge: () => <div>auto-merge panel</div> }));
vi.mock('../settings/CredentialsPanel', async (importOriginal) => ({ ...(await importOriginal<typeof import('../settings/CredentialsPanel')>()), CredentialsPanel: () => null }));
vi.mock('../workflow/WorkflowEditor', () => ({
  // A second dirty editor on the same screen, like the real flow draft.
  WorkflowEditor: () => {
    useDiscardGuard(true, () => window.confirm('Discard unsaved flow?'));
    return <div>flow editor</div>;
  },
}));

const read = vi.fn<HubCall<'read_app_config_strict'>>();
const write = vi.fn<HubCall<'write_app_config'>>(async () => undefined);
const history = vi.fn<HubCall<'read_settings_history'>>(async () => []);
const handlers = (): HubCallHandlers => ({
  read_app_config_strict: read,
  write_app_config: write,
  read_settings_history: history,
  api_list_flows: async () => ({ flows: [] }),
  factory_state: async () => ({ state: 'none', steps: [] }),
  local_worker_state: async () => ({ enabled: false, source: 'hub', credentials: { names: [], present: true } }),
  enable_factory_host: async () => ({ host: 'none' }),
});

beforeEach(() => {
  // Reset call history and any unconsumed one-shot responses, then reapply the defaults.
  read.mockReset().mockResolvedValue({});
  write.mockReset().mockResolvedValue(undefined);
  history.mockReset().mockResolvedValue([]);
  stubHubCalls(handlers());
});
afterEach(() => vi.restoreAllMocks());

const open = async (cfg: Record<string, unknown> = {}) => {
  read.mockResolvedValueOnce(cfg);
  const registry = createNavGuardRegistry();
  const view = render(
    <NavGuardContext.Provider value={registry}>
      <LineEditor project="/repo" />
    </NavGuardContext.Provider>,
  );
  await screen.findByRole('group', { name: 'Stations' });
  return { registry, ...view };
};

test('six stations in order; clicking one opens its editor', async () => {
  await open();
  const buttons = screen.getAllByRole('button', { pressed: undefined }).filter((b) => b.hasAttribute('aria-pressed'));
  expect(buttons.map((b) => STATIONS.find((s) => b.textContent?.includes(STATION_SHORT[s]))!)).toEqual([...STATIONS]);
  expect(screen.getByPlaceholderText('pnpm typecheck && pnpm test')).toBeInTheDocument(); // Gates is open by default
  fireEvent.click(screen.getByRole('button', { name: /Cell/ }));
  expect(screen.getByPlaceholderText('$5 per repair call (default)')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Cell/ })).toHaveAttribute('aria-pressed', 'true');
});

test('editing Gates and pressing Publish writes the whole config; Discard puts it back', async () => {
  await open({ label: 'go', color: '#123456' });
  fireEvent.change(screen.getByPlaceholderText('pnpm typecheck && pnpm test'), { target: { value: 'pnpm verify' } });
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  expect(screen.getByPlaceholderText('pnpm typecheck && pnpm test')).toHaveValue('');
  fireEvent.change(screen.getByPlaceholderText('pnpm typecheck && pnpm test'), { target: { value: 'pnpm verify' } });
  history.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Publish' }));
  await waitFor(() => expect(write).toHaveBeenCalledWith({ repoPath: '/repo', config: { label: 'go', color: '#123456', verifyCmd: 'pnpm verify' } }));
  await waitFor(() => expect(history).toHaveBeenCalled()); // history re-reads after a publish
});

test('the locked rows have no input and the CLI-only facts are plain text', async () => {
  await open();
  const row = screen.getByText('Secret scan').closest('div')!.parentElement!;
  expect(row.querySelector('input,select,button')).toBeNull();
  expect(screen.getByText('dropped')).toBeInTheDocument();
  expect(screen.getByText('CI config edits')).toBeInTheDocument();
});

test('what Publish writes is the config, masked', async () => {
  await open({ label: 'go', customProviders: [{ name: 'p', baseUrl: 'https://a:b@x.example.com/v1', keyEnv: 'K' }] });
  const text = screen.getByRole('region', { name: 'What Publish writes' }).textContent ?? '';
  expect(text).toContain('"label": "go"');
  expect(text).not.toContain('a:b');
  expect(asCode({ label: 'go' })).toBe(JSON.stringify({ label: 'go' }, null, 2));
});

test('PR holds the auto-merge panel; Custom flows holds the flow picker and the editor', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: /PR/ }));
  expect(screen.getByText('auto-merge panel')).toBeInTheDocument();
  expect(screen.getByText('flow editor')).toBeInTheDocument();
  expect(screen.getByText('Custom flows (advanced)')).toBeInTheDocument();
});

test('a blocked publish names General', async () => {
  await open({ concurrency: 0 });
  fireEvent.change(screen.getByPlaceholderText('pnpm typecheck && pnpm test'), { target: { value: 'x' } });
  expect(screen.getByRole('alert')).toHaveTextContent('fix concurrency in General');
  expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
});

test('both dirty editors (app.json and flow draft) are confirmed on navigation', async () => {
  const { registry } = await open();
  fireEvent.change(screen.getByPlaceholderText('pnpm typecheck && pnpm test'), { target: { value: 'x' } });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  expect(registry.confirm()).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(2);
  confirm.mockReturnValueOnce(true).mockReturnValueOnce(false);
  expect(registry.confirm()).toBe(false);
  confirm.mockRestore();
});

// Guard for the "nothing lost" rule: General and Line together edit every field the old General form did.
test('every field the old General form edited is still editable in General or Line', async () => {
  read.mockResolvedValue({ taskSource: 'linear' });
  const general = render(<Settings project="/repo" />);
  await screen.findByPlaceholderText('claude-sonnet-5');
  const generalText = general.container.textContent ?? '';
  general.unmount();
  await open({ taskSource: 'linear' });
  const rendered = new Set<string>();
  for (const s of STATIONS) {
    fireEvent.click(screen.getByRole('button', { name: new RegExp(STATION_SHORT[s]) }));
    document.body.querySelectorAll('label').forEach((l) => rendered.add(l.textContent ?? ''));
  }
  const all = [generalText, ...rendered].join('|');
  for (const label of ['Card source', 'Runs on', 'Linear team key', 'Parallel runs', 'Usage cap %', 'Doc chat model', 'Project color', 'Trigger label', 'Engine', 'Budget cap per run', 'Verify command', 'Review engine', 'Default target branch', 'Runs with flow']) {
    expect(all).toContain(label);
  }
});

test('history shows old → new for keys the hub recorded values for, and names only for the rest', async () => {
  history.mockResolvedValueOnce([{ time: '2026-11-17T10:00:00Z', login: 'ann', outcome: 'ok', target: '/repo', detail: ['budgetUsd', 'label', 'verifyCmd'], changes: [{ key: 'budgetUsd', from: '5', to: '8' }, { key: 'label', to: 'go' }] }]);
  await open();
  const row = (await screen.findByText('ann')).closest('li')!;
  expect(row).toHaveTextContent('Budget cap per run: 5 → 8');
  expect(row).toHaveTextContent('Trigger label: unset → go');
  expect(row.querySelector('li:last-child')).toHaveTextContent(/· Verify command$/);
});

test('history shows the token-auth placeholder as "you (local hub)"', async () => {
  history.mockResolvedValueOnce([{ time: '2026-11-17T10:00:00Z', login: 'token', outcome: 'ok', target: '/repo', detail: ['label'] }]);
  await open();
  expect(await screen.findByText('you (local hub)')).toBeInTheDocument();
  expect(screen.queryByText('token')).toBeNull();
});

test('a station deep link opens Card with the Auto-run setup; a never-switched hub board is off', async () => {
  window.history.replaceState(null, '', '/?screen=settings&section=line&station=card');
  await open({ taskSource: 'hub' });
  expect(screen.getByRole('button', { name: /Card/ })).toHaveAttribute('aria-pressed', 'true');
  await waitFor(() => expect(screen.getByTestId('line-auto-run')).toHaveTextContent('Auto-run: off'));
  fireEvent.click(screen.getByRole('button', { name: 'Set up auto-run' }));
  // A hub board opens straight on the Local hub switch, its only way to run by itself.
  expect(await screen.findByRole('switch', { name: 'Run this project on the local hub' })).not.toBeChecked();
  // Picking another station names it in the address, so a reload stays there.
  fireEvent.click(screen.getByRole('button', { name: /Gates/ }));
  expect(new URLSearchParams(window.location.search).get('station')).toBe('gates');
});

test('Set up auto-run keeps the hub\'s factory gate: refused, it is disabled with the reason', async () => {
  vi.mocked(ipc.callerCapabilities).mockResolvedValue({ project: { canEnableFactory: { allowed: false, reason: 'members cannot' } } } as Awaited<ReturnType<typeof ipc.callerCapabilities>>);
  window.history.replaceState(null, '', '/?station=card');
  try {
    await open();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Set up auto-run' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Set up auto-run' })).toHaveAttribute('title', 'members cannot');
  } finally {
    vi.mocked(ipc.callerCapabilities).mockResolvedValue({ mutationsAllowed: true } as Awaited<ReturnType<typeof ipc.callerCapabilities>>);
  }
});

test('on a phone no station is preselected; a tap opens its panel and scrolls it into view', async () => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  const scroll = vi.fn();
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(scroll);
  try {
    await open();
    expect(screen.queryAllByRole('button', { pressed: true })).toHaveLength(0);
    expect(screen.queryByRole('region', { name: /settings$/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: new RegExp(STATION_SHORT.gates) }));
    expect(await screen.findByRole('region', { name: /Gates.* settings$/ })).toBeInTheDocument();
    expect(scroll).toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

test('Cell edits the fallback chain: the Engine is row 1, an added entry publishes as fallbackChain', async () => {
  await open({ provider: 'claude' });
  fireEvent.click(screen.getByRole('button', { name: /Cell/ }));
  const chain = screen.getByRole('group', { name: 'Fallback chain' });
  expect(chain).toHaveTextContent('claudeEngine');
  expect(chain).toHaveTextContent('No team default: a run waits for the limit to reset.');
  fireEvent.click(within(chain).getByText(/Add fallback/));
  fireEvent.change(screen.getByLabelText('Fallback 1 provider'), { target: { value: 'codex' } });
  fireEvent.change(screen.getByLabelText('Fallback 1 model'), { target: { value: 'gpt-6-sol' } });
  fireEvent.click(screen.getByRole('button', { name: 'Publish' }));
  await waitFor(() => expect(write).toHaveBeenCalledWith({ repoPath: '/repo', config: { provider: 'claude', fallbackChain: [{ provider: 'codex', model: 'gpt-6-sol' }] } }));
});

test('Cell shows the team default a project without its own chain inherits; an invalid chain blocks Publish', async () => {
  stubHubCalls({ ...handlers(), list_teams: async () => [{ id: 't', name: 'T', members: [], repositories: ['/repo'], fallbackChain: [{ provider: 'cursor' }] }] });
  await open({ provider: 'claude' });
  fireEvent.click(screen.getByRole('button', { name: /Cell/ }));
  const chain = screen.getByRole('group', { name: 'Fallback chain' });
  expect(await screen.findByText('Team default: cursor')).toBeInTheDocument();
  fireEvent.click(within(chain).getByText(/Add fallback/));
  fireEvent.change(screen.getByLabelText('Fallback 1 provider'), { target: { value: 'claude' } });
  expect(within(chain).getByText(/Engine itself/)).toHaveAttribute('role', 'alert');
  expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
});

test('Gates saves the repair cap and escalate model; Spec saves plan and planner model', async () => {
  await open({ label: 'go' });
  expect(screen.getByPlaceholderText('2')).toHaveValue(null);
  fireEvent.change(screen.getByPlaceholderText('2'), { target: { value: '4' } });
  fireEvent.change(screen.getByPlaceholderText('implementer model'), { target: { value: 'opus' } });
  fireEvent.click(screen.getByRole('button', { name: /Spec/ }));
  fireEvent.click(screen.getByLabelText('Plan before implementing'));
  fireEvent.change(screen.getByPlaceholderText('haiku'), { target: { value: 'sonnet' } });
  fireEvent.click(screen.getByRole('button', { name: 'Publish' }));
  await waitFor(() => expect(write).toHaveBeenCalledWith({ repoPath: '/repo', config: { label: 'go', maxRepairIterations: 4, escalateModel: 'opus', plan: true, specModel: 'sonnet' } }));
});

test('a Custom flow disables plan and says it overrides it', async () => {
  await open({ flow: 'plan', plan: true });
  fireEvent.click(screen.getByRole('button', { name: /Spec/ }));
  expect(screen.getByLabelText('Plan before implementing')).toBeDisabled();
  expect(screen.getAllByText(/Custom flow "plan" overrides this/).length).toBeGreaterThan(0);
});

test('a repair cap below 1 blocks Publish', async () => {
  await open();
  fireEvent.change(screen.getByPlaceholderText('2'), { target: { value: '0' } });
  expect(screen.getByText(/Repair rounds must be a whole number/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
});

test('saved repair cap, escalate model, plan and planner model load into their controls', async () => {
  await open({ maxRepairIterations: 3, escalateModel: 'claude/opus:2,codex/gpt-5:1', plan: true, specModel: 'sonnet' });
  expect(screen.getByPlaceholderText('2')).toHaveValue(3);
  expect(screen.getByPlaceholderText('implementer model')).toHaveValue('claude/opus:2,codex/gpt-5:1');
  expect(screen.queryByText(/Escalate model must be/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Spec/ }));
  expect(screen.getByLabelText('Plan before implementing')).toBeChecked();
  expect(screen.getByLabelText('Plan before implementing')).toBeEnabled();
  expect(screen.getByPlaceholderText('haiku')).toHaveValue('sonnet');
});

test('a malformed escalate model pool shows the error and blocks Publish', async () => {
  await open();
  fireEvent.change(screen.getByPlaceholderText('implementer model'), { target: { value: 'opus, sonnet' } });
  expect(screen.getByText(/Escalate model must be a model name or a pool/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
  expect(write).not.toHaveBeenCalled();
});
