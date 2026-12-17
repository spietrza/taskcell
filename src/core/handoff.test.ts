import { describe, it, expect, vi, afterEach } from 'vitest';
import { handoffMarker, handoffPing, maintainerLogin, notifyHandoffSlack } from './handoff.js';

afterEach(() => vi.unstubAllGlobals());

describe('handoff', () => {
  it('pings the configured maintainer, else the repo owner', () => {
    expect(maintainerLogin('o/r', { TASKCELL_MAINTAINER: '@boss' })).toBe('boss');
    expect(maintainerLogin('o/r', {})).toBe('o');
    expect(maintainerLogin('o/r', { TASKCELL_MAINTAINER: 'bad login' })).toBe('o');
    expect(handoffPing('o/r', 'cap', 'abc')).toContain(handoffMarker('cap', 'abc'));
  });
  it('posts to the webhook only when configured, and never throws', async () => {
    const f = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', f);
    await notifyHandoffSlack('o/r', 3, 'why', {});
    expect(f).not.toHaveBeenCalled();
    await notifyHandoffSlack('o/r', 3, 'why', { TASKCELL_SLACK_WEBHOOK_URL: 'https://h/x' });
    expect(f).toHaveBeenCalledTimes(1);
    vi.stubGlobal('fetch', async () => { throw new Error('down'); });
    await expect(notifyHandoffSlack('o/r', 3, 'why', { TASKCELL_SLACK_WEBHOOK_URL: 'https://h/x' })).resolves.toBeUndefined();
  });
});
