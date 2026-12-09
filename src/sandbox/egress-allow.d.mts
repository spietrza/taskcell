// Type declarations for the plain-ESM `egress-allow.mjs` so the strict-TS app keeps types.

/** Domains the sandbox legitimately needs: the agent, task sources, and package registries. */
export declare const DEFAULT_EGRESS_ALLOWLIST: readonly string[];

/** True if host equals an allowlist entry or is a subdomain of one (so `github.com.evil.com` is denied). */
export declare function isAllowed(host: string, allowlist: readonly string[]): boolean;

/** The only CONNECT port tunnelled for ordinary (non-trusted) allowlist entries. */
export declare const EGRESS_PORTS: readonly number[];

/** True for a loopback/private/link-local/reserved IP literal (IPv4-mapped IPv6 checked as IPv4). */
export declare function isPrivateAddress(ip: string): boolean;

/** Split a CONNECT target (`host:port`, `[v6]:port`) into a bracket-free host and a port (default 443). */
export declare function parseConnectTarget(target: string): { host: string; port: number };

/** DNS resolver seam (defaults to `dns.promises.lookup`). */
export type EgressResolver = (host: string, opts: { all: true }) => Promise<ReadonlyArray<{ address: string }>>;

/**
 * Where to open a CONNECT tunnel, or undefined to refuse: allowlisted host; trusted hosts (exact) by
 * name on any port; the rest port 443 only, resolved and refused on any private/loopback address.
 */
export declare function resolveConnectTarget(
  target: string,
  allowlist: readonly string[],
  trusted?: readonly string[],
  resolve?: EgressResolver,
  opts?: { projectHosts?: readonly string[]; reserved?: readonly string[] },
): Promise<ConnectTarget | undefined>;

/** The normalized hostname of a project allowance, or undefined when it cannot be stored (wildcard, credential, port, private-range IP literal, ...). */
export declare function normalizeEgressHost(raw: unknown): string | undefined;

/** The project allowance entry that opens `host`, or undefined; a `reserved` (LLM-proxy-owned) host is never opened. */
export declare function projectEntryFor(host: string, projectHosts?: readonly string[], reserved?: readonly string[]): string | undefined;

/** Path where the host registers one run's project allowances and reads back the ones it used (proxy loopback only). */
export declare const RUN_ALLOW_PATH: string;
export declare const MAX_RUN_AGE_MS: number;

/** A tunnel destination; `addresses` (the checked ones) is absent for a trusted host dialled by name. */
export interface ConnectTarget {
  host: string;
  port: number;
  addresses?: ReadonlyArray<{ address: string; family: number }>;
  /** The project allowance entry that opened a host the base allowlist did not. */
  projectEntry?: string;
}

/** `net.connect` options that dial only the checked addresses (lookup hook), or a trusted host by name. */
export declare function connectOptions(dest: ConnectTarget): import('node:net').TcpNetConnectOpts;

/** Most distinct refused destinations one run's log remembers. */
export declare const MAX_REFUSED: number;

/** `host:port` of a refused CONNECT authority (or, with `httpUrl`, an absolute http URL); undefined when unusable. Never a path, query or userinfo. */
export declare function refusedTarget(target: string, httpUrl?: boolean): string | undefined;

/** One refused destination and how often it was refused. */
export interface RefusedTarget {
  target: string;
  count: number;
}

/** Counts refused destinations; `record` returns whether it was kept. */
export declare function createRefusalLog(startTruncated?: boolean): {
  record(target: string, httpUrl?: boolean): boolean;
  snapshot(): RefusedTarget[];
  /** Whether a destination was evicted (the log hit MAX_REFUSED), so the snapshot is not the whole list. */
  truncated(): boolean;
};

/** Most runs one proxy keeps refusals for. */
export declare const MAX_RUNS: number;

/** The `id:tag` run key of a `Proxy-Authorization: Basic` header; undefined when absent or malformed. */
export declare function proxyRunKey(header: string | undefined): string | undefined;

/** One refusal log per run key; `record` returns whether it was kept. */
export declare function createRunRefusals(): {
  record(run: string, target: string, httpUrl?: boolean): boolean;
  snapshot(run: string): RefusedTarget[];
  truncated(run: string): boolean;
};

/** Path of a run's refusal snapshot request, answered only on the proxy's loopback. */
export declare const SNAPSHOT_PATH: string;
