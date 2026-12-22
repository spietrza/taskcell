import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import { createCredentialService, ForbiddenError } from './credentials.js';
import { BadRequestError } from '../sidecar/sidecar.js';
import { startSlackAnswers, type SlackAnswerConfig } from './slack-socket.js';
import { takeSlackAppToken } from './slack.js';
import type { RpcContext } from './rpc.js';

// Every fake below is bound to one case's fixture: the mocked modules route to the fixture through the call's own
// arguments (dispatchRpc's ctx, findSlackThread's configDir), so work a case leaves behind can never reach the next one.
const byDir = vi.hoisted(() => new Map<string, { threads: string[]; lookups: Promise<unknown>[]; track<T>(p: Promise<T>): Promise<T> }>());
vi.mock('./rpc.js', () => ({
  dispatchRpc: (ctx: { fx: { dispatch(...a: unknown[]): unknown; track(p: Promise<unknown>): Promise<unknown> } }, ...a: unknown[]): Promise<unknown> =>
    ctx.fx.track(Promise.resolve().then(() => ctx.fx.dispatch(ctx, ...a))),
}));
vi.mock('./slack.js', async (orig) => {
  const m = await orig<typeof import('./slack.js')>();
  return { ...m, findSlackThread: (...a: Parameters<typeof m.findSlackThread>): ReturnType<typeof m.findSlackThread> => {
    const f = byDir.get(a[0])!;
    f.threads.push(a[2]);
    const p = f.track(m.findSlackThread(...a));
    f.lookups.push(p);
    return p;
  } };
});

class FakeWS {
  sent: string[] = [];
  closed = false;
  private l: Record<string, ((e: { data?: unknown }) => void)[]> = {};
  constructor(public url: string) {}
  addEventListener(t: string, f: (e: { data?: unknown }) => void): void {
    (this.l[t] ??= []).push(f);
  }
  send(d: string): void {
    this.sent.push(d);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.l.close?.forEach((f) => f({}));
  }
  push(o: unknown): void {
    this.l.message?.forEach((f) => f({ data: JSON.stringify(o) }));
  }
}

interface Fixture {
  configDir: string;
  sockets: FakeWS[];
  WS: typeof WebSocket;
  posts: { method: string; body: Record<string, unknown> }[];
  markerAt: number | undefined; // notes posted when the drain marker's caller was looked up
  notesDone: number; // thread notes whose response the client has read, i.e. the reply that posted it is done
  threads: string[]; // threads looked up
  lookups: Promise<unknown>[];
  pending: Promise<unknown>[]; // every lookup, dispatch and Slack call the case started
  releases: (() => void)[]; // gates a hung mock waits on, opened in teardown
  closing: boolean; // teardown started: a gate created from now on is already open
  handles: { close(): void }[];
  dispatch: Mock;
  fetchImpl: typeof fetch;
  track<T>(p: Promise<T>): Promise<T>;
}
let fx: Fixture;

const newFixture = async (): Promise<Fixture> => {
  const configDir = await mkdtemp(join(tmpdir(), 'slack-sock-'));
  await writeFile(join(configDir, 'slack-threads.json'), JSON.stringify({ '/r|hub-1|asking': { channel: 'C1', ts: '1.2', repoPath: '/r', id: 'hub-1', kind: 'card' }, '/r|hub-2|a|b|c': { channel: 'C1', ts: '5.6', repoPath: '/r', id: 'hub-2', kind: 'card' } }));
  const sockets: FakeWS[] = [];
  const f: Fixture = {
    configDir, sockets, posts: [], markerAt: undefined, notesDone: 0, threads: [], lookups: [], pending: [], releases: [], closing: false, handles: [],
    WS: class extends FakeWS {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    } as unknown as typeof WebSocket,
    dispatch: vi.fn().mockResolvedValue(null),
    track: (p) => {
      f.pending.push(p);
      return p;
    },
    fetchImpl: (async (url: string, init: RequestInit) => {
      const method = url.split('/').pop()!;
      f.posts.push({ method, body: init.body ? JSON.parse(String(init.body)) : {} });
      const res = new Response(JSON.stringify({ ok: true, url: 'wss://fake' }), { status: 200 });
      const json = res.json.bind(res);
      res.json = (): Promise<unknown> => f.track(json().then((v: unknown) => {
        if (method === 'chat.postMessage') f.notesDone++;
        return v;
      }));
      return res;
    }) as unknown as typeof fetch,
  };
  const fetchImpl = f.fetchImpl;
  f.fetchImpl = ((url: string, init: RequestInit) => f.track(fetchImpl(url, init))) as typeof fetch;
  byDir.set(configDir, f);
  return f;
};
// Wait until everything the case started has settled: repeat until a round starts no new lookup, dispatch or Slack call.
const settle = async (f: Fixture): Promise<void> => {
  for (let n = -1; n !== f.pending.length;) {
    n = f.pending.length;
    await Promise.allSettled(f.pending);
    await new Promise((r) => setImmediate(r));
  }
};

// An event that queues no further work: wait for the thread lookup it makes (if any) to finish, then for the microtasks after it.
const flush = async (): Promise<void> => {
  await new Promise((r) => setImmediate(r));
  await Promise.all(fx.lookups);
  await new Promise((r) => setImmediate(r));
};

const ready = (): Promise<void> => vi.waitFor(() => expect(fx.sockets).toHaveLength(1));
const ev = (extra: Record<string, unknown> = {}, id = 'Ev1'): unknown => ({
  envelope_id: `e-${id}`, type: 'events_api', payload: { event_id: id, event: { type: 'message', channel: 'C1', thread_ts: '1.2', user: 'U1', text: 'yes', ts: '1.3', ...extra } },
});
const notesOf = (f: Fixture): string[] => f.posts.filter((p) => p.method === 'chat.postMessage').map((p) => String(p.body.text));
const notes = (): string[] => notesOf(fx);
const user = { id: 'h1', email: 'a@b.c', name: 'A' };
// Queue a marker reply last on `thread` (the thread the tested replies are on) and wait until its own note is done. A thread runs its replies one
// at a time, so the marker's caller lookup (`markerAt`) starts only once every earlier reply is done, and the one note after it is the marker's.
const drain = async (ws: FakeWS, thread = '1.2'): Promise<void> => {
  fx.markerAt = undefined;
  ws.push(ev({ user: 'UD', thread_ts: thread }, 'drain'));
  await vi.waitFor(() => {
    expect(fx.markerAt).toBeDefined();
    expect(notes()).toHaveLength(fx.markerAt! + 1);
    expect(fx.notesDone).toBe(fx.markerAt! + 1);
  });
  expect(fx.posts.pop()!.body).toMatchObject({ thread_ts: thread, text: expect.stringMatching(/not mapped to a hub user/) });
};

const start = (over: Record<string, unknown> = {}): { close(): void } => {
  const f = fx;
  const of = (over.ofRegistration ?? (async (r: { userId: string }) => (r.userId === 'h1' ? { user, owner: false } : undefined))) as SlackAnswerConfig['ofRegistration'];
  const h = startSlackAnswers({
    appToken: 'xapp-1', botToken: 'xoxb-1', channel: 'C1', users: 'U1=h1,UD=drain', configDir: f.configDir, ctx: { fx: f } as unknown as RpcContext,
    fetchImpl: f.fetchImpl, WebSocketImpl: f.WS, backoffStartMs: 5, ...over,
    // The drain marker: record where its note will land, then answer as unmapped so it posts exactly one note.
    ofRegistration: (r) => f.track((async () => {
      if (r.userId !== 'drain') return of(r);
      f.markerAt = notesOf(f).length;
      return undefined;
    })()),
  });
  f.handles.push(h);
  return h;
};
// A mock that hangs until the case ends; once teardown has started it no longer hangs, so late work cannot block settle().
const hang = (f = fx): Promise<null> => (f.closing ? Promise.resolve(null) : new Promise((r) => f.releases.push(() => r(null))));

beforeEach(async () => {
  fx = await newFixture();
});
afterEach(async () => {
  const f = fx;
  f.closing = true;
  f.handles.forEach((h) => h.close());
  f.releases.forEach((r) => r());
  await settle(f);
  byDir.delete(f.configDir);
  vi.restoreAllMocks();
});

describe('slack answers', () => {
  test('a mapped user\'s reply dispatches reply_needs_you with a non-owner caller', async () => {
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev());
    await drain(fx.sockets[0]!);
    expect(fx.dispatch).toHaveBeenCalledTimes(1);
    const [ctx, cmd, args, caller] = fx.dispatch.mock.calls[0]!;
    expect(cmd).toBe('reply_needs_you');
    expect(args).toEqual({ repoPath: '/r', id: 'hub-1', kind: 'card', body: 'yes' });
    expect(caller).toEqual({ user, owner: false });
    expect(ctx.actor).toMatchObject({ id: 'h1', admin: false });
    expect(notes()).toEqual([]);
    h.close();
  });

  test('unmapped user: no answer, one note', async () => {
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev({ user: 'U9' }));
    await drain(fx.sockets[0]!);
    expect(fx.dispatch).not.toHaveBeenCalled();
    expect(notes()).toHaveLength(1);
    h.close();
  });

  test('a gone hub user counts as unmapped', async () => {
    const h = start({ ofRegistration: async () => undefined });
    await ready();
    fx.sockets[0]!.push(ev());
    await drain(fx.sockets[0]!);
    expect(fx.dispatch).not.toHaveBeenCalled();
    expect(notes()).toHaveLength(1);
    h.close();
  });

  test.each(['repository is not visible to you', 'this hub does not accept writes', 'hub-1 is not waiting for an answer'])('a refusal (%s) becomes one thread note', async (msg) => {
    fx.dispatch.mockRejectedValue(new BadRequestError(msg));
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev());
    await drain(fx.sockets[0]!);
    expect(fx.dispatch).toHaveBeenCalledTimes(1);
    expect(notes()).toEqual([msg]);
    expect(fx.posts.find((p) => p.method === 'chat.postMessage')!.body).toMatchObject({ channel: 'C1', thread_ts: '1.2' });
    h.close();
  });

  test('a second reply after the item was answered gets the refusal and answers nothing more', async () => {
    let answered = false;
    fx.dispatch.mockImplementation(async () => {
      await Promise.resolve();
      if (answered) throw new BadRequestError('already answered');
      answered = true;
      return null;
    });
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev({}, 'A'));
    fx.sockets[0]!.push(ev({ text: 'again' }, 'B'));
    await drain(fx.sockets[0]!);
    expect(fx.dispatch).toHaveBeenCalledTimes(2);
    expect(notes()).toEqual(['already answered']);
    h.close();
  });

  test('a reason containing | still resolves to the right repoPath and id', async () => {
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev({ thread_ts: '5.6' }));
    await drain(fx.sockets[0]!, '5.6');
    expect(fx.dispatch.mock.calls[0]![2]).toMatchObject({ repoPath: '/r', id: 'hub-2' });
    h.close();
  });

  test('an internal error is not posted to the channel', async () => {
    fx.dispatch.mockRejectedValue(new Error('ENOENT /secret/path'));
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev());
    await drain(fx.sockets[0]!);
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).not.toContain('secret');
    h.close();
  });

  test('a forbidden refusal posts the hub message, redacted', async () => {
    fx.dispatch.mockRejectedValue(new ForbiddenError('no access, token ghp_' + 'a'.repeat(36)));
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev());
    await drain(fx.sockets[0]!);
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toContain('no access');
    expect(notes()[0]).not.toContain('ghp_aaaa');
    h.close();
  });

  test('close() during a pending connect opens no socket', async () => {
    const f = fx;
    let gated = false;
    const gate = hang(f); // fixture-owned, so teardown opens it even if the case fails before release()
    const release = f.releases.at(-1)!;
    const slow = ((url: string, init: RequestInit) => f.track((async () => {
      gated = true;
      await gate;
      return f.fetchImpl(url, init);
    })())) as unknown as typeof fetch;
    const h = start({ fetchImpl: slow });
    await vi.waitFor(() => expect(gated).toBe(true));
    h.close();
    release();
    await vi.waitFor(() => expect(fx.posts.map((p) => p.method)).toEqual(['apps.connections.open']));
    await settle(fx);
    expect(fx.sockets).toHaveLength(0);
  });

  test.each([
    ['bot message', { bot_id: 'B1' } as Record<string, unknown>],
    ['edit', { subtype: 'message_changed' }],
    ['delete', { subtype: 'message_deleted' }],
    ['other channel', { channel: 'C2' }],
    ['non-thread', { thread_ts: undefined }],
    ['unknown thread', { thread_ts: '9.9' }],
    ['empty text', { text: '  ' }],
  ])('ignores %s', async (_n, extra) => {
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev(extra));
    await settle(fx);
    expect(fx.threads).toEqual(extra.thread_ts === '9.9' ? ['9.9'] : []);
    expect(fx.dispatch).not.toHaveBeenCalled();
    expect(notes()).toEqual([]);
    h.close();
  });

  test('caps the answer at 10000 characters', async () => {
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev({ text: 'x'.repeat(20000) }));
    await drain(fx.sockets[0]!);
    expect(fx.dispatch.mock.calls[0]![2].body).toHaveLength(10000);
    h.close();
  });

  test('acks envelopes, ignores duplicate event_ids, reconnects after a disconnect', async () => {
    const h = start();
    await ready();
    const first = fx.sockets[0]!;
    first.push(ev({}, 'D'));
    first.push(ev({}, 'D'));
    await drain(first);
    expect(first.sent).toEqual(['D', 'D', 'drain'].map((id) => JSON.stringify({ envelope_id: `e-${id}` })));
    expect(fx.dispatch).toHaveBeenCalledTimes(1);
    first.push({ type: 'disconnect', reason: 'refresh_requested' });
    await vi.waitFor(() => expect(fx.sockets).toHaveLength(2));
    expect(first.closed).toBe(true);
    expect(fx.posts.filter((p) => p.method === 'apps.connections.open')).toHaveLength(2);
    h.close();
  });
});

describe('app token', () => {
  test('is removed from process.env and childEnv()', () => {
    process.env.TASKCELL_SLACK_APP_TOKEN = 'xapp-secret';
    expect(takeSlackAppToken()).toBe('xapp-secret');
    expect(process.env.TASKCELL_SLACK_APP_TOKEN).toBeUndefined();
    expect(JSON.stringify(createCredentialService(fx.configDir, [], 'secret').childEnv())).not.toContain('xapp-secret');
  });
});

describe('slack answers: isolation and redaction', () => {
  test('a hung reply does not block a reply in another thread', async () => {
    fx.dispatch.mockImplementation(async (_c: unknown, _m: string, a: { id: string }) => (a.id === 'hub-1' ? hang() : null));
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev({}, 'A'));
    fx.sockets[0]!.push(ev({ thread_ts: '5.6' }, 'B'));
    await vi.waitFor(() => expect(fx.dispatch.mock.calls.map((c) => c[2].id).sort()).toEqual(['hub-1', 'hub-2']));
    h.close();
  });

  test('a hung reply releases its own thread after the timeout', async () => {
    fx.dispatch.mockImplementationOnce(() => hang());
    const h = start({ replyTimeoutMs: 20 });
    await ready();
    fx.sockets[0]!.push(ev({}, 'A'));
    fx.sockets[0]!.push(ev({ text: 'again' }, 'B'));
    await vi.waitFor(() => expect(fx.dispatch).toHaveBeenCalledTimes(2));
    h.close();
  });

  test('stripPaths covers single-segment, file://, drive, UNC and spaced paths', async () => {
    fx.dispatch.mockRejectedValue(new BadRequestError('a /workspace b file:///etc/x c C:/srv/r d \\\\host\\share\\f e /Users/John Smith/repo f'));
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev());
    await drain(fx.sockets[0]!);
    expect(notes()).toEqual(['a [path] b [path] c [path] d [path] e [path] f']);
    h.close();
  });

  test('a reply that timed out while its caller was looked up is not dispatched afterwards', async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((r) => { release = r; });
    fx.releases.push(() => release());
    let lookedUp = 0;
    const h = start({ replyTimeoutMs: 20, ofRegistration: async () => { lookedUp++; await slow; return { user, owner: false }; } });
    await ready();
    fx.sockets[0]!.push(ev());
    await vi.waitFor(() => expect(lookedUp).toBe(1));
    await drain(fx.sockets[0]!); // queued behind the reply, so it runs only once the timeout released the thread
    release();
    await settle(fx);
    expect(fx.dispatch).not.toHaveBeenCalled();
    h.close();
  });

  test('stripPaths covers paths after a dot: ../, ./ and a name ending in a dot', async () => {
    fx.dispatch.mockRejectedValue(new BadRequestError('a ../../srv/hub/repos/x b foo./etc/passwd c 1./srv/a d ./srv/hub/x'));
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev());
    await drain(fx.sockets[0]!);
    expect(notes().join(' ')).not.toMatch(/srv|etc/);
    h.close();
  });

  test('replies in one thread run in order', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fx.releases.push(() => release());
    fx.dispatch.mockImplementation(async (_c: unknown, _m: string, a: { body: string }) => {
      order.push(`start ${a.body}`);
      if (a.body === 'one') await gate;
      order.push(`end ${a.body}`);
      return null;
    });
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev({ text: 'one' }, 'A'));
    fx.sockets[0]!.push(ev({ text: 'two' }, 'B'));
    await vi.waitFor(() => expect(order).toEqual(['start one']));
    await flush(); // had 'two' not waited for 'one', it would have looked up its thread and dispatched by now
    expect(order).toEqual(['start one']);
    release();
    await drain(fx.sockets[0]!);
    expect(order).toEqual(['start one', 'end one', 'start two', 'end two']);
    h.close();
  });

  test('the note posted to the channel has no absolute paths', async () => {
    fx.dispatch.mockRejectedValue(new BadRequestError("cannot read /home/hub/repos/x/.git/config or C:\\srv\\repo\\a.txt"));
    const h = start();
    await ready();
    fx.sockets[0]!.push(ev());
    await drain(fx.sockets[0]!);
    expect(notes()).toEqual(['cannot read [path] or [path]']);
    h.close();
  });
});
