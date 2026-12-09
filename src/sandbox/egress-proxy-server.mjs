#!/usr/bin/env node
// Standalone zero-dep CONNECT proxy for the egress enclave sidecar. Only tunnels HTTPS CONNECT to
// allowlisted domains on port 443 that resolve to public addresses (others 403). ALLOW and TRUSTED
// (comma-separated; TRUSTED = custom endpoints exempt from the port/address rule) and PORT come from env. The allow
// semantics (exact or subdomain) are imported from the shared `egress-allow.mjs`, which the host
// `docker cp`'s next to this file — the SAME module egress-proxy.ts uses, so the two never drift.
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { writeSync } from 'node:fs';
import { resolveConnectTarget, connectOptions, createRunRefusals, proxyRunKey, normalizeEgressHost, MAX_RUNS, MAX_RUN_AGE_MS, RUN_ALLOW_PATH, SNAPSHOT_PATH } from './egress-allow.mjs';

// Synchronous stdout: `docker logs` reads a pipe, and async console.log buffers can be dropped by
// process.exit — the crash evidence is the point, so it must flush before death (PR #353 review).
// Best-effort even so: a saturated non-blocking pipe can make writeSync itself throw (EAGAIN), and
// a logger that throws while handling a failure would mask the failure.
const log = (line) => {
  try {
    writeSync(1, `${line}\n`);
  } catch {
    /* the pipe is gone or full — dying silently here would still exit nonzero below */
  }
};

const ALLOW = (process.env.ALLOW ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s !== '');
// Exact hosts (configured custom endpoints) that may use any port and resolve to private addresses.
const TRUSTED = (process.env.TRUSTED ?? '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter((s) => s !== '');
// Upstream hosts an LLM-proxy sidecar owns: no project allowance ever re-opens them (see projectEntryFor).
const RESERVED = (process.env.RESERVED ?? '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter((s) => s !== '');
const PORT = Number(process.env.PORT ?? '8080');

// Project allowances per run (registered by the host on the loopback, see RUN_ALLOW_PATH) and the ones a run actually
// used: an entry is stamped only after the upstream connection succeeded. A run's entries live until the host releases
// them (DELETE) when the run ends. At MAX_RUNS registrations a new one is refused, never a live run's evicted (the
// refused run stays on the base allowlist and the host warns), unless the oldest is past the maximum run age: a run
// whose release was lost. RUN_ALLOW_MAX_AGE_MS overrides that age (tests).
const MAX_AGE_MS = Number(process.env.RUN_ALLOW_MAX_AGE_MS ?? MAX_RUN_AGE_MS);
const runAllow = new Map(); // run -> { hosts, at }
const runUsed = new Map();
const release = (run) => {
  runAllow.delete(run);
  runUsed.delete(run);
};
const MAX_ALLOW_BODY = 64 * 1024;

// The proxy must not die silently mid-run (dogfood #352: a dead proxy bricks every remaining
// stage with ConnectionRefused). It runs as container PID 1 under `--restart on-failure`, so the
// right response to the unexpected is: write the reason to stdout (docker logs) and let docker
// restart a fresh process — never a silent exit, never limping on in unknown state.
process.on('uncaughtException', (err) => {
  log(`egress proxy crashed: ${err?.stack ?? err}`);
  process.exit(1);
});

// Refused destinations (host:port only) per run: a run's proxy URL carries its credential (see proxyRunKey), so
// runs sharing this proxy (a `watch` worker) never see each other's. Held in memory only, bounded (MAX_RUNS runs of
// MAX_REFUSED entries), so the untrusted cell cannot grow it; the host asks for a run's list on SNAPSHOT_PATH.
const refused = createRunRefusals();
// How long a snapshot request waits for earlier connections to get their verdict before it answers incomplete.
const SNAPSHOT_WAIT_MS = Number(process.env.SNAPSHOT_WAIT_MS ?? '15000');
// Connections (CONNECT and plain HTTP alike) whose first request has no verdict yet, numbered in the order their
// first request bytes arrived (not accept order: a snapshot socket may connect before a cell socket that sends first).
// A snapshot request waits for every lower number to settle:
// a refusal still in flight when the run's last command exits is not lost. A connection counts only once its first
// request bytes arrive (an idle, pre-opened socket never holds a snapshot back), and a CONNECT whose target is still
// resolving stays undecided until its verdict, even when the client closes the socket meanwhile.
const SEQ = Symbol('seq');
const DECIDED = Symbol('decided');
const RESOLVING = Symbol('resolving');
let accepted = 0;
const undecided = new Set();
const sequence = (socket) => (socket[SEQ] ??= ++accepted);
const decide = (socket) => {
  socket[DECIDED] = true;
  socket[RESOLVING] = false;
  undecided.delete(socket[SEQ]);
};
const settledBefore = (seq) => [...undecided].every((s) => s >= seq);
const waitSettled = async (seq) => {
  const deadline = Date.now() + SNAPSHOT_WAIT_MS;
  while (!settledBefore(seq)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
};
// The sandbox reaches this proxy over the enclave network, never over its loopback: only `docker exec` asks here.
const isLoopback = (addr) => addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
// A refused request without a run credential is asked for one (407 + Proxy-Authenticate: Basic): a client that sends
// its proxy credential only when challenged (libcurl `anyauth`, e.g. git) retries with it, and the refusal is then
// counted for its run.
const AUTH_CHALLENGE = 'Basic realm="taskcell-egress"';
// Plain HTTP is never forwarded, so every answer closes the connection: one request per socket keeps the snapshot
// barrier (per connection) exact, since a keep-alive socket's later request would carry no verdict tracking.
const CLOSE = { connection: 'close' };

createServer((req, res) => {
  const run = proxyRunKey(req.headers['proxy-authorization']);
  decide(req.socket);
  if (req.url === SNAPSHOT_PATH && isLoopback(req.socket.remoteAddress)) {
    waitSettled(sequence(req.socket)).then((complete) => {
      // A run whose log evicted a destination gets its retained list marked incomplete.
      const truncated = run !== undefined && refused.truncated(run);
      res.writeHead(200, { ...CLOSE, 'content-type': 'application/json' }).end(JSON.stringify({ complete: complete && !truncated, refusals: run === undefined ? [] : refused.snapshot(run) }));
    });
    return;
  }
  if (req.url === RUN_ALLOW_PATH && isLoopback(req.socket.remoteAddress) && run !== undefined) {
    if (req.method === 'GET') {
      res.writeHead(200, { ...CLOSE, 'content-type': 'application/json' }).end(JSON.stringify({ used: [...(runUsed.get(run) ?? [])] }));
      return;
    }
    if (req.method === 'DELETE') {
      release(run);
      res.writeHead(200, CLOSE).end('{}');
      return;
    }
    let body = '';
    req.on('data', (c) => {
      if (body.length <= MAX_ALLOW_BODY) body += c;
    });
    req.on('end', () => {
      try {
        const { hosts } = JSON.parse(body);
        const list = [...new Set((Array.isArray(hosts) ? hosts : []).map(normalizeEgressHost).filter((h) => h !== undefined))];
        // An empty list registers nothing (it only clears this run's entry), so it never takes a slot.
        if (list.length === 0) {
          release(run);
        } else {
          if (!runAllow.has(run) && runAllow.size >= MAX_RUNS) {
            // Map order is insertion order and a run registers once, so the first entry is the oldest.
            const [oldest, entry] = runAllow.entries().next().value;
            if (Date.now() - entry.at <= MAX_AGE_MS) {
              res.writeHead(503, CLOSE).end();
              return;
            }
            release(oldest);
          }
          runAllow.set(run, { hosts: list, at: runAllow.get(run)?.at ?? Date.now() });
        }
        res.writeHead(200, CLOSE).end('{}');
      } catch {
        res.writeHead(400, CLOSE).end();
      }
    });
    return;
  }
  if (run === undefined) {
    res.writeHead(407, { ...CLOSE, 'proxy-authenticate': AUTH_CHALLENGE }).end();
    return;
  }
  refused.record(run, req.url ?? '', true);
  res.writeHead(405, CLOSE).end('This proxy only supports HTTPS CONNECT.');
})
  .on('connection', (socket) => {
    socket.once('data', () => {
      if (!socket[DECIDED]) undecided.add(sequence(socket));
    });
    socket.once('close', () => {
      if (!socket[RESOLVING]) decide(socket);
    });
  })
  .on('error', (err) => {
    // A listen-time failure (EADDRINUSE, EACCES) MUST be fatal-nonzero: swallowing it ends the
    // process with exit 0, which --restart on-failure reads as success — the port-closed brick
    // this server exists to prevent (PR #353 review). Accept-level errors (EMFILE) keep serving.
    if (err.syscall === 'listen') {
      log(`egress proxy cannot bind: ${err}`);
      process.exit(1);
    }
    log(`egress proxy server error: ${err}`);
  })
  .on('clientError', (_err, socket) => socket.destroy())
  .on('connect', (req, clientSocket, head) => {
    // For 'connect' node hands over a raw socket with NO error listener. A client that RSTs while
    // the 403 (or 200) is in flight makes the write emit 'error' (EPIPE/ECONNRESET) — unhandled,
    // that is an uncaughtException → exit 1 → docker restart, and the CLI's aborted CONNECTs to
    // disallowed telemetry hosts repeat it until the restart cap kills the enclave for good
    // (dogfood #352, second failure). Absorb socket errors before the first write can happen.
    clientSocket.on('error', () => clientSocket.destroy());
    // Port 443 only and no private/loopback/link-local addresses, except for TRUSTED custom endpoints.
    const run = proxyRunKey(req.headers['proxy-authorization']);
    clientSocket[RESOLVING] = true;
    // The 'data' that carried this request may not have been seen yet: it must count as undecided until the verdict.
    if (!clientSocket[DECIDED]) undecided.add(sequence(clientSocket));
    resolveConnectTarget(req.url ?? '', ALLOW, TRUSTED, undefined, { projectHosts: run === undefined ? [] : (runAllow.get(run)?.hosts ?? []), reserved: RESERVED }).then((dest) => {
      if (dest === undefined && run !== undefined) refused.record(run, req.url ?? '');
      decide(clientSocket);
      if (dest === undefined) {
        clientSocket.end(run === undefined
          ? `HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: ${AUTH_CHALLENGE}\r\nContent-Length: 0\r\n\r\n`
          : 'HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      if (clientSocket.destroyed) return;
      const upstream = connect(connectOptions(dest), () => {
        // Counts only a real connection, and only for a host the project allowance (not the base list) opened.
        if (dest.projectEntry !== undefined && run !== undefined && runAllow.has(run)) runUsed.set(run, new Set([...(runUsed.get(run) ?? []), dest.projectEntry]));
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    }, () => { decide(clientSocket); clientSocket.destroy(); });
  })
  .listen(PORT, function () {
    // The ACTUALLY-bound port (PORT=0 ⇒ ephemeral), so the banner is truthful for tests/debugging.
    log(`egress proxy on ${this.address().port}; allow=${ALLOW.join(',')}`);
  });
