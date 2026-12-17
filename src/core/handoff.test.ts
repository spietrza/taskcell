import { describe, it, expect, vi, afterEach } from 'vitest';
import { deliverHandoffSlack, handoffMarker, handoffPing, maintainerLogin, notifyHandoffSlack, slackOwed, slackPendingMarker } from './handoff.js';
import type { GhRunner } from '../tasks/github.js';

afterEach(() => vi.unstubAllGlobals());

const env = { TASKCELL_SLACK_WEBHOOK_URL: 'https://h/x' };
const sleep = async (): Promise<void> => undefined;
const live = async (): Promise<boolean> => true;
/** A transport error raised before the request reached Slack (undici puts the code on `cause`). */
const refused = async (): Promise<Response> => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };

describe('handoff', () => {
  it('pings the configured maintainer, else the repo owner', () => {
    expect(maintainerLogin('o/r', { TASKCELL_MAINTAINER: '@boss' })).toBe('boss');
    expect(maintainerLogin('o/r', {})).toBe('o');
    expect(maintainerLogin('o/r', { TASKCELL_MAINTAINER: 'bad login' })).toBe('o');
    expect(handoffPing('o/r', 'cap', 'abc')).toContain(handoffMarker('cap', 'abc'));
    expect(slackOwed('why', {})).toBe('');
    expect(slackOwed('a --> b', env)).toBe(`\n${slackPendingMarker('a --> b')}`);
    expect(slackPendingMarker('a --> b').match(/-->/g)).toHaveLength(1);
  });
  it('posts to the webhook only when configured, checks the response and never throws', async () => {
    const f = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', f);
    await expect(notifyHandoffSlack('o/r', 3, 'why', live, {}, sleep)).resolves.toBe('off');
    expect(f).not.toHaveBeenCalled();
    await expect(notifyHandoffSlack('o/r', 3, 'why', live, env, sleep)).resolves.toBe('sent');
    expect(f).toHaveBeenCalledTimes(1);
    // A failure before the request left is retried, then reported as not delivered.
    const down = vi.fn(refused);
    vi.stubGlobal('fetch', down);
    await expect(notifyHandoffSlack('o/r', 3, 'why', live, env, sleep)).resolves.toBe('failed');
    expect(down).toHaveBeenCalledTimes(3);
    // A permanent rejection is not retried.
    const gone = vi.fn(async () => new Response('no_service', { status: 404 }));
    vi.stubGlobal('fetch', gone);
    await expect(notifyHandoffSlack('o/r', 3, 'why', live, env, sleep)).resolves.toBe('failed');
    expect(gone).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['a timeout', async (): Promise<Response> => { throw new DOMException('timed out', 'TimeoutError'); }],
    ['a dropped connection', async (): Promise<Response> => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); }],
    ['a gateway timeout', async (): Promise<Response> => new Response('', { status: 504 })],
  ])('%s may have posted: reported unknown and never resent', async (_n, impl) => {
    const f = vi.fn(impl);
    vi.stubGlobal('fetch', f);
    await expect(notifyHandoffSlack('o/r', 3, 'why', live, env, sleep)).resolves.toBe('unknown');
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('a rate-limited delivery followed by a successful retry sends one message', async () => {
    const f = vi.fn(async () => new Response('ok'));
    f.mockImplementationOnce(async () => new Response('rate_limited', { status: 429 }));
    vi.stubGlobal('fetch', f);
    await expect(notifyHandoffSlack('o/r', 3, 'why', live, env, sleep)).resolves.toBe('sent');
    expect(f).toHaveBeenCalledTimes(2);
  });
  it('re-checks the PR before every attempt: closed after a failed attempt, no retry', async () => {
    const f = vi.fn(async () => new Response('rate_limited', { status: 429 }));
    vi.stubGlobal('fetch', f);
    const open = vi.fn(async () => true).mockImplementationOnce(async () => true).mockImplementationOnce(async () => false);
    await expect(notifyHandoffSlack('o/r', 3, 'why', open, env, sleep)).resolves.toBe('skipped');
    expect(f).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(2);
  });
});

describe('deliverHandoffSlack', () => {
  /** A PR whose trusted comments/reviews are stored, so the claim and restore edits are visible to the next call. */
  function forge(opts: { state?: string; labels?: string[]; failList?: boolean } = {}) {
    const items = [
      { id: 11, kind: 'comment', body: `cap\n\ncc @o: this PR was handed to a human.\n${slackPendingMarker('CI watch cap reached (ci)')}` },
      { id: 12, kind: 'review', body: 'unrelated' },
    ];
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ state: opts.state ?? 'OPEN', labels: (opts.labels ?? ['taskcell:needs-human-review']).map((name) => ({ name })) });
      if (args[0] === 'api' && args[1] === '-X') {
        const item = items.find((i) => String(args[3]).endsWith(`/${i.id}`));
        if (item === undefined) throw new Error('404');
        item.body = String(args[5]).slice('body='.length);
        return '{}';
      }
      if (args[0] === 'api') {
        if (opts.failList === true) throw new Error('HTTP 502');
        expect(args.at(-1)).toContain('"OWNER", "MEMBER", "COLLABORATOR"');
        const kind = String(args[1]).endsWith('/reviews') ? 'review' : 'comment';
        return items.filter((i) => i.kind === kind && i.body.includes('<!-- taskcell:handoff-slack ')).map((i) => JSON.stringify([i.id, i.body])).join('\n');
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    };
    return { gh, items, calls };
  }
  const edits = (calls: string[][]): string[][] => calls.filter((c) => c[0] === 'api' && c[1] === '-X');

  it('sends one message with the PR link and the reason, then never again', async () => {
    const f = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', f);
    const { gh, items } = forge();
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('sent');
    const { text } = JSON.parse(String((f.mock.calls[0] as unknown as [string, { body: string }])[1].body)) as { text: string };
    expect(text).toBe('PR needs a human: https://github.com/o/r/pull/5 (CI watch cap reached (ci))');
    // The mention stays; only the delivery record is gone.
    expect(items[0]?.body).toBe('cap\n\ncc @o: this PR was handed to a human.');
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('none');
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('after every in-run attempt failed, the message stays owed and a later sweep delivers it once', async () => {
    const down = vi.fn(refused);
    vi.stubGlobal('fetch', down);
    const { gh, items } = forge();
    const before = items[0]?.body;
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('failed');
    expect(down).toHaveBeenCalledTimes(3);
    expect(items[0]?.body).toBe(before);
    // The outage ends: the next sweep sends it, then nothing is owed.
    const up = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', up);
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('sent');
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('none');
    expect(up).toHaveBeenCalledTimes(1);
  });
  it('an outcome that may have posted is not resent', async () => {
    const f = vi.fn(async (): Promise<Response> => { throw new DOMException('timed out', 'TimeoutError'); });
    vi.stubGlobal('fetch', f);
    const { gh } = forge();
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('unknown');
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('none');
    expect(f).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['the PR is closed', { state: 'CLOSED' }],
    ['a human removed the review label', { labels: [] }],
  ])('nothing is sent when %s', async (_n, opts) => {
    const f = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', f);
    const { gh, calls } = forge(opts);
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('skipped');
    expect(f).not.toHaveBeenCalled();
    expect(edits(calls)).toEqual([]);
  });
  it('an unreadable comment history sends nothing; no webhook reads nothing', async () => {
    const f = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', f);
    await expect(deliverHandoffSlack(forge({ failList: true }).gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('failed');
    const off = forge();
    await expect(deliverHandoffSlack(off.gh, 'o/r', 5, () => undefined, {}, sleep)).resolves.toBe('off');
    expect(off.calls).toEqual([]);
    expect(f).not.toHaveBeenCalled();
  });
});
