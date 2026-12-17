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
    ['a proxy 503 (the upstream may have posted)', async (): Promise<Response> => new Response('', { status: 503 })],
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
  /**
   * A PR whose trusted comments/reviews, label removals and claim reactions are stored, so edits are visible to the next call.
   * Each `gh` from `as(user)` adds reactions as that user (one per user, as on GitHub). `hold`: a gate the next pending read waits on.
   */
  function forge(opts: { state?: string; labels?: string[]; failList?: boolean } = {}) {
    const items = [
      { id: 11, kind: 'comment', at: '2030-01-01T00:00:00Z', body: `cap\n\ncc @o: this PR was handed to a human.\n${slackPendingMarker('CI watch cap reached (ci)')}` },
      { id: 12, kind: 'review', at: '2030-01-01T00:00:00Z', body: 'unrelated' },
    ];
    const state = { labels: opts.labels ?? ['taskcell:needs-human-review'], unlabeled: [] as string[], reactions: [] as { id: number; user: string; at: string }[], hold: undefined as Promise<void> | undefined };
    let nextReaction = 1;
    const calls: string[][] = [];
    const as = (user: string): GhRunner => async (args) => {
      calls.push(args);
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ state: opts.state ?? 'OPEN', labels: state.labels.map((name) => ({ name })) });
      if (args[0] === 'api' && String(args.at(1)).endsWith('/events')) return state.unlabeled.map((at) => `taskcell:needs-human-review ${at}\n`).join('');
      if (args[0] === 'api' && args[1] === '-i') {
        const mine = state.reactions.find((r) => r.user === user);
        if (mine !== undefined) return `HTTP/2.0 200 OK\nContent-Type: application/json\n\n{"id":${mine.id}}`;
        const r = { id: nextReaction++, user, at: new Date().toISOString() };
        state.reactions.push(r);
        return `HTTP/2.0 201 Created\nContent-Type: application/json\n\n{"id":${r.id}}`;
      }
      if (args[0] === 'api' && String(args.at(1)).endsWith('/reactions')) return state.reactions.map((r) => JSON.stringify([r.id, r.at])).join('\n');
      if (args[0] === 'api' && args[1] === '-X' && args[2] === 'DELETE') {
        state.reactions = state.reactions.filter((r) => !String(args[3]).endsWith(`/reactions/${r.id}`));
        return '';
      }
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
        const out = items.filter((i) => i.kind === kind && i.body.includes('<!-- taskcell:handoff-slack ')).map((i) => JSON.stringify([i.id, i.body, i.at])).join('\n');
        if (kind === 'comment' && state.hold !== undefined) await state.hold;
        return out;
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    };
    return { gh: as('bot'), as, items, calls, state };
  }
  const edits = (calls: string[][]): string[][] => calls.filter((c) => c[0] === 'api' && c[1] === '-X' && c[2] !== 'DELETE');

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
  it('two runs that both read the owed marker before either claims send one message', async () => {
    const f = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', f);
    for (const users of [['bot', 'bot'], ['bot', 'maintainer-bot']]) {
      f.mockClear();
      const { as, items, state } = forge();
      let open!: () => void;
      state.hold = new Promise((resolve) => { open = resolve; });
      const both = Promise.all(users.map((u) => deliverHandoffSlack(as(u), 'o/r', 5, () => undefined, env, sleep)));
      await new Promise((resolve) => setTimeout(resolve, 0));
      state.hold = undefined;
      open();
      expect((await both).filter((r) => r === 'sent')).toHaveLength(1);
      expect(f).toHaveBeenCalledTimes(1);
      expect(items[0]?.body).not.toContain('<!-- taskcell:handoff-slack ');
      expect(state.reactions).toEqual([]);
    }
  });
  it('a run that died between the claim and the send leaves the message owed; a sweep after the claim went stale sends it once', async () => {
    const f = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', f);
    const { gh, items, state } = forge();
    // The dead run: its claim (same user) is still there and the marker was never touched.
    state.reactions.push({ id: 1, user: 'bot', at: new Date().toISOString() });
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('none');
    expect(f).not.toHaveBeenCalled();
    expect(items[0]?.body).toContain('<!-- taskcell:handoff-slack ');
    state.reactions[0]!.at = new Date(Date.now() - 11 * 60_000).toISOString();
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('sent');
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('none');
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('a hand-off a human dismissed is cancelled: re-applying the label does not revive its message', async () => {
    const f = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', f);
    const { gh, items, state } = forge();
    // An outage left the message owed; a human then removed the label and later applied it again.
    state.unlabeled.push('2030-01-02T00:00:00Z');
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('skipped');
    expect(f).not.toHaveBeenCalled();
    expect(items[0]?.body).toBe('cap\n\ncc @o: this PR was handed to a human.');
    // A new hand-off after the removal owes only its own message.
    items.push({ id: 13, kind: 'comment', at: '2030-01-03T00:00:00Z', body: `again\n${slackPendingMarker('revise cap reached (3/3 rounds)')}` });
    await expect(deliverHandoffSlack(gh, 'o/r', 5, () => undefined, env, sleep)).resolves.toBe('sent');
    const { text } = JSON.parse(String((f.mock.calls[0] as unknown as [string, { body: string }])[1].body)) as { text: string };
    expect(text).toBe('PR needs a human: https://github.com/o/r/pull/5 (revise cap reached (3/3 rounds))');
  });
});
