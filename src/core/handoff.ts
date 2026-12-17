import { readEnv } from './env.js';
import { hasLabel, sameLabel } from './labels.js';
import { GITHUB_REVIEW_LABEL } from '../github-labels.js';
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

/** The configured Slack webhook URL, if any. */
const slackWebhook = (env: NodeJS.ProcessEnv): string | undefined => readEnv('TASKCELL_SLACK_WEBHOOK_URL', env)?.trim() || undefined;

/** Delays between Slack attempts, for failures where Slack surely did not post (no connection, 429). */
const SLACK_RETRY_MS = [1_000, 4_000];

/** Connection errors raised before the request reached Slack: retrying them cannot post twice. */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

const errorCode = (e: unknown): string | undefined => {
  const cause = (e as { cause?: { code?: unknown } } | undefined)?.cause;
  return typeof cause?.code === 'string' ? cause.code : undefined;
};

/**
 * One Slack message per hand-off when `TASKCELL_SLACK_WEBHOOK_URL` is set; never throws. `live` is re-read before every attempt
 * (the PR must still be open and handed off). Incoming webhooks take no idempotency key, so only a failure where Slack surely did
 * not post is retried here; a timeout, a dropped connection or any 5xx (a proxy's 503 too) may have posted and is reported `unknown`, never resent.
 * Resolves `off` without a webhook, `skipped` when `live` turned false.
 */
export async function notifyHandoffSlack(
  repoSlug: string,
  prNumber: number,
  reason: string,
  live: () => Promise<boolean>,
  env: NodeJS.ProcessEnv = process.env,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<'off' | 'sent' | 'failed' | 'unknown' | 'skipped'> {
  const url = slackWebhook(env);
  if (!url) return 'off';
  const text = `PR needs a human: https://github.com/${repoSlug}/pull/${prNumber} (${reason})`;
  for (let attempt = 0; ; attempt += 1) {
    if (!(await live().catch(() => false))) return 'skipped';
    const outcome = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10_000) })
      .then((res): 'sent' | 'retry' | 'failed' | 'unknown' => {
        if (res.ok) return 'sent';
        if (res.status === 429) return 'retry';
        // A 4xx (bad URL, revoked hook) will not change on retry and was not posted; another 5xx may have been.
        return res.status < 500 ? 'failed' : 'unknown';
      }, (e: unknown) => (NOT_SENT_CODES.has(errorCode(e) ?? '') ? 'retry' : 'unknown'));
    if (outcome !== 'retry') return outcome;
    const delay = SLACK_RETRY_MS[attempt];
    if (delay === undefined) return 'failed';
    await sleep(delay);
  }
}

/** Hidden marker on a hand-off comment whose Slack message is still owed; the reason is URI-encoded so it cannot close the comment. */
export const slackPendingMarker = (reason: string): string => `<!-- taskcell:handoff-slack ${encodeURIComponent(reason)} -->`;
const SLACK_PENDING = /<!-- taskcell:handoff-slack (\S*) -->/g;
/**
 * The delivery record: a run swaps a notice's pending marker for this one before its send, so the record sits on that notice
 * alone, in a trusted comment only its author or a repo writer can edit. A notice left with it may have reached Slack: never resent.
 */
const SLACK_POSTING = /<!-- taskcell:handoff-slack-posting (\S*) -->/g;
const toPosting = (body: string): string => body.replace(SLACK_PENDING, (_m, r: string) => `<!-- taskcell:handoff-slack-posting ${r} -->`);
const cleared = (body: string): string => body.replace(SLACK_PENDING, '').replace(SLACK_POSTING, '').trimEnd();

/** A trusted hand-off comment or review that still carries a pending or posting Slack marker; `at`: when it was posted (the hand-off). */
interface PendingSlack { path: string; method: 'PATCH' | 'PUT'; body: string; at: number }

/** jq predicate: a comment or review by a repo member or a bot, not an outsider. */
export const TRUSTED_AUTHOR_JQ = '((.author_association | IN("OWNER", "MEMBER", "COLLABORATOR")) or .user.type == "Bot")';

/** The PR's trusted hand-off notices: those still owing a Slack message, and those an earlier run's send may have covered. */
async function handoffNotices(gh: GhRunner, repoSlug: string, prNumber: number): Promise<{ pending: PendingSlack[]; posting: PendingSlack[] }> {
  const jq = `.[] | select(((.body // "") | contains("<!-- taskcell:handoff")) and ${TRUSTED_AUTHOR_JQ}) | [.id, .body, (.created_at // .submitted_at)] | @json`;
  const read = async (list: string, item: (id: number) => string, method: PendingSlack['method']): Promise<PendingSlack[]> =>
    (await gh(['api', list, '--paginate', '--jq', jq])).split('\n').filter((l) => l.trim() !== '').map((l) => {
      const [id, body, at] = JSON.parse(l) as [number, string, string?]; // gh prints a jq string result raw
      return { path: item(id), method, body, at: Date.parse(at ?? '') };
    });
  const all = [
    ...(await read(`repos/${repoSlug}/issues/${prNumber}/comments`, (id) => `repos/${repoSlug}/issues/comments/${id}`, 'PATCH')),
    ...(await read(`repos/${repoSlug}/pulls/${prNumber}/reviews`, (id) => `repos/${repoSlug}/pulls/${prNumber}/reviews/${id}`, 'PUT')),
  ];
  return {
    pending: all.filter((n) => n.body.includes('<!-- taskcell:handoff-slack ')),
    posting: all.filter((n) => n.body.includes('<!-- taskcell:handoff-slack-posting ')),
  };
}

/**
 * PR reactions used as claims. A claim older than `CLAIM_STALE_MS` is a dead run's and ignored; its holder stops sending once
 * `CLAIM_LEASE_MS` passed, well before another run can take over.
 */
const CLAIM_CONTENT = 'rocket';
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

/** A held claim: `self` is the holder's login; `expired` turns true once the lease passed (the holder must not send any more). */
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

/** When the review label was removed, from the PR's events. */
async function labelRemovals(gh: GhRunner, repoSlug: string, prNumber: number): Promise<number[]> {
  return (await gh(['api', `repos/${repoSlug}/issues/${prNumber}/events`, '--paginate', '--jq', '.[] | select(.event == "unlabeled") | "\\(.label.name) \\(.created_at)"']))
    .split('\n').flatMap((line) => {
      const cut = line.trim().lastIndexOf(' ');
      return cut > 0 && sameLabel(line.trim().slice(0, cut), GITHUB_REVIEW_LABEL) ? [Date.parse(line.trim().slice(cut + 1))] : [];
    });
}

/**
 * Sends the Slack message a hand-off still owes, at most one per PR per call, under the PR's delivery claim (so concurrent runs
 * cannot both send), and only while the PR is open, still carries the review label and none of the owed hand-offs was dismissed:
 * all re-read before every attempt, this run's lease last. The pending marker stays until Slack may have posted, so a run that
 * dies before marking leaves it for a later sweep once its claim is stale (its lease ran out first, so a paused run cannot send late).
 * Before the first attempt each notice the message covers gets the posting marker instead; it goes once Slack posted (or may
 * have), and turns back to pending when Slack surely did not. A posting marker left behind (a failed edit, a crash mid-send)
 * means "may have posted": a later run drops it from that notice alone, unsent. A hand-off whose review label was removed at or after it was posted was dismissed:
 * its marker is dropped unsent, so a later hand-off on the same PR cannot revive it. Never throws.
 */
export async function deliverHandoffSlack(
  gh: GhRunner,
  repoSlug: string,
  prNumber: number,
  log: (line: string) => void,
  env: NodeJS.ProcessEnv = process.env,
  sleep?: (ms: number) => Promise<void>,
): Promise<'off' | 'none' | 'sent' | 'failed' | 'unknown' | 'skipped'> {
  if (slackWebhook(env) === undefined) return 'off';
  const id = `${repoSlug}#${prNumber}`;
  const edit = (p: PendingSlack, body: string): Promise<string> => gh(['api', '-X', p.method, p.path, '-f', `body=${body}`]);
  const dismissed = (p: PendingSlack, removed: number[]): boolean => removed.some((t) => t >= p.at);
  let claim: PrClaim | undefined;
  try {
    const first = await handoffNotices(gh, repoSlug, prNumber);
    if (first.pending.length === 0 && first.posting.length === 0) return 'none';
    claim = await claimPr(gh, repoSlug, prNumber, CLAIM_CONTENT);
    if (claim === undefined) {
      log(`handoff ${id}: Slack message left to the run holding the delivery claim`);
      return 'none';
    }
    const held = claim;
    // Re-read under the claim: a run that delivered meanwhile dropped the markers before releasing its claim.
    const { pending: owed, posting } = await handoffNotices(gh, repoSlug, prNumber);
    // Notices an earlier run marked before its send may have reached Slack: their markers go, unsent. No other notice is touched.
    for (const p of posting) await edit(p, cleared(p.body));
    if (posting.length > 0) log(`handoff ${id}: Slack message not resent -> an earlier run may have posted it`);
    const removed = await labelRemovals(gh, repoSlug, prNumber);
    for (const p of owed.filter((p) => dismissed(p, removed))) await edit(p, cleared(p.body));
    const pending = owed.filter((p) => !dismissed(p, removed));
    if (pending.length < owed.length) log(`handoff ${id}: Slack message cancelled -> hand-off cleared by a human`);
    if (pending.length === 0) return owed.length > 0 || posting.length > 0 ? 'skipped' : 'none';
    // Before every attempt: the PR and its label, no removal of the label since these hand-offs were posted, and this run's
    // lease, checked again after those reads so one that stalled past it cannot let a send through.
    const live = async (): Promise<boolean> => {
      if (held.expired()) return false;
      const v = JSON.parse(await gh(['pr', 'view', String(prNumber), '--repo', repoSlug, '--json', 'state,labels'])) as { state?: string; labels?: { name?: string }[] };
      if (v.state !== 'OPEN' || !hasLabel((v.labels ?? []).map((l) => l.name ?? ''), GITHUB_REVIEW_LABEL)) return false;
      const now = await labelRemovals(gh, repoSlug, prNumber);
      return !pending.some((p) => dismissed(p, now)) && !held.expired();
    };
    if (!(await live())) {
      log(`handoff ${id}: Slack message held -> PR closed, hand-off cleared or claim expired`);
      return 'skipped';
    }
    const reasons = [...new Set(pending.flatMap((p) => [...p.body.matchAll(SLACK_PENDING)].map((m) => decodeURIComponent(m[1] ?? ''))))];
    // The delivery record, on exactly the notices this message covers. A failed edit puts back the ones already marked.
    const marked: PendingSlack[] = [];
    try {
      for (const p of pending) {
        await edit(p, toPosting(p.body));
        marked.push(p);
      }
    } catch (e) {
      for (const p of marked) await edit(p, p.body).catch(() => undefined);
      throw e;
    }
    const result = await notifyHandoffSlack(repoSlug, prNumber, reasons.join('; '), live, env, sleep);
    // Posted, or may have been: the markers go; a failed edit keeps the posting marker, so no later run resends.
    // Surely not posted: the pending markers come back for a later sweep (or a dismissal cancels them).
    try {
      for (const p of pending) await edit(p, result === 'sent' || result === 'unknown' ? cleared(p.body) : p.body);
    } catch (e) {
      log(`handoff ${id}: Slack marker not updated, posting marker kept -> ${e instanceof Error ? e.message : String(e)}`);
    }
    log(`handoff ${id}: Slack message ${result === 'unknown' ? 'outcome unknown, not resent' : result}`);
    return result;
  } catch (e) {
    log(`handoff ${id}: Slack message not delivered -> ${e instanceof Error ? e.message : String(e)}`);
    return 'failed';
  } finally {
    await claim?.release();
  }
}

/** The pending-Slack marker line for a hand-off comment, or nothing when no webhook is configured. */
export const slackOwed = (reason: string, env: NodeJS.ProcessEnv = process.env): string =>
  slackWebhook(env) !== undefined ? `\n${slackPendingMarker(reason)}` : '';
