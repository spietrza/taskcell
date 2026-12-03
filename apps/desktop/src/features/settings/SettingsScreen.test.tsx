import { test, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { useState, type ComponentProps } from 'react';
import { SettingsScreen as Screen } from './SettingsScreen';
import type { SettingsSection } from './sections';
import { NavGuardContext, createNavGuardRegistry } from '../../navGuard';
import * as ipc from '../../ipc';
import { readFileSync } from 'node:fs';
import { isTauri } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';

vi.mock('@tauri-apps/api/core', () => ({ isTauri: vi.fn(() => false) }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn() }));

vi.mock('./Settings', () => ({ Settings: () => <div>general content</div> }));
vi.mock('./CredentialsPanel', async (importOriginal) => ({ ...(await importOriginal<typeof import('./CredentialsPanel')>()), CredentialsPanel: () => <div>credentials content</div> }));
vi.mock('../line/LineEditor', () => ({ LineEditor: () => <div>line content</div> }));
afterEach(() => vi.restoreAllMocks());

// The app owns the open section; a test host stands in for it.
function SettingsScreen(props: Omit<ComponentProps<typeof Screen>, 'section' | 'onSection'> & { start?: SettingsSection }) {
  const [section, setSection] = useState<SettingsSection>(props.start ?? 'general');
  return <Screen {...props} section={section} onSection={setSection} />;
}

test('General, Line and Runners are one click away; Runners hosts Fleet (when given) and Remote', () => {
  render(<SettingsScreen project="/r" fleet={<div>fleet content</div>} remote={<div>remote content</div>} />);
  expect(screen.getByText('general content')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('tab', { name: 'Line' }));
  expect(screen.getByText('line content')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('tab', { name: 'Runners' }));
  expect(screen.getByText('fleet content')).toBeInTheDocument();
  expect(screen.getByText('remote content')).toBeInTheDocument();
});

test('Runners omits Fleet where it is not available', () => {
  render(<SettingsScreen project="/r" fleet={null} remote={<div>remote content</div>} />);
  fireEvent.click(screen.getByRole('tab', { name: 'Runners' }));
  expect(screen.queryByRole('heading', { name: 'Fleet' })).toBeNull();
  expect(screen.getByText('remote content')).toBeInTheDocument();
});

test('switching sections goes through the unsaved-changes guard', () => {
  const registry = createNavGuardRegistry();
  registry.register(() => false);
  render(
    <NavGuardContext.Provider value={registry}>
      <SettingsScreen project="/r" fleet={null} remote={null} />
    </NavGuardContext.Provider>,
  );
  fireEvent.click(screen.getByRole('tab', { name: 'Line' }));
  expect(screen.getByText('general content')).toBeInTheDocument();
});

test('Team & hub offers to reopen the setup guide only when given a handler; General does not hold it', () => {
  const onOpenSetup = vi.fn();
  const { rerender } = render(<SettingsScreen project="/r" fleet={null} remote={null} start="hub" />);
  expect(screen.queryByRole('button', { name: 'Reopen setup guide' })).toBeNull();
  rerender(<SettingsScreen project="/r" fleet={null} remote={null} onOpenSetup={onOpenSetup} />);
  fireEvent.click(screen.getByRole('button', { name: 'Reopen setup guide' }));
  fireEvent.click(screen.getByRole('tab', { name: 'General' }));
  expect(screen.queryByRole('button', { name: 'Reopen setup guide' })).toBeNull();
  expect(onOpenSetup).toHaveBeenCalled();
});

test('opens on the section the app names', () => {
  render(<SettingsScreen project="/r" fleet={null} remote={null} start="line" />);
  expect(screen.getByText('line content')).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: 'Line' })).toHaveAttribute('aria-selected', 'true');
});

test('the open section\'s tab is scrolled into view (a phone link to Team & hub)', () => {
  const spy = vi.fn();
  Element.prototype.scrollIntoView = spy;
  render(<SettingsScreen project="/r" fleet={null} remote={null} start="audit" />);
  expect(spy).toHaveBeenCalled();
  expect(spy.mock.contexts[0]).toHaveAttribute('aria-selected', 'true');
});

test('Team & hub shows the installed app version (from Tauri) and the hub version it is connected to', async () => {
  vi.spyOn(ipc, 'callerCapabilities').mockResolvedValue({ hubVersion: '9.8.7' } as Awaited<ReturnType<typeof ipc.callerCapabilities>>);
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(getVersion).mockResolvedValue('4.5.6');
  render(<SettingsScreen project="/r" fleet={null} remote={null} start="hub" />);
  expect(await screen.findByText('Taskcell Desktop 4.5.6')).toBeInTheDocument();
  expect(await screen.findByText('Hub 9.8.7')).toBeInTheDocument();
});

test('outside Tauri the build-time version is shown', () => {
  vi.mocked(isTauri).mockReturnValue(false);
  render(<SettingsScreen project="/r" fleet={null} remote={null} start="hub" />);
  expect(screen.getByText(`Taskcell Desktop ${__APP_VERSION__}`)).toBeInTheDocument();
});

test('tauri.conf.json carries the release version (release-please bumps it with package.json)', () => {
  const read = (p: string): string => (JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8')) as { version: string }).version;
  expect(__APP_VERSION__).toBe(read('../../../../../package.json'));
  expect(read('../../../src-tauri/tauri.conf.json')).toBe(read('../../../../../package.json'));
});

test('a release-overridden version (bundle --config version) is what Settings shows, not the build-time one', async () => {
  const overridden = `${__APP_VERSION__}-rc.9`;
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(getVersion).mockResolvedValue(overridden);
  render(<SettingsScreen project="/r" fleet={null} remote={null} start="hub" />);
  expect(await screen.findByText(`Taskcell Desktop ${overridden}`)).toBeInTheDocument();
  expect(screen.queryByText(`Taskcell Desktop ${__APP_VERSION__}`)).not.toBeInTheDocument();
});

test('every hub origin may call getVersion, so Settings reads the same installed version About shows', () => {
  const here = import.meta.url; // not inline: Vite rewrites `new URL(<literal>, import.meta.url)` for non-JSON files
  const rs = readFileSync(new URL('../../../src-tauri/src/servers.rs', here), 'utf8');
  for (const name of ['LOCAL_HUB_PERMISSIONS', 'SERVER_PERMISSIONS']) {
    const list = new RegExp(`const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\];`).exec(rs)?.[1];
    expect(list, name).toContain('"core:app:allow-version"');
  }
});
