import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { EventBus, MAX_PENDING_WRITES, MAX_REPLAY_EVENTS, MAX_SSE_CLIENTS } from './events.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

class FakeRes extends EventEmitter {
  chunks: string[] = [];
  statusCode = 0;
  headers: Record<string, unknown> = {};
  ended = false;
  destroyed = false;
  nextWriteReturns = true;

  writeHead(status: number, headers?: Record<string, unknown>): this {
    this.statusCode = status;
    if (headers) this.headers = headers;
    return this;
  }
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return this.nextWriteReturns;
  }
  end(chunk?: string): void {
    if (chunk !== undefined) this.chunks.push(chunk);
    this.ended = true;
  }
  destroy(): void {
    this.destroyed = true;
    this.emit('close');
  }
}

function fakeReq(lastEventId?: string): IncomingMessage {
  return { headers: lastEventId !== undefined ? { 'last-event-id': lastEventId } : {} } as unknown as IncomingMessage;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('EventBus', () => {
  test('T-36 a published event reaches a connected client as id:/event:/data: frames', () => {
    const bus = new EventBus();
    const res = new FakeRes();
    bus.subscribe(fakeReq(), res as unknown as ServerResponse);
    bus.publish('api:event', { runId: 'run-0', event: { type: 'run-accepted' } });
    const frame = res.chunks.join('');
    expect(frame).toContain('id: 1');
    expect(frame).toContain('event: api:event');
    expect(frame).toContain('"runId":"run-0"');
  });

  test('T-37 Last-Event-ID replays only ids greater than it', () => {
    const bus = new EventBus();
    bus.publish('api:event', { n: 1 });
    bus.publish('api:event', { n: 2 });
    bus.publish('api:event', { n: 3 });
    const res = new FakeRes();
    bus.subscribe(fakeReq('1'), res as unknown as ServerResponse);
    const frame = res.chunks.join('');
    expect(frame).not.toContain('"n":1');
    expect(frame).toContain('"n":2');
    expect(frame).toContain('"n":3');
  });

  test('T-38 an id older than the ring emits stream-reset', () => {
    const bus = new EventBus();
    for (let i = 0; i < MAX_REPLAY_EVENTS + 10; i += 1) bus.publish('api:event', { n: i });
    const res = new FakeRes();
    bus.subscribe(fakeReq('1'), res as unknown as ServerResponse);
    const frame = res.chunks.join('');
    expect(frame).toContain('event: stream-reset');
    expect(frame).toContain('read_run_events');
  });

  test('T-39 keepalive comment emitted on the interval', () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    const res = new FakeRes();
    bus.subscribe(fakeReq(), res as unknown as ServerResponse);
    bus.startKeepalive(15_000);
    vi.advanceTimersByTime(15_000);
    expect(res.chunks.some((c) => c.includes(':ka'))).toBe(true);
    bus.close();
  });

  test('T-40 client cap returns 503 beyond MAX_SSE_CLIENTS', () => {
    const bus = new EventBus();
    const clients: FakeRes[] = [];
    for (let i = 0; i < MAX_SSE_CLIENTS; i += 1) {
      const res = new FakeRes();
      bus.subscribe(fakeReq(), res as unknown as ServerResponse);
      clients.push(res);
    }
    const overflow = new FakeRes();
    const ok = bus.subscribe(fakeReq(), overflow as unknown as ServerResponse);
    expect(ok).toBe(false);
    expect(overflow.statusCode).toBe(503);
    expect(bus.clientCount).toBe(MAX_SSE_CLIENTS);
  });

  test('T-41 a slow client exceeding the pending-write cap is destroyed and others keep receiving', () => {
    const bus = new EventBus();
    const slow = new FakeRes();
    slow.nextWriteReturns = false;
    const fast = new FakeRes();
    bus.subscribe(fakeReq(), slow as unknown as ServerResponse);
    bus.subscribe(fakeReq(), fast as unknown as ServerResponse);

    for (let i = 0; i < MAX_PENDING_WRITES + 2; i += 1) bus.publish('api:event', { n: i });

    expect(slow.destroyed).toBe(true);
    expect(bus.clientCount).toBe(1);
    const fastFrame = fast.chunks.join('');
    expect(fastFrame).toContain(`"n":${MAX_PENDING_WRITES + 1}`);
  });
});

describe('EventBus revalidate', () => {
  test('a client whose authorize now answers undefined is ended (sign-out, revoke)', async () => {
    const bus = new EventBus();
    const res = new FakeRes();
    let allowed = true;
    const authorize = async (): Promise<(() => boolean) | undefined> => (allowed ? () => true : undefined);
    bus.subscribe(fakeReq(), res as unknown as ServerResponse, () => true, authorize);
    allowed = false;
    await bus.revalidate();
    expect(res.destroyed).toBe(true);
    expect(bus.clientCount).toBe(0);
  });

  test('a narrowed filter applies to later events (member removed from a team)', async () => {
    const bus = new EventBus();
    const res = new FakeRes();
    let filter = (): boolean => true;
    bus.subscribe(fakeReq(), res as unknown as ServerResponse, () => true, async () => filter);
    filter = () => false;
    await bus.revalidate();
    bus.publish('api:event', { n: 1 });
    expect(res.chunks.join('')).not.toContain('"n":1');
    expect(bus.clientCount).toBe(1);
  });

  test('while a pass is pending, a still-authorized member keeps receiving their events', async () => {
    const bus = new EventBus();
    const res = new FakeRes();
    let release!: () => void;
    const answered = new Promise<void>((ok) => (release = ok));
    const mine = (data: unknown): boolean => (data as { repoPath?: string }).repoPath === '/r';
    bus.subscribe(fakeReq(), res as unknown as ServerResponse, mine, async () => {
      await answered;
      return mine;
    });
    const pass = bus.revalidate();
    bus.publish('api:event', { repoPath: '/r', n: 'during' });
    expect(res.chunks.join('')).toContain('during');
    release();
    await pass;
    bus.publish('api:event', { repoPath: '/r', n: 'after' });
    expect(res.chunks.join('')).toContain('after');
  });

  test('concurrent calls coalesce into one follow-up pass', async () => {
    const bus = new EventBus();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((ok) => (release = ok));
    bus.subscribe(fakeReq(), new FakeRes() as unknown as ServerResponse, () => true, async () => {
      calls += 1;
      await gate;
      return () => true;
    });
    const a = bus.revalidate();
    const b = bus.revalidate();
    const c = bus.revalidate();
    release();
    await Promise.all([a, b, c]);
    expect(calls).toBe(2);
  });

  test('a stale answer never overwrites a newer filter; a client subscribing mid-pass is re-checked', async () => {
    const bus = new EventBus();
    // A bystander holds the first pass open.
    let releaseFirst!: () => void;
    const first = new Promise<void>((ok) => (releaseFirst = ok));
    bus.subscribe(fakeReq(), new FakeRes() as unknown as ServerResponse, () => true, async () => {
      await first;
      return () => true;
    });
    const pass = bus.revalidate();
    // A client joins mid-pass: re-checked at once (answer 1, held), then by the follow-up pass (answer 2).
    const res = new FakeRes();
    const answers: Array<(v: (() => boolean) | undefined) => void> = [];
    bus.subscribe(fakeReq(), res as unknown as ServerResponse, () => true, () => new Promise((ok) => answers.push(ok)));
    expect(answers).toHaveLength(1);
    void bus.revalidate();
    releaseFirst();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!(() => false); // newer: revoked from the repository
    await pass;
    answers[0]!(() => true); // older answer arrives late
    await Promise.resolve();
    await Promise.resolve();
    bus.publish('api:event', { n: 1 });
    expect(res.chunks.join('')).not.toContain('"n":1');
  });

  test('a client without authorize (token holder) is untouched', async () => {
    const bus = new EventBus();
    const res = new FakeRes();
    bus.subscribe(fakeReq(), res as unknown as ServerResponse);
    await bus.revalidate();
    bus.publish('api:event', { n: 1 });
    expect(res.chunks.join('')).toContain('"n":1');
  });
});

describe('EventBus restart', () => {
  test('an id newer than any issued (restarted hub) emits stream-reset', () => {
    const bus = new EventBus();
    bus.publish('api:event', { n: 1 });
    const res = new FakeRes();
    bus.subscribe(fakeReq('700'), res as unknown as ServerResponse);
    expect(res.chunks.join('')).toContain('event: stream-reset');
  });
});
