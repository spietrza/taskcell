// A project's own egress extension: hosts an owner chose to allow for that project's sandboxes, beyond
// DEFAULT_EGRESS_ALLOWLIST. Stored in `<stateDir>/egress-hosts.json` (not app.json, so the settings editor
// cannot rewrite it), read when a run's sandbox starts, written only by the hub's owner-gated commands.
// Nothing here is added by a sandbox or removed automatically. A copy committed to git is ignored: repository
// content (or an agent's merged change) must not widen egress without the owner.
import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { execa } from 'execa';
import { join } from 'node:path';
import { isAllowed, isPrivateAddress } from '../sandbox/egress-allow.mjs';
import type { EgressReport, ProjectEgressHosts } from '../wire.js';
import { assertStatePath, ensureStateDir, stateDir } from './state-path.js';

/** Days without a run using a project host before the hub flags it as unused. */
export const DEFAULT_EGRESS_UNUSED_DAYS = 30;

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The reason `raw` cannot be a project egress host, or undefined when it can: a plain hostname, no wildcard,
 * credentials, port, path or query, and no private/loopback/link-local IP literal (nor a numeric shorthand
 * for one such as `2130706433` or `0x7f.1`).
 */
export function egressHostError(raw: string): string | undefined {
  const host = raw.trim().toLowerCase();
  if (host === '') return 'host is required';
  if (host.length > 253) return 'host is too long';
  if (host.includes('*')) return 'wildcards are not allowed';
  if (host.includes('@')) return 'credentials are not allowed in a host';
  if (/[/?#\\\s]/.test(host)) return 'give a hostname only: no scheme, path, query or spaces';
  if (isIP(host) !== 0) return isPrivateAddress(host) ? 'private, loopback and link-local addresses are not allowed' : undefined;
  if (host.includes(':') || host.includes('[')) return 'give a hostname only: no port, and no IPv6 brackets';
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return 'not a valid fully qualified hostname';
  if (/^[0-9]+$/.test(labels[labels.length - 1] as string) || /^0x/.test(labels[0] as string)) return 'numeric hosts are not allowed';
  return undefined;
}

/** The normalised (trimmed, lowercase) host, or the reason it was refused. */
export function parseEgressHost(raw: unknown): { host: string } | { error: string } {
  if (typeof raw !== 'string') return { error: 'host is required' };
  const error = egressHostError(raw);
  return error === undefined ? { host: raw.trim().toLowerCase() } : { error };
}

interface StoredHost {
  host: string;
  addedAt: string;
  addedBy: string;
}
export interface EgressStore {
  hosts: StoredHost[];
  /** Host entry → when a run last tunnelled to it. */
  used: Record<string, string>;
}

const fileOf = (repoPath: string): string => join(stateDir(repoPath), 'egress-hosts.json');

/** The project's extension; absent or unreadable = none (a run then gets the default allowlist only). */
export async function readEgressStore(repoPath: string): Promise<EgressStore> {
  const empty: EgressStore = { hosts: [], used: {} };
  try {
    await assertStatePath(repoPath, fileOf(repoPath));
    if (await trackedByGit(repoPath, fileOf(repoPath))) return empty;
    const raw = JSON.parse(await readFile(fileOf(repoPath), 'utf8')) as Partial<EgressStore>;
    const hosts = (Array.isArray(raw.hosts) ? raw.hosts : []).filter(
      (h): h is StoredHost => typeof h?.host === 'string' && egressHostError(h.host) === undefined && typeof h.addedAt === 'string' && typeof h.addedBy === 'string',
    );
    const used = Object.fromEntries(Object.entries(raw.used ?? {}).filter(([, v]) => typeof v === 'string'));
    return { hosts, used };
  } catch {
    return empty;
  }
}

/** True when git tracks `file` (exit 0 of `ls-files --error-unmatch`); false outside a repository. */
async function trackedByGit(repoPath: string, file: string): Promise<boolean> {
  const r = await execa('git', ['ls-files', '--error-unmatch', '--', file], { cwd: repoPath, reject: false });
  return r.exitCode === 0;
}

/** The hosts a run of this project may reach beyond the defaults. */
export async function projectEgressHosts(repoPath: string): Promise<string[]> {
  return (await readEgressStore(repoPath)).hosts.map((h) => h.host);
}

// Read-modify-write cycles run one at a time per process so concurrent adds and usage records lose nothing.
let queue: Promise<unknown> = Promise.resolve();
async function update(repoPath: string, change: (store: EgressStore) => boolean): Promise<void> {
  const run = queue.then(async () => {
    const store = await readEgressStore(repoPath);
    if (!change(store)) return;
    const file = fileOf(repoPath);
    await ensureStateDir(repoPath, stateDir(repoPath));
    const tmp = `${file}.${randomUUID()}.tmp`;
    await assertStatePath(repoPath, tmp);
    await writeFile(tmp, `${JSON.stringify(store, null, 2)}\n`);
    await rename(tmp, file);
  });
  queue = run.catch(() => undefined);
  await run;
}

/** Add an already-validated host to this project only. Idempotent. */
export function addEgressHost(repoPath: string, host: string, addedBy: string, now: Date = new Date()): Promise<void> {
  return update(repoPath, (store) => {
    if (store.hosts.some((h) => h.host === host)) return false;
    store.hosts.push({ host, addedAt: now.toISOString(), addedBy });
    return true;
  });
}

/** Remove a host from this project's extension. Idempotent. */
export function removeEgressHost(repoPath: string, host: string): Promise<void> {
  return update(repoPath, (store) => {
    if (!store.hosts.some((h) => h.host === host)) return false;
    store.hosts = store.hosts.filter((h) => h.host !== host);
    delete store.used[host];
    return true;
  });
}

/** Stamp every project host that `report.used` reached (an entry also covers its subdomains). */
export function recordEgressUse(repoPath: string, report: EgressReport, now: Date = new Date()): Promise<void> {
  return update(repoPath, (store) => {
    let changed = false;
    for (const { host } of store.hosts) {
      if (!report.used.some((u) => isAllowed(u, [host]))) continue;
      store.used[host] = now.toISOString();
      changed = true;
    }
    return changed;
  });
}

/** The extension as the hub shows it: each host flagged unused once no run used it for `unusedDays`. */
export async function describeEgressHosts(repoPath: string, unusedDays: number = DEFAULT_EGRESS_UNUSED_DAYS, now: Date = new Date()): Promise<ProjectEgressHosts> {
  const store = await readEgressStore(repoPath);
  const cutoff = now.getTime() - unusedDays * 24 * 60 * 60 * 1000;
  return {
    unusedDays,
    hosts: store.hosts.map((h) => {
      const lastUsed = store.used[h.host];
      const since = Date.parse(lastUsed ?? h.addedAt);
      return { ...h, ...(lastUsed !== undefined ? { lastUsed } : {}), unused: !(since >= cutoff) };
    }),
  };
}

/** An egress report read back from a sidecar file, defensively: only well-formed `host:port` entries survive. */
export function parseEgressReport(text: string): EgressReport {
  const empty: EgressReport = { refused: [], used: [] };
  try {
    const raw = JSON.parse(text) as { refused?: unknown; used?: unknown };
    const refused = (Array.isArray(raw.refused) ? raw.refused : []).flatMap((r: unknown) => {
      const { host, port, count } = (r ?? {}) as Record<string, unknown>;
      return typeof host === 'string' && /^[a-z0-9.:-]{1,253}$/.test(host) && Number.isInteger(port) && Number.isInteger(count) && (count as number) > 0 ? [{ host, port: port as number, count: count as number }] : [];
    });
    const used = (Array.isArray(raw.used) ? raw.used : []).filter((u): u is string => typeof u === 'string' && /^[a-z0-9.:-]{1,253}$/.test(u));
    return { refused, used };
  } catch {
    return empty;
  }
}
