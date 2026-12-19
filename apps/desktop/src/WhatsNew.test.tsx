import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WhatsNewHost } from './WhatsNew';

// A stand-in for the desktop shell: events between the page and Rust, and the file Rust keeps across launches.
let file: unknown = null;
let version = '1.17.16';
const handlers = new Map<string, Set<(e: { payload: unknown }) => void>>();
const fire = (name: string, payload?: unknown): void => handlers.get(name)?.forEach((h) => h({ payload }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => version }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, h: (e: { payload: unknown }) => void) => {
    (handlers.get(name) ?? handlers.set(name, new Set()).get(name)!).add(h);
    return () => handlers.get(name)?.delete(h);
  },
  emit: async (name: string, payload?: unknown) => {
    if (name === 'whats-new-save') file = payload;
    if (name === 'whats-new-request') queueMicrotask(() => fire('whats-new-state', file));
  },
}));

// Each launch is a fresh page (a new hub port): nothing but the shell's file survives.
const launch = () => render(<WhatsNewHost />);

describe('WhatsNewHost', () => {
  beforeEach(() => {
    file = null;
    version = '1.17.16';
    handlers.clear();
    localStorage.clear();
  });
  afterEach(cleanup);

  it('opens on the first launch of a version and not on the next launch', async () => {
    const first = launch();
    expect(await screen.findByRole('dialog', { name: "What's new" })).toBeTruthy();
    expect(screen.getByText('Full release notes')).toBeTruthy();
    first.unmount();
    localStorage.clear(); // the relaunch has another origin
    launch();
    await waitFor(() => expect(handlers.get('whats-new-state')?.size ?? 0).toBe(0));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens again for a newer installed version', async () => {
    launch().unmount();
    version = '1.17.17';
    launch();
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('keeps the opt-out across launches', async () => {
    file = { seen: '1.17.15', afterUpdate: true };
    const first = launch();
    fireEvent.click(await screen.findByLabelText('Show this after updates'));
    expect(file).toMatchObject({ afterUpdate: false });
    first.unmount();
    version = '1.17.17';
    launch();
    await waitFor(() => expect(file).toMatchObject({ seen: '1.17.17', afterUpdate: false }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens from the menu event', async () => {
    file = { seen: '1.17.16', afterUpdate: true };
    launch();
    await waitFor(() => expect(handlers.get('whats-new')?.size).toBe(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    fire('whats-new');
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });
});
