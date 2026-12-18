import { readEnv } from './env.js';
import type { GhRunner } from '../tasks/github.js';

/** The maintainer to ping on a hand-off: `TASKCELL_MAINTAINER`, else the repo owner. */
export function maintainerLogin(repoSlug: string, env: NodeJS.ProcessEnv = process.env): string {
  const login = readEnv('TASKCELL_MAINTAINER', env)?.trim().replace(/^@/, '');
  return login !== undefined && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(login) ? login : repoSlug.split('/')[0] ?? '';
}

/** Hidden marker for one hand-off (`kind` + head), so a later sweep does not ping again. */
export const handoffMarker = (kind: string, head: string): string => `<!-- taskcell:handoff ${kind} ${head} -->`;

/** The comment lines that ping the maintainer, with the marker. */
export function handoffPing(repoSlug: string, kind: string, head: string): string {
  return `${handoffMention(repoSlug)}\n\n${handoffMarker(kind, head)}`;
}

/** The mention line alone, for a comment that carries its own marker. */
export const handoffMention = (repoSlug: string): string => `cc @${maintainerLogin(repoSlug)}: this PR was handed to a human.`;

/** jq predicate: a comment or review by a repo member or a bot, not an outsider. */
export const TRUSTED_AUTHOR_JQ = '((.author_association | IN("OWNER", "MEMBER", "COLLABORATOR")) or .user.type == "Bot")';

/**
 * PR reactions used as claims. A claim older than `CLAIM_STALE_MS` is a dead run's and ignored; its holder stops writing once
 * `CLAIM_LEASE_MS` passed, well before another run can take over.
 */
/** The CI watch's per-PR lock around its cap lookup and hand-off comment. */
export const ESCALATE_LOCK_CONTENT = 'eyes';
const CLAIM_STALE_MS = 10 * 60_000;
const CLAIM_LEASE_MS = 5 * 60_000;

interface Reaction { id: number; login: string; bot: boolean; at: number }
const stale = (r: Reaction): boolean => !(Date.now() - r.at < CLAIM_STALE_MS);
const reactionsPath = (repoSlug: string, prNumber: number): string => `repos/${repoSlug}/issues/${prNumber}/reactions`;

async function reactions(gh: GhRunner, path: string, content: string): Promise<Reaction[]> {
  return (await gh(['api', path, '--paginate', '--jq', `.[] | select(.content == "${content}") | [.id, .user.login, .user.type, .created_at] | @json`]))
    .split('\n').filter((l) => l.trim() !== '').map((l) => {
      const [id, login, type, at] = JSON.parse(l) as [number, string?, string?, string?];
      return { id, login: login ?? '', bot: type === 'Bot', at: Date.parse(at ?? '') };
    });
}

/** Adds this identity's reaction; `created`: the add made it (201), else GitHub returned the one this identity already had (200). */
async function react(gh: GhRunner, path: string, content: string): Promise<{ created: boolean; r: Reaction }> {
  const res = await gh(['api', '-i', '-X', 'POST', path, '-f', `content=${content}`]);
  const status = /^HTTP\/\S+ (\d{3})/.exec(res)?.[1];
  const b = JSON.parse(res.slice(res.search(/\r?\n\r?\n/))) as { id?: number; user?: { login?: string; type?: string }; created_at?: string };
  if (b.id === undefined) throw new Error(`reaction ${content}: no id (HTTP ${status ?? '?'})`);
  return { created: status === '201', r: { id: b.id, login: b.user?.login ?? '', bot: b.user?.type === 'Bot', at: Date.parse(b.created_at ?? '') } };
}

/** A held claim: `self` is the holder's login; `expired` turns true once the lease passed (the holder must not write any more). */
export interface PrClaim { self: string; release: () => Promise<void>; expired: () => boolean }

/**
 * An atomic per-PR claim: a `content` reaction on the PR. GitHub keeps one reaction of a kind per user (a second add returns the
 * first with 200) and reaction ids grow, so the run whose add created its reaction (201) with the lowest id among the fresh claims
 * of identities that can run the factory holds it: a Bot, this identity, or any login with write access to the repo, so runs
 * under two different accounts exclude each other. A reader's reaction neither blocks the claim nor is ever deleted.
 * Resolves undefined when another run holds it.
 */
export async function claimPr(gh: GhRunner, repoSlug: string, prNumber: number, content: string): Promise<PrClaim | undefined> {
  const path = reactionsPath(repoSlug, prNumber);
  let add = await react(gh, path, content);
  // This identity's reaction was already there: a live run's claim, or a dead run's once stale (then replaced).
  if (!add.created && stale(add.r)) {
    await gh(['api', '-X', 'DELETE', `${path}/${add.r.id}`]);
    add = await react(gh, path, content);
  }
  if (!add.created) return undefined;
  const start = Date.now();
  const { id, login: self } = add.r;
  const release = async (): Promise<void> => { await gh(['api', '-X', 'DELETE', `${path}/${id}`]).catch(() => undefined); };
  try {
    const writer = async (login: string): Promise<boolean> =>
      ['admin', 'maintain', 'write'].includes((await gh(['api', `repos/${repoSlug}/collaborators/${login}/permission`, '--jq', '.permission'])).trim());
    let held = true;
    for (const r of (await reactions(gh, path, content)).filter((r) => !stale(r) && r.id < id)) {
      if (r.bot || r.login === self || (await writer(r.login))) { held = false; break; }
    }
    if (held) return { self, release, expired: () => !(Date.now() - start < CLAIM_LEASE_MS) };
  } catch (e) {
    await release();
    throw e;
  }
  await release();
  return undefined;
}
