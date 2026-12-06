// SSE fan-out for the hub's two server->client event channels (`api:event`, `vanguard:changed`),
// plus a bounded ring buffer for `Last-Event-ID` reconnect replay. Chosen over WebSocket (see
// docs/hub.md / tech spec §2.4): both existing `listen()` call sites in apps/desktop/src are
// server-to-client only, so a one-way stream is sufficient and `Last-Event-ID` gives backlog replay
// without hand-rolled sequence tracking.
import { encodeEvent, STREAM_RESET_EVENT } from '../hub-wire.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

/** The RPC a client falls back to for history the ring no longer holds (src/hub/run-events.ts). */
export const RUN_EVENTS_COMMAND = 'read_run_events';
/** Ring buffer size: covers several runs' reconnect window without unbounded memory growth. */
export const MAX_REPLAY_EVENTS = 500;
/** A browser left open in many tabs must not exhaust server file descriptors. */
export const MAX_SSE_CLIENTS = 16;
/** Consecutive backpressured writes before a slow client is dropped (it will reconnect and replay). */
export const MAX_PENDING_WRITES = 256;
/** Idle proxy timeouts are commonly 30-60s; keep well under that. */
export const KEEPALIVE_MS = 15_000;

interface BufferedEvent {
  id: number;
  event: string;
  data: unknown;
}

interface ClientState {
  res: ServerResponse;
  pendingWrites: number;
  /** Per-subscriber filter (a team member sees only their repositories' events); absent = everything. */
  visible?: Visible;
  /** Re-asks who this client is now: a filter, or undefined when it is no longer authorized (the stream ends). */
  authorize?: Authorize;
  /** Bumped by each re-check; an answer is applied only if no newer re-check started meanwhile. */
  generation: number;
}

export type Visible = (data: unknown) => boolean;
export type Authorize = () => Promise<Visible | undefined>;

/** Backstop for a revocation nothing announced: how often an authorized stream is re-checked. */
export const REVALIDATE_MS = 30_000;

export class EventBus {
  private nextId = 1;
  private readonly ring: BufferedEvent[] = [];
  private readonly clients = new Map<ServerResponse, ClientState>();
  private keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  private revalidateTimer: ReturnType<typeof setInterval> | undefined;
  private revalidating: Promise<void> | undefined;
  private revalidateAgain = false;

  get clientCount(): number {
    return this.clients.size;
  }

  /** Publish one event to every connected client and the replay ring. Returns the SSE id it was given. */
  publish(event: string, data: unknown): number {
    const entry: BufferedEvent = { id: this.nextId++, event, data };
    this.ring.push(entry);
    if (this.ring.length > MAX_REPLAY_EVENTS) this.ring.shift();
    for (const client of this.clients.values()) this.writeEntry(client, entry);
    return entry.id;
  }

  private writeEntry(client: ClientState, entry: BufferedEvent): void {
    if (client.visible !== undefined && !client.visible(entry.data)) return;
    const flushed = this.tryWrite(client.res, encodeEvent(entry.id, entry.event, entry.data));
    if (flushed === undefined) return; // write threw; client already dropped
    if (flushed) {
      client.pendingWrites = 0;
    } else {
      client.pendingWrites += 1;
      if (client.pendingWrites > MAX_PENDING_WRITES) this.drop(client.res);
    }
  }

  /** Write, dropping the client on a thrown error. Returns `res.write`'s own return value
   * (whether the data was flushed vs. buffered due to backpressure), or undefined if it threw. */
  private tryWrite(res: ServerResponse, data: string): boolean | undefined {
    try {
      return res.write(data);
    } catch {
      this.drop(res);
      return undefined;
    }
  }

  private drop(res: ServerResponse): void {
    this.clients.delete(res);
    try {
      res.destroy();
    } catch {
      // already gone
    }
  }

  /**
   * Attach an HTTP response as an SSE client. Returns false (having already responded 503) when the
   * client cap is hit. `req`'s `Last-Event-ID` header, when present, replays buffered events newer than
   * it, or emits a single `stream-reset` frame when the gap exceeds the ring's retention.
   */
  subscribe(req: IncomingMessage, res: ServerResponse, visible?: Visible, authorize?: Authorize): boolean {
    if (this.clients.size >= MAX_SSE_CLIENTS) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('too many connected event-stream clients');
      return false;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const client: ClientState = {
      res,
      pendingWrites: 0,
      generation: 0,
      ...(visible !== undefined ? { visible } : {}),
      ...(authorize !== undefined ? { authorize } : {}),
    };
    this.clients.set(res, client);

    const lastEventIdHeader = req.headers['last-event-id'];
    const lastEventIdRaw = Array.isArray(lastEventIdHeader) ? lastEventIdHeader[0] : lastEventIdHeader;
    const lastEventId = typeof lastEventIdRaw === 'string' ? Number(lastEventIdRaw) : undefined;
    if (lastEventId !== undefined && Number.isFinite(lastEventId)) {
      const oldest = this.ring[0]?.id;
      // Older than the ring, or newer than any id issued (a restarted hub numbers from 1 again): the
      // ring cannot replay the gap. The reset names the durable per-run log to read instead.
      if ((oldest !== undefined && lastEventId < oldest - 1) || lastEventId >= this.nextId) {
        if (this.tryWrite(res, encodeEvent(undefined, STREAM_RESET_EVENT, { fallback: RUN_EVENTS_COMMAND })) === undefined) return true;
      } else {
        for (const entry of this.ring) {
          if (entry.id > lastEventId) this.writeEntry(client, entry);
        }
      }
    }

    res.on('close', () => this.clients.delete(res));
    // Its filter may predate a revoke the running pass is applying: re-check it too.
    if (this.revalidating !== undefined) void this.recheck(client);
    return true;
  }

  /**
   * Re-authorize every client that has an `authorize`: a revoked one is ended, others get a fresh filter.
   * Until its answer arrives a client keeps its current filter, so a still-authorized member misses
   * nothing. Concurrent calls coalesce: a call during a pass runs one more pass after it, and every
   * caller's promise settles when the passes are done.
   */
  revalidate(): Promise<void> {
    if (this.revalidating !== undefined) {
      this.revalidateAgain = true;
      return this.revalidating;
    }
    this.revalidating = (async (): Promise<void> => {
      do {
        this.revalidateAgain = false;
        await Promise.all([...this.clients.values()].map((client) => this.recheck(client)));
      } while (this.revalidateAgain);
    })().finally(() => {
      this.revalidating = undefined;
    });
    return this.revalidating;
  }

  private async recheck(client: ClientState): Promise<void> {
    const { authorize } = client;
    if (authorize === undefined) return;
    const generation = ++client.generation;
    const next = await authorize().catch(() => undefined);
    if (generation !== client.generation || !this.clients.has(client.res)) return;
    if (next === undefined) this.drop(client.res);
    else client.visible = next;
  }

  /** Start the keepalive comment timer (idempotent). */
  startKeepalive(intervalMs: number = KEEPALIVE_MS): void {
    if (this.keepaliveTimer !== undefined) return;
    this.keepaliveTimer = setInterval(() => {
      for (const client of this.clients.values()) {
        this.tryWrite(client.res, ':ka\n\n');
      }
    }, intervalMs);
    this.keepaliveTimer.unref?.();
    this.revalidateTimer = setInterval(() => void this.revalidate(), REVALIDATE_MS);
    this.revalidateTimer.unref?.();
  }

  /** Dispose all connected clients and stop the keepalive timer. Idempotent. */
  close(): void {
    if (this.keepaliveTimer !== undefined) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = undefined;
    }
    if (this.revalidateTimer !== undefined) {
      clearInterval(this.revalidateTimer);
      this.revalidateTimer = undefined;
    }
    for (const res of [...this.clients.keys()]) {
      try {
        res.end();
      } catch {
        // already gone
      }
    }
    this.clients.clear();
  }
}
