// Per-project egress allowances an owner granted for hosts a run's proxy refused. Stored in the hub config dir as
// one file per (project, host) — `<dir>/<project hash>/<host>.json` (the permission) and `<host>.used` (the last-used
// stamp) — so an owner's add or removal is a single create/unlink and a run's usage stamp never rewrites it: no
// read-modify-write cycle exists for a stale snapshot to win. Nothing here is added or removed without a human.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultHubConfigDir } from '../hub/audit.js';
import { normalizeEgressHost } from './egress-allow.mjs';
import type { SandboxWiring } from './sandbox-context.js';

export { normalizeEgressHost };

/** Audit target marker for input that failed validation: the rejected text itself is never written. */
export const INVALID_HOST_MARKER = '[invalid host]';

/** A host nobody connected through for this long (or, never used, that was granted this long ago) is flagged. */
export const STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

export interface ProjectEgressHost {
  host: string;
  addedAt: string;
  addedBy: string;
  /** When a run last connected through this allowance. */
  lastUsedAt?: string;
  /** No run used it for `STALE_AFTER_MS`: a prompt for the owner to remove it, never an automatic removal. */
  stale: boolean;
}

const projectDir = (configDir: string, repoPath: string): string =>
  join(configDir, 'egress-hosts', createHash('sha256').update(repoPath).digest('hex').slice(0, 24));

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
  const dir = projectDir(configDir, repoPath);
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(join(dir, `${normalized}.json`), JSON.stringify({ addedAt: now.toISOString(), addedBy }), { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
}

/** Remove the project's allowance for `host` and its usage stamp. */
export async function removeProjectHost(configDir: string, repoPath: string, host: string): Promise<void> {
  const normalized = normalizeEgressHost(host);
  if (normalized === undefined) return;
  const dir = projectDir(configDir, repoPath);
  await rm(join(dir, `${normalized}.json`), { force: true });
  await rm(join(dir, `${normalized}.used`), { force: true });
}

/** The project's allowed hostnames, read fresh from disk (a run calls this at its start, so a change applies to the next run). */
export async function listProjectHostNames(configDir: string, repoPath: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(projectDir(configDir, repoPath));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length)).filter((h) => normalizeEgressHost(h) === h).sort();
}

const readJson = async (file: string): Promise<Record<string, unknown> | undefined> => {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

/** The project's allowed hosts with who added them, when they were last used, and whether that is long enough ago to flag. */
export async function listProjectHosts(configDir: string, repoPath: string, now = new Date()): Promise<ProjectEgressHost[]> {
  const dir = projectDir(configDir, repoPath);
  return Promise.all((await listProjectHostNames(configDir, repoPath)).map(async (host) => {
    const record = await readJson(join(dir, `${host}.json`));
    const used = await readJson(join(dir, `${host}.used`));
    const addedAt = typeof record?.addedAt === 'string' ? record.addedAt : new Date(0).toISOString();
    const lastUsedAt = typeof used?.at === 'string' ? used.at : undefined;
    const since = Date.parse(lastUsedAt ?? addedAt);
    return {
      host,
      addedAt,
      addedBy: typeof record?.addedBy === 'string' ? record.addedBy : '',
      ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
      stale: !(now.getTime() - since < STALE_AFTER_MS),
    };
  }));
}

/** Stamp hosts as used now. Only a host that is currently allowed is stamped, and only its own `.used` file is written. */
export async function stampProjectHostsUsed(configDir: string, repoPath: string, hosts: readonly string[], now = new Date()): Promise<void> {
  const allowed = new Set(await listProjectHostNames(configDir, repoPath));
  const dir = projectDir(configDir, repoPath);
  await Promise.all(hosts.filter((h) => allowed.has(h)).map((h) => writeAtomic(join(dir, `${h}.used`), JSON.stringify({ at: now.toISOString() }))));
}

/**
 * Give this run's proxy credential the project's allowed hosts, read now (so a `watch` worker's next run sees an approval or
 * removal made since the last). A no-op without an enclave. A failure to read or register leaves the run on the base allowlist.
 */
export async function applyProjectEgress(ctx: Pick<SandboxWiring, 'runProject'> | undefined, repoPath: string, configDir = defaultHubConfigDir()): Promise<void> {
  if (ctx?.runProject === undefined) return;
  try {
    await ctx.runProject.allow(await listProjectHostNames(configDir, repoPath));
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
