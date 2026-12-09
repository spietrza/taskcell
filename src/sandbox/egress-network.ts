import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { SandboxError } from '../core/errors.js';
import { DEFAULT_EGRESS_ALLOWLIST } from './egress-proxy.js';
import { RUN_ALLOW_PATH, SNAPSHOT_PATH, refusedTarget } from './egress-allow.mjs';
import type { EgressRefusal, RunProxyCredential } from './egress-refusals.js';
import { ownerLabelArgs } from './limits.js';
import { startSidecar, defaultDocker } from './sidecar.js';
import type { DockerRunner } from './sidecar.js';

const PROXY_PORT = 8080;
// End-to-end deadline for the snapshot read (docker exec + loopback request); the client's own HTTP deadline is shorter.
const SNAPSHOT_DEADLINE_MS = 30_000;
// Run inside the proxy container (`docker exec … node -e`): asks the proxy on its loopback for one run's refusals.
// argv[1] is the snapshot path, argv[2] the run's Proxy-Authorization value; PORT is the container's own env.
export const SNAPSHOT_CLIENT = [
  "const r = require('node:http').get({ host: '127.0.0.1', port: process.env.PORT, path: process.argv[1], headers: { 'proxy-authorization': process.argv[2] } }, (res) => {",
  "  let body = ''; res.on('data', (c) => { body += c; });",
  "  res.on('end', () => { process.stdout.write(body); process.exitCode = res.statusCode === 200 ? 0 : 1; });",
  '});',
  `r.setTimeout(Number(process.argv[3] ?? ${SNAPSHOT_DEADLINE_MS - 5000}), () => r.destroy(new Error('snapshot request timed out')));`,
  "r.on('error', (e) => { process.stderr.write(String(e)); process.exitCode = 1; });",
].join('\n');
// Run inside the proxy container: one request to the proxy's loopback with a method and optional JSON body.
// argv[1] path, argv[2] the run's Proxy-Authorization value, argv[3] method, argv[4] body (POST).
const RUN_ALLOW_CLIENT = [
  "const body = process.argv[4];",
  "const r = require('node:http').request({ host: '127.0.0.1', port: process.env.PORT, path: process.argv[1], method: process.argv[3], headers: { 'proxy-authorization': process.argv[2], ...(body === undefined ? {} : { 'content-type': 'application/json' }) } }, (res) => {",
  "  let out = ''; res.on('data', (c) => { out += c; });",
  "  res.on('end', () => { process.stdout.write(out); process.exitCode = res.statusCode === 200 ? 0 : 1; });",
  '});',
  "r.setTimeout(20000, () => r.destroy(new Error('request timed out')));",
  "r.on('error', (e) => { process.stderr.write(String(e)); process.exitCode = 1; });",
  "r.end(body);",
].join('\n');
// Resolves to dist/sandbox/egress-proxy-server.mjs (built) or src/... (tsx) — next to this module.
const PROXY_SCRIPT = fileURLToPath(new URL('./egress-proxy-server.mjs', import.meta.url));
// Shared allow logic the server imports via a relative `./egress-allow.mjs`; cp'd into the SAME
// /tmp dir so that relative import resolves inside the container.
const PROXY_LOGIC = fileURLToPath(new URL('./egress-allow.mjs', import.meta.url));

export interface EgressEnclave {
  /** Internal docker network the sandbox must join (no route to the internet, only to the proxy). */
  network: string;
  /** Proxy URL reachable from inside the internal network (by container name). */
  proxyUrl: string;
  /**
   * The destinations the proxy refused so far for one run (`host:port` only) with counts. Waits for every request the
   * proxy had accepted to get its verdict; throws when it cannot read a complete list.
   */
  refusals: (run: RunProxyCredential) => Promise<EgressRefusal[]>;
  /** Replace the project allowances (normalized hostnames) this run's proxy credential gets; throws when the proxy did not take them. */
  allowRun: (run: RunProxyCredential, hosts: readonly string[]) => Promise<void>;
  /** The allowance entries this run actually connected through (after the upstream connection succeeded). */
  usedRunHosts: (run: RunProxyCredential) => Promise<string[]>;
  /** Drop this run's allowances and usage from the proxy (the run ended); frees its slot. */
  releaseRun: (run: RunProxyCredential) => Promise<void>;
  destroy: () => Promise<void>;
}

/**
 * Hard egress enforcement: an `--internal` docker network (no internet) plus a proxy sidecar attached
 * to both that network and the default bridge. The sandbox joins only the internal network, so its
 * sole route out is the proxy — even a process that ignores HTTPS_PROXY has nowhere else to go. The
 * proxy only tunnels CONNECT to the allowlist. Caller joins the sandbox to `network` and points its
 * HTTPS_PROXY at `proxyUrl`, then calls destroy().
 *
 * The proxy node process is PID 1 with `--restart on-failure` — NOT a `sleep infinity` container
 * with an `exec -d`'d node (dogfood #352): there, a mid-run death of the exec'd process (OOM kill in
 * the 256 MB cgroup, a crash) left the container "Up" with the port closed, every later stage burned
 * minutes retrying into ConnectionRefused, and `docker logs` had nothing — exec'd stdout goes
 * nowhere. PID-1 + restart means docker both records the output and revives the proxy.
 */
export async function startEgressEnclave(
  /** `trusted`: exact allowlisted hosts (configured custom endpoints) exempt from the 443-only and
   *  no-private-address rules, so a LAN or non-443 https endpoint keeps working. */
  opts: { allowlist?: readonly string[]; trusted?: readonly string[]; /** Hosts an LLM-proxy sidecar owns: a project allowance never opens them. */ reserved?: readonly string[]; image?: string; docker?: DockerRunner } = {},
): Promise<EgressEnclave> {
  const docker = opts.docker ?? defaultDocker;
  const allowlist = opts.allowlist ?? DEFAULT_EGRESS_ALLOWLIST;
  const id = randomUUID().slice(0, 8);
  const network = `vg-egr-${id}`;
  const proxy = `vg-proxy-${id}`;
  const networkCreate = await docker(['network', 'create', '--internal', ...ownerLabelArgs(), network]);
  if (networkCreate.exitCode !== 0) throw new SandboxError(`Failed to start egress enclave ${id}`, { cause: new Error(`docker network create failed: ${networkCreate.stderr}`) });
  try {
    const sidecar = await startSidecar({
      name: proxy,
      runId: id,
      docker,
      ...(opts.image !== undefined ? { image: opts.image } : {}),
      network,
      files: [
        { src: PROXY_SCRIPT, dest: '/tmp/egress-proxy.mjs' },
        // The shared logic must sit next to the server so its relative import resolves.
        { src: PROXY_LOGIC, dest: '/tmp/egress-allow.mjs' },
      ],
      env: {
        ALLOW: allowlist.join(','),
        ...(opts.trusted !== undefined && opts.trusted.length > 0 ? { TRUSTED: opts.trusted.join(',') } : {}),
        ...(opts.reserved !== undefined && opts.reserved.length > 0 ? { RESERVED: opts.reserved.join(',') } : {}),
        PORT: String(PROXY_PORT),
      },
      createArgs: ['--restart', 'on-failure:10'],
      cmd: ['node', '/tmp/egress-proxy.mjs'],
      alsoDestroy: async () => { await docker(['network', 'rm', network]); },
    });
    const refusals = async (run: RunProxyCredential): Promise<EgressRefusal[]> => {
      const auth = `Basic ${Buffer.from(`${run.runId}:${run.tag}`).toString('base64')}`;
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new SandboxError(`Cannot read the egress proxy's refused hosts: no answer within ${SNAPSHOT_DEADLINE_MS / 1000}s`)), SNAPSHOT_DEADLINE_MS); });
      const read = await Promise.race([docker(['exec', proxy, 'node', '-e', SNAPSHOT_CLIENT, SNAPSHOT_PATH, auth], { timeoutMs: SNAPSHOT_DEADLINE_MS }), deadline]).finally(() => clearTimeout(timer));
      if (read.exitCode !== 0) throw new SandboxError(`Cannot read the egress proxy's refused hosts: ${read.stderr.trim() || `exit ${read.exitCode}`}`);
      const snap = parseSnapshot(read.stdout);
      // The retained list rides on the error, so it is still shown (labelled incomplete) rather than dropped.
      if (!snap.complete) throw Object.assign(new SandboxError('The egress proxy gave an incomplete refused-host list (requests still without a verdict, more hosts or runs than it keeps, or malformed entries).'), { partial: snap.refusals });
      return snap.refusals;
    };
    const runAuth = (run: RunProxyCredential): string => `Basic ${Buffer.from(`${run.runId}:${run.tag}`).toString('base64')}`;
    const allowRun = async (run: RunProxyCredential, hosts: readonly string[]): Promise<void> => {
      const r = await docker(['exec', proxy, 'node', '-e', RUN_ALLOW_CLIENT, RUN_ALLOW_PATH, runAuth(run), 'POST', JSON.stringify({ hosts })], { timeoutMs: SNAPSHOT_DEADLINE_MS });
      if (r.exitCode !== 0) throw new SandboxError(`Cannot give the egress proxy this run's project hosts (it refuses new runs when it holds the maximum it keeps): ${r.stderr.trim() || `exit ${r.exitCode}`}`);
    };
    const usedRunHosts = async (run: RunProxyCredential): Promise<string[]> => {
      const r = await docker(['exec', proxy, 'node', '-e', RUN_ALLOW_CLIENT, RUN_ALLOW_PATH, runAuth(run), 'GET'], { timeoutMs: SNAPSHOT_DEADLINE_MS });
      if (r.exitCode !== 0) throw new SandboxError(`Cannot read the egress proxy's used hosts: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
      const { used } = JSON.parse(r.stdout) as { used?: unknown };
      return Array.isArray(used) ? used.filter((h): h is string => typeof h === 'string') : [];
    };
    const releaseRun = async (run: RunProxyCredential): Promise<void> => {
      const r = await docker(['exec', proxy, 'node', '-e', RUN_ALLOW_CLIENT, RUN_ALLOW_PATH, runAuth(run), 'DELETE'], { timeoutMs: SNAPSHOT_DEADLINE_MS });
      if (r.exitCode !== 0) throw new SandboxError(`Cannot release this run's project hosts: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
    };
    return { network, proxyUrl: `http://${proxy}:${PROXY_PORT}`, refusals, allowRun, usedRunHosts, releaseRun, destroy: sidecar.destroy };
  } catch (cause) {
    // startSidecar's teardown already removed the proxy container and (via alsoDestroy) the network.
    throw new SandboxError(`Failed to start egress enclave ${id}`, { cause });
  }
}

/** The proxy's snapshot answer, validated: only well-formed `host:port` targets with positive integer counts; anything unparsable is incomplete. */
function parseSnapshot(text: string): { complete: boolean; refusals: EgressRefusal[] } {
  try {
    const { complete, refusals } = JSON.parse(text) as { complete?: unknown; refusals?: unknown };
    if (!Array.isArray(refusals)) return { complete: false, refusals: [] };
    const list = refusals.flatMap((e: unknown) => {
      const { target, count } = (e ?? {}) as { target?: unknown; count?: unknown };
      return typeof target === 'string' && refusedTarget(target) === target && typeof count === 'number' && Number.isInteger(count) && count > 0 ? [{ target, count }] : [];
    });
    // A dropped entry is a known loss: the kept ones still count, but the list is not complete.
    return { complete: complete === true && list.length === refusals.length, refusals: list };
  } catch {
    return { complete: false, refusals: [] };
  }
}
