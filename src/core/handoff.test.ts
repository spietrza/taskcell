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
  it('posts to the webhook only when configured, checks the response and never throws', async () => {
    const env = { TASKCELL_SLACK_WEBHOOK_URL: 'https://h/x' };
    const sleep = vi.fn(async () => undefined);
    const f = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', f);
    await expect(notifyHandoffSlack('o/r', 3, 'why', {}, sleep)).resolves.toBe('off');
    expect(f).not.toHaveBeenCalled();
    await expect(notifyHandoffSlack('o/r', 3, 'why', env, sleep)).resolves.toBe('sent');
    expect(f).toHaveBeenCalledTimes(1);
    // Transport failures are retried, then reported as not delivered.
    const down = vi.fn(async (): Promise<Response> => { throw new Error('down'); });
    vi.stubGlobal('fetch', down);
    await expect(notifyHandoffSlack('o/r', 3, 'why', env, sleep)).resolves.toBe('failed');
    expect(down).toHaveBeenCalledTimes(3);
    // A permanent rejection is not retried.
    const gone = vi.fn(async () => new Response('no_service', { status: 404 }));
    vi.stubGlobal('fetch', gone);
    await expect(notifyHandoffSlack('o/r', 3, 'why', env, sleep)).resolves.toBe('failed');
    expect(gone).toHaveBeenCalledTimes(1);
  });
  it('a failed delivery followed by a successful retry sends one message', async () => {
    const f = vi.fn(async () => new Response('ok'));
    f.mockImplementationOnce(async () => new Response('rate_limited', { status: 429 }));
    vi.stubGlobal('fetch', f);
    await expect(notifyHandoffSlack('o/r', 3, 'why', { TASKCELL_SLACK_WEBHOOK_URL: 'https://h/x' }, async () => undefined)).resolves.toBe('sent');
    expect(f).toHaveBeenCalledTimes(2);
  });
});
