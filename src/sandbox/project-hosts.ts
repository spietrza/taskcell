// Per-project egress allowances an owner granted for hosts a run's proxy refused. Stored in the hub config dir as
// one file per (project, host) — `<dir>/<project hash>/<host hash>.json` (the permission, naming its host) and
// `<host hash>.used` (the last-used stamp); fixed-length names, so a 253-character hostname still fits a filename — so an owner's add or removal is a single create/unlink and a run's usage stamp never rewrites it: no
// read-modify-write cycle exists for a stale snapshot to win. Nothing here is added or removed without a human.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { defaultHubConfigDir } from '../hub/audit.js';
import { normalizeEgressHost } from './egress-allow.mjs';
import type { SandboxWiring } from './sandbox-context.js';

export { normalizeEgressHost };

/** Audit target marker for input that failed validation: the rejected text itself is never written. */
export const INVALID_HOST_MARKER = '[invalid host]';

/** A host nobody connected through for this long (or, never used, that was granted this long ago) is flagged. */
export const STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Most hosts one project may allow. Keeps a run's registration (all its hosts as JSON) far under the proxy's 64 KiB
 * body cap: 100 maximum-length (253-character) names serialize to about 26 KiB.
 */
export const MAX_PROJECT_HOSTS = 100;

/** Adding one more host would pass MAX_PROJECT_HOSTS. */
export class TooManyProjectHostsError extends Error {
  constructor() {
    super(`a project may allow at most ${MAX_PROJECT_HOSTS} hosts; remove one first`);
  }
}

const RELEASE_ATTEMPTS = 3;
const RELEASE_BACKOFF_MS = 200;

export interface ProjectEgressHost {
  host: string;
  addedAt: string;
  addedBy: string;
  /** When a run last connected through this allowance. */
  lastUsedAt?: string;
  /** No run used it for `STALE_AFTER_MS`: a prompt for the owner to remove it, never an automatic removal. */
  stale: boolean;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * The project's directory, keyed by its canonical path: the hub passes the realpath its `allow()` guard returns, a
 * `watch` worker may pass a relative or symlinked `--repo`; both must land on the same grants.
 */
const projectDir = async (configDir: string, repoPath: string): Promise<string> =>
  join(configDir, 'egress-hosts', sha256(await realpath(repoPath).catch(() => resolve(repoPath))).slice(0, 24));

/** Storage name of a host's files: a hash, so its length never depends on the hostname's. */
const hostFile = (dir: string, host: string, ext: 'json' | 'used'): string => join(dir, `${sha256(host)}.${ext}`);

/** Atomic write, so a concurrent reader never sees a half-written file. */
async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, file);
}

/** Allow `host` (already validated by `normalizeEgressHost`) for the project. Idempotent: an existing grant keeps its record. */
export async function allowProjectHost(configDir: string, repoPath: string, host: string, addedBy = '', now = new Date()): Promise<void> {
  const normalized = normalizeEgressHost(host);
  if (normalized === undefined) throw new Error('invalid host');
  const dir = await projectDir(configDir, repoPath);
  await serialized(dir, async () => {
    const grants = await readGrants(dir);
    // Re-adding a granted host stays a no-op; only a new one counts against the cap.
    if (grants.some((g) => g.host === normalized)) return;
    if (grants.length >= MAX_PROJECT_HOSTS) throw new TooManyProjectHostsError();
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(hostFile(dir, normalized, 'json'), JSON.stringify({ host: normalized, addedAt: now.toISOString(), addedBy }), { flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  });
}

// shortcut: in-process lock, cross-process writers are not expected since only the hub writes grants.
const locks = new Map<string, Promise<unknown>>();

/** Run `fn` after every earlier call for the same project dir, so the cap check and the create are one step. */
function serialized<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const next = (locks.get(dir) ?? Promise.resolve()).then(fn, fn);
  const settled = next.catch(() => undefined);
  locks.set(dir, settled);
  void settled.then(() => { if (locks.get(dir) === settled) locks.delete(dir); });
  return next;
}

/** Remove the project's allowance for `host` and its usage stamp. */
export async function removeProjectHost(configDir: string, repoPath: string, host: string): Promise<void> {
  const normalized = normalizeEgressHost(host);
  if (normalized === undefined) return;
  const dir = await projectDir(configDir, repoPath);
  await rm(hostFile(dir, normalized, 'json'), { force: true });
  await rm(hostFile(dir, normalized, 'used'), { force: true });
}

const readJson = async (file: string): Promise<Record<string, unknown> | undefined> => {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

/** The project's grants: only a record whose host is valid as stored and whose filename is that host's hash. */
async function readGrants(dir: string): Promise<Array<{ host: string; record: Record<string, unknown> }>> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const grants = await Promise.all(names.filter((n) => n.endsWith('.json')).map(async (n) => {
    const record = await readJson(join(dir, n));
    const host = record?.host;
    return typeof host === 'string' && normalizeEgressHost(host) === host && `${sha256(host)}.json` === n ? { host, record: record! } : undefined;
  }));
  return grants.filter((g) => g !== undefined).sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
}

/** The project's allowed hostnames, read fresh from disk (a run calls this at its start, so a change applies to the next run). */
export async function listProjectHostNames(configDir: string, repoPath: string): Promise<string[]> {
  return (await readGrants(await projectDir(configDir, repoPath))).map((g) => g.host);
}

/** The project's allowed hosts with who added them, when they were last used, and whether that is long enough ago to flag. */
export async function listProjectHosts(configDir: string, repoPath: string, now = new Date()): Promise<ProjectEgressHost[]> {
  const dir = await projectDir(configDir, repoPath);
  return Promise.all((await readGrants(dir)).map(async ({ host, record }) => {
    const used = await readJson(hostFile(dir, host, 'used'));
    const addedAt = typeof record.addedAt === 'string' ? record.addedAt : new Date(0).toISOString();
    const lastUsedAt = typeof used?.at === 'string' ? used.at : undefined;
    const since = Date.parse(lastUsedAt ?? addedAt);
    return {
      host,
      addedAt,
      addedBy: typeof record.addedBy === 'string' ? record.addedBy : '',
      ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
      stale: !(now.getTime() - since < STALE_AFTER_MS),
    };
  }));
}

/** Stamp hosts as used now. Only a host that is currently allowed is stamped, and only its own `.used` file is written. */
export async function stampProjectHostsUsed(configDir: string, repoPath: string, hosts: readonly string[], now = new Date()): Promise<void> {
  const dir = await projectDir(configDir, repoPath);
  const allowed = new Set((await readGrants(dir)).map((g) => g.host));
  await Promise.all(hosts.filter((h) => allowed.has(h)).map((h) => writeAtomic(hostFile(dir, h, 'used'), JSON.stringify({ at: now.toISOString() }))));
}

/** Runs whose proxy credential may hold hosts (a non-empty registration was sent, whatever its outcome): only these need usage and release calls. */
const registered = new WeakSet<object>();

/**
 * Give this run's proxy credential the project's allowed hosts, read now (so a `watch` worker's next run sees an approval or
 * removal made since the last). A no-op without an enclave. A failure to read or register leaves the run on the base allowlist.
 */
export async function applyProjectEgress(ctx: Pick<SandboxWiring, 'runProject'> | undefined, repoPath: string, configDir = defaultHubConfigDir()): Promise<void> {
  if (ctx?.runProject === undefined) return;
  try {
    const hosts = await listProjectHostNames(configDir, repoPath);
    if (hosts.length === 0 && !registered.has(ctx.runProject)) return;
    registered.add(ctx.runProject);
    await ctx.runProject.allow(hosts);
  } catch (err) {
    console.warn(`egress: project hosts not applied: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** After a run: stamp the allowances its proxy credential actually connected through. Best effort. */
export async function stampRunProjectEgress(ctx: Pick<SandboxWiring, 'runProject'> | undefined, repoPath: string, configDir = defaultHubConfigDir()): Promise<void> {
  if (ctx?.runProject === undefined) return;
  try {
    await stampProjectHostsUsed(configDir, repoPath, await ctx.runProject.used());
  } catch (err) {
    console.warn(`egress: project host usage not recorded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** When a run ends: stamp its usage, then drop its allowances from the shared proxy (a later run cannot be evicted by it). Best effort. */
export async function finishRunProjectEgress(ctx: Pick<SandboxWiring, 'runProject'> | undefined, repoPath: string, configDir = defaultHubConfigDir()): Promise<void> {
  if (ctx?.runProject === undefined || !registered.has(ctx.runProject)) return;
  await stampRunProjectEgress(ctx, repoPath, configDir);
  // A lost release would hold a proxy slot until the proxy's max-run-age reclaim: retry briefly first.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await ctx.runProject.release();
      return;
    } catch (err) {
      if (attempt >= RELEASE_ATTEMPTS) {
        console.warn(`egress: project hosts not released: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      await new Promise((r) => setTimeout(r, RELEASE_BACKOFF_MS * attempt));
    }
  }
}
