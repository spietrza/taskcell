// Pure allow-check semantics for the egress CONNECT proxy.
// Authored as plain ESM `.mjs` so BOTH the strict-TS host (`egress-proxy.ts`) and the zero-dep
// sidecar (`egress-proxy-server.mjs`) import the SAME file — no copy-paste, no drift. Types for the
// TS side live in the sibling `egress-allow.d.mts`. The sidecar gets this file `docker cp`'d next to
// it so the relative `import './egress-allow.mjs'` resolves.
import { BlockList, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

/** Domains the sandbox legitimately needs: the agent, task sources, and package registries. */
export const DEFAULT_EGRESS_ALLOWLIST = [
  'api.anthropic.com',
  // Codex/OpenAI direct mode (--egress without --llm-proxy): the sandbox reaches OpenAI directly via
  // this entry. Under --llm-proxy this host is dropped from the sandbox allowlist (see llmProxyEgressAllowlist).
  'api.openai.com',
  // z.ai (GLM Coding Plan, --provider zai) direct mode: the Claude Code CLI talks to z.ai's
  // Anthropic-compatible coding endpoint. Dropped under --llm-proxy (the sidecar owns it).
  'api.z.ai',
  // OpenRouter direct mode (--provider openrouter --egress). Dropped under --llm-proxy.
  'openrouter.ai',
  // Cursor CLI (--provider cursor): api2.cursor.sh plus the api5 agent subdomains. Cursor is never
  // proxied (the key rides into the sandbox), so this stays under --llm-proxy too.
  'cursor.sh',
  'api.linear.app',
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
];

/** True if host equals an allowlist entry or is a subdomain of one (so `github.com.evil.com` is denied). */
export function isAllowed(host, allowlist) {
  const h = host.toLowerCase();
  return allowlist.some((domain) => h === domain || h.endsWith(`.${domain}`));
}

/** The only CONNECT port tunnelled for ordinary allowlist entries: everything the sandbox needs is HTTPS. */
export const EGRESS_PORTS = [443];

// Loopback, private, CGNAT, link-local (incl. cloud metadata), unspecified, benchmark, multicast and
// reserved ranges. An allowlisted name resolving here is DNS pointing into the host/LAN, not the service.
const PRIVATE_RANGES = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) PRIVATE_RANGES.addSubnet(net, prefix, 'ipv4');
// IPv6: IPv4-compatible (::/96, incl. :: and ::1), NAT64 (64:ff9b::/96) and 6to4 (2002::/16) — each
// can carry an embedded private IPv4 — plus ULA, link-local and multicast. IPv4-mapped (::ffff:0:0/96)
// is unwrapped in isPrivateAddress instead: as a BlockList subnet it would also match every IPv4 check.
for (const [net, prefix] of [
  ['::', 96], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) {
  PRIVATE_RANGES.addSubnet(net, prefix, 'ipv6');
}

/** Lowercase, bracket-free host form, so `[fd00::1]` (URL hostname) and `fd00::1` (CONNECT) compare equal. */
function normalizeHost(host) {
  const h = host.toLowerCase();
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
}

/** True for a loopback/private/link-local/reserved IP literal (IPv4-mapped IPv6 checked as IPv4). */
export function isPrivateAddress(ip) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return PRIVATE_RANGES.check(mapped[1], 'ipv4');
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    return PRIVATE_RANGES.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
  }
  const family = isIP(ip);
  if (family === 0) return false;
  return PRIVATE_RANGES.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/** Split a CONNECT target (`host:port`, `[v6]:port`) into a bracket-free host and a port (default 443). */
export function parseConnectTarget(target) {
  const sep = target.lastIndexOf(':');
  const rawHost = sep > 0 ? target.slice(0, sep) : target;
  const port = sep > 0 ? Number(target.slice(sep + 1)) : 443;
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  return { host, port };
}

/** Max length of a hostname (RFC 1035). */
const MAX_HOST = 253;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The normalized (lowercase, trimmed) hostname of a project allowance, or undefined when it is not storable: no
 * wildcard, credential, port, path, whitespace or IPv6 literal, at least one dot, and no private-range IP literal.
 * DNS names and public IPv4 literals only.
 */
export function normalizeEgressHost(raw) {
  if (typeof raw !== 'string') return undefined;
  const h = raw.trim().toLowerCase();
  if (h.length === 0 || h.length > MAX_HOST || !h.includes('.')) return undefined;
  const labels = h.split('.');
  if (!labels.every((l) => LABEL.test(l))) return undefined;
  if (isIP(h) === 4) return isPrivateAddress(h) ? undefined : h;
  // A numeric last label that is not a dotted quad is an alternate IPv4 spelling (`127.1`, `0x7f.1`): refuse.
  if (/^(\d+|0x[0-9a-f]*)$/.test(labels[labels.length - 1])) return undefined;
  return h;
}

/** `host` without a trailing root dot, so `api.openai.com.` cannot dodge a name check. */
const bare = (host) => (host.endsWith('.') ? host.slice(0, -1) : host);

/**
 * The project allowance entry that lets `host` through, or undefined. A host an LLM-proxy sidecar owns
 * (`reserved`: the host itself or any name under it) is never opened by an allowance, whatever entry (including a
 * parent domain such as `openai.com`, which `isAllowed` would otherwise match) names it: the check is on the
 * requested host, before any entry is consulted.
 */
export function projectEntryFor(host, projectHosts = [], reserved = []) {
  const h = bare(normalizeHost(host));
  if (reserved.some((r) => h === normalizeHost(r) || h.endsWith(`.${normalizeHost(r)}`))) return undefined;
  return projectHosts.find((entry) => h === entry || h.endsWith(`.${entry}`));
}

/**
 * Where to open a CONNECT tunnel, or undefined to refuse. A host must be on `allowlist` or covered by a project
 * allowance (`opts.projectHosts`, never for an `opts.reserved` host; see `projectEntryFor`). A host on `trusted`
 * (exact match: a configured custom endpoint, which may sit on the LAN or a non-443 port)
 * is tunnelled by name on any port. Every other host gets port 443 only, is resolved here and refused
 * when any address is private/loopback/link-local; `addresses` then carries every checked address,
 * and connectOptions dials only those, so a second lookup cannot swap in a different one. `projectEntry` names the
 * allowance that opened a host the base allowlist did not.
 */
export async function resolveConnectTarget(target, allowlist, trusted = [], resolve = lookup, opts = {}) {
  const { host: raw, port } = parseConnectTarget(target);
  const host = normalizeHost(raw);
  if (host === '' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const baseAllowed = isAllowed(host, allowlist.map(normalizeHost));
  const projectEntry = baseAllowed ? undefined : projectEntryFor(host, opts.projectHosts, opts.reserved);
  if (!baseAllowed && projectEntry === undefined) return undefined;
  const mark = (dest) => (projectEntry === undefined ? dest : { ...dest, projectEntry });
  if (trusted.map(normalizeHost).includes(host)) return mark({ host, port });
  if (!EGRESS_PORTS.includes(port)) return undefined;
  let found;
  try {
    found = isIP(host) !== 0 ? [{ address: host }] : await resolve(host, { all: true });
  } catch {
    return undefined;
  }
  if (found.length === 0 || found.some((a) => isPrivateAddress(a.address))) return undefined;
  const addresses = found.map((a) => ({ address: a.address, family: isIP(a.address) }));
  // `host` stays the name: net.connect only consults the lookup hook for a non-IP host.
  return mark({ host, port, addresses });
}

/**
 * `net.connect` options for a resolved target: a checked target dials its checked addresses only
 * (the lookup hook never queries DNS again, and happy-eyeballs can try each); a trusted one by name.
 */
export function connectOptions(dest) {
  if (dest.addresses === undefined) return { host: dest.host, port: dest.port };
  const addrs = dest.addresses;
  return {
    host: dest.host,
    port: dest.port,
    lookup: (_hostname, opts, cb) => (opts?.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family)),
  };
}

/** Most distinct refused destinations one log (one run) remembers; a new one beyond that evicts the least recently refused. */
export const MAX_REFUSED = 50;

/** Most evicted run keys remembered, so a run whose whole log was evicted still reads as incomplete. */
const MAX_EVICTED_RUNS = 1024;

/** Most runs one proxy keeps refusals for; a new run beyond that evicts the least recently active one. */
export const MAX_RUNS = 64;

/**
 * A run's project allowances older than this may be reclaimed when the proxy is full: the safety net for a run whose
 * release never arrived. Far beyond the longest run (taskcell-implement.yml caps a job at 180 minutes; the gc default
 * treats 6 hours as abandoned), so no live run loses its grants.
 */
export const MAX_RUN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * `host:port` of a refused destination, or undefined when it is not a plain hostname/IP. `target` is a CONNECT
 * authority (`host:port`, default port 443) or, with `httpUrl`, an absolute proxy-request URL (default port 80).
 * Only host and port survive: never a path, query, userinfo or header, and nothing outside [a-z0-9.:_-] is kept.
 */
export function refusedTarget(target, httpUrl = false) {
  let host;
  let port;
  if (httpUrl) {
    let url;
    try {
      url = new URL(target);
    } catch {
      return undefined;
    }
    if (url.protocol !== 'http:') return undefined;
    host = normalizeHost(url.hostname);
    port = url.port === '' ? 80 : Number(url.port);
  } else {
    const parsed = parseConnectTarget(target);
    host = normalizeHost(parsed.host);
    port = parsed.port;
  }
  if (host === '' || host.length > 255 || !/^[a-z0-9._:-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return `${host.includes(':') ? `[${host}]` : host}:${port}`;
}

/** Counts refused destinations (see `refusedTarget`); `snapshot()` lists them most-refused first; `truncated()` once one was evicted or could not be recorded. */
export function createRefusalLog(startTruncated = false) {
  const counts = new Map();
  let truncated = startTruncated;
  return {
    record(target, httpUrl = false) {
      const key = refusedTarget(target, httpUrl);
      if (key === undefined) {
        // A refusal that cannot be shown as host:port is still a known omission: the list is not complete.
        truncated = true;
        return false;
      }
      const count = (counts.get(key) ?? 0) + 1;
      counts.delete(key);
      if (counts.size >= MAX_REFUSED) {
        counts.delete(counts.keys().next().value);
        truncated = true;
      }
      counts.set(key, count);
      return true;
    },
    snapshot() {
      return [...counts].map(([target, count]) => ({ target, count })).sort((a, b) => b.count - a.count || a.target.localeCompare(b.target));
    },
    truncated() {
      return truncated;
    },
  };
}

const RUN_PART = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The run a proxied request belongs to: `id:tag` from its `Proxy-Authorization: Basic` header (a run's proxy URL
 * carries the run id as its username and the run tag as its password), or undefined when absent or malformed.
 */
export function proxyRunKey(header) {
  if (typeof header !== 'string') return undefined;
  const m = /^Basic ([A-Za-z0-9+/=]{1,256})$/i.exec(header.trim());
  if (m === null) return undefined;
  const [id, tag, ...rest] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
  return rest.length === 0 && id !== undefined && tag !== undefined && RUN_PART.test(id) && RUN_PART.test(tag) ? `${id}:${tag}` : undefined;
}

/** One refusal log per run (see `proxyRunKey`), at most MAX_RUNS runs: runs sharing one proxy never see each other's refusals. */
export function createRunRefusals() {
  const runs = new Map();
  // Keys of recently evicted run logs (bounded, oldest dropped first): such a run's list is known to be incomplete,
  // whether it is read now (empty) or keeps refusing into a new log.
  const evicted = new Set();
  return {
    record(run, target, httpUrl = false) {
      const log = runs.get(run) ?? createRefusalLog(evicted.delete(run));
      runs.delete(run);
      if (runs.size >= MAX_RUNS) {
        const oldest = runs.keys().next().value;
        runs.delete(oldest);
        evicted.add(oldest);
        if (evicted.size > MAX_EVICTED_RUNS) evicted.delete(evicted.values().next().value);
      }
      runs.set(run, log);
      return log.record(target, httpUrl);
    },
    snapshot(run) {
      return runs.get(run)?.snapshot() ?? [];
    },
    truncated(run) {
      return runs.get(run)?.truncated() ?? evicted.has(run);
    },
  };
}

/** Path of a run's refusal snapshot request, answered only on the proxy's loopback (the host asks via `docker exec`). */
export const SNAPSHOT_PATH = '/taskcell/egress-refusals';

/** Path where the host registers one run's project allowances, and reads back the ones it used (loopback only, run credential in Proxy-Authorization). */
export const RUN_ALLOW_PATH = '/taskcell/egress-run-allow';
