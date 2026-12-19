import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WhatsNewHost } from './WhatsNew';

// A stand-in for the desktop shell: its prefs commands, the file Rust keeps across launches, and the menu event.
let file: unknown = null;
let version = '1.17.16';
let loads = 0;
let loadFails = false;
const handlers = new Map<string, Set<(e: { payload: unknown }) => void>>();
const fire = (name: string, payload?: unknown): void => handlers.get(name)?.forEach((h) => h({ payload }));
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: async (cmd: string, args?: { prefs: unknown }) => {
    if (cmd === 'whats_new_save') file = args?.prefs;
    if (cmd !== 'whats_new_load') return undefined;
    loads += 1;
    if (loadFails) throw new Error('denied');
    return file;
  },
}));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => version }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, h: (e: { payload: unknown }) => void) => {
    (handlers.get(name) ?? handlers.set(name, new Set()).get(name)!).add(h);
    return () => handlers.get(name)?.delete(h);
  },
}));

// Each launch is a fresh page (a new hub port): nothing but the shell's file survives. Resolves once the launch has
// read the prefs and acted on them, so a "no dialog" assertion is not made before the decision.
const launch = async (): Promise<ReturnType<typeof render>> => {
  const before = loads;
  const r = render(<WhatsNewHost />);
  await waitFor(() => expect(loads).toBe(before + 1));
  await act(async () => {});
  return r;
};

describe('WhatsNewHost', () => {
  beforeEach(() => {
    file = null;
    version = '1.17.16';
    loads = 0;
    loadFails = false;
    handlers.clear();
    localStorage.clear();
  });
  afterEach(cleanup);

  it('does not open by default ("Don\'t show after updates" is on) but records the version', async () => {
    await launch();
    expect(file).toEqual({ seen: '1.17.16', afterUpdate: false });
    expect(screen.queryByRole('dialog')).toBeNull();
    fire('whats-new');
    expect((await screen.findByLabelText("Don't show after updates") as HTMLInputElement).checked).toBe(true);
  });

  it('when opted in, opens on the first launch of a version and not on the next launch', async () => {
    file = { seen: '1.17.15', afterUpdate: true };
    const first = await launch();
    expect(screen.getByRole('dialog', { name: "What's new" })).toBeTruthy();
    expect(screen.getByText('Full release notes')).toBeTruthy();
    expect(file).toEqual({ seen: '1.17.16', afterUpdate: true });
    first.unmount();
    await launch();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('when opted in, opens again for a newer installed version', async () => {
    file = { afterUpdate: true };
    (await launch()).unmount();
    expect(file).toEqual({ seen: '1.17.16', afterUpdate: true });
    version = '1.17.17';
    await launch();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('keeps "Don\'t show after updates" across launches', async () => {
    file = { seen: '1.17.15', afterUpdate: true };
    const first = await launch();
    const box = screen.getByLabelText("Don't show after updates") as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    expect(file).toMatchObject({ afterUpdate: false });
    first.unmount();
    version = '1.17.17';
    await launch();
    expect(file).toEqual({ seen: '1.17.17', afterUpdate: false });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not open or overwrite the prefs when they cannot be read', async () => {
    file = { seen: '1.17.15', afterUpdate: true };
    loadFails = true;
    await launch();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(file).toEqual({ seen: '1.17.15', afterUpdate: true });
  });

  it('opens from the menu event', async () => {
    file = { seen: '1.17.16', afterUpdate: true };
    await launch();
    expect(handlers.get('whats-new')?.size).toBe(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    fire('whats-new');
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });
});
