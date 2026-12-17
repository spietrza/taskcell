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

/** A trusted hand-off comment or review that still carries a pending Slack marker; `at`: when it was posted (the hand-off). */
interface PendingSlack { path: string; method: 'PATCH' | 'PUT'; body: string; at: number }

/** jq predicate: a comment or review by a repo member or a bot, not an outsider. */
export const TRUSTED_AUTHOR_JQ = '((.author_association | IN("OWNER", "MEMBER", "COLLABORATOR")) or .user.type == "Bot")';

async function pendingSlack(gh: GhRunner, repoSlug: string, prNumber: number): Promise<PendingSlack[]> {
  const jq = `.[] | select(((.body // "") | contains("<!-- taskcell:handoff-slack ")) and ${TRUSTED_AUTHOR_JQ}) | [.id, .body, (.created_at // .submitted_at)] | @json`;
  const read = async (list: string, item: (id: number) => string, method: PendingSlack['method']): Promise<PendingSlack[]> =>
    (await gh(['api', list, '--paginate', '--jq', jq])).split('\n').filter((l) => l.trim() !== '').map((l) => {
      const [id, body, at] = JSON.parse(l) as [number, string, string?]; // gh prints a jq string result raw
      return { path: item(id), method, body, at: Date.parse(at ?? '') };
    });
  return [
    ...(await read(`repos/${repoSlug}/issues/${prNumber}/comments`, (id) => `repos/${repoSlug}/issues/comments/${id}`, 'PATCH')),
    ...(await read(`repos/${repoSlug}/pulls/${prNumber}/reviews`, (id) => `repos/${repoSlug}/pulls/${prNumber}/reviews/${id}`, 'PUT')),
  ];
}

/** The reaction that claims a PR's Slack delivery; a claim older than `CLAIM_STALE_MS` is a dead run's and ignored. */
const CLAIM_CONTENT = 'rocket';
const CLAIM_STALE_MS = 10 * 60_000;

/**
 * The atomic claim on a PR's Slack delivery, shared by every entry point: a reaction on the PR. GitHub keeps one reaction of a
 * kind per user (a second add returns the first with 200) and reaction ids grow, so only the run whose add created its reaction
 * (201) with the lowest id among the fresh ones holds the claim. Resolves the claim's release, or undefined when another run holds it.
 */
async function claimDelivery(gh: GhRunner, repoSlug: string, prNumber: number): Promise<(() => Promise<void>) | undefined> {
  const path = `repos/${repoSlug}/issues/${prNumber}/reactions`;
  const claims = async (): Promise<{ id: number; fresh: boolean }[]> =>
    (await gh(['api', path, '--paginate', '--jq', `.[] | select(.content == "${CLAIM_CONTENT}") | [.id, .created_at] | @json`])).split('\n').filter((l) => l.trim() !== '').map((l) => {
      const [id, at] = JSON.parse(l) as [number, string];
      return { id, fresh: !(Date.now() - Date.parse(at) >= CLAIM_STALE_MS) };
    });
  // A dead run's claim by this same user would come back from the add (200): drop stale claims first (another user's cannot be).
  for (const c of (await claims()).filter((c) => !c.fresh)) await gh(['api', '-X', 'DELETE', `${path}/${c.id}`]).catch(() => undefined);
  const res = await gh(['api', '-i', '-X', 'POST', path, '-f', `content=${CLAIM_CONTENT}`]);
  const status = /^HTTP\/\S+ (\d{3})/.exec(res)?.[1];
  const { id } = JSON.parse(res.slice(res.search(/\r?\n\r?\n/))) as { id?: number };
  if (status !== '201' || id === undefined) return undefined;
  const release = async (): Promise<void> => { await gh(['api', '-X', 'DELETE', `${path}/${id}`]).catch(() => undefined); };
  try {
    if (Math.min(id, ...(await claims()).filter((c) => c.fresh).map((c) => c.id)) === id) return release;
  } catch (e) {
    await release();
    throw e;
  }
  await release();
  return undefined;
}

/**
 * Sends the Slack message a hand-off still owes, at most one per PR per call, under the PR's delivery claim (so concurrent runs
 * cannot both send), and only while the PR is open and still carries the review label. The pending marker is the delivery record:
 * it stays until Slack posted, or may have, so a run that dies before the send leaves it for a later sweep (once its claim is stale).
 * A hand-off whose review label was removed after it was posted was dismissed: its marker is dropped unsent, so a later hand-off
 * on the same PR cannot revive it. Never throws.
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
  const live = async (): Promise<boolean> => {
    const v = JSON.parse(await gh(['pr', 'view', String(prNumber), '--repo', repoSlug, '--json', 'state,labels'])) as { state?: string; labels?: { name?: string }[] };
    return v.state === 'OPEN' && hasLabel((v.labels ?? []).map((l) => l.name ?? ''), GITHUB_REVIEW_LABEL);
  };
  const unmark = (p: PendingSlack): Promise<string> => gh(['api', '-X', p.method, p.path, '-f', `body=${p.body.replace(SLACK_PENDING, '').trimEnd()}`]);
  let release: (() => Promise<void>) | undefined;
  try {
    if ((await pendingSlack(gh, repoSlug, prNumber)).length === 0) return 'none';
    release = await claimDelivery(gh, repoSlug, prNumber);
    if (release === undefined) {
      log(`handoff ${id}: Slack message left to the run holding the delivery claim`);
      return 'none';
    }
    // Re-read under the claim: a run that delivered meanwhile dropped the markers before releasing its claim.
    const owed = await pendingSlack(gh, repoSlug, prNumber);
    const removed = (await gh(['api', `repos/${repoSlug}/issues/${prNumber}/events`, '--paginate', '--jq', '.[] | select(.event == "unlabeled") | "\\(.label.name) \\(.created_at)"']))
      .split('\n').flatMap((line) => {
        const cut = line.trim().lastIndexOf(' ');
        return cut > 0 && sameLabel(line.trim().slice(0, cut), GITHUB_REVIEW_LABEL) ? [Date.parse(line.trim().slice(cut + 1))] : [];
      });
    const dismissed = (p: PendingSlack): boolean => removed.some((t) => t > p.at);
    for (const p of owed.filter(dismissed)) await unmark(p);
    const pending = owed.filter((p) => !dismissed(p));
    if (pending.length < owed.length) log(`handoff ${id}: Slack message cancelled -> hand-off cleared by a human`);
    if (pending.length === 0) return owed.length > 0 ? 'skipped' : 'none';
    if (!(await live())) {
      log(`handoff ${id}: Slack message held -> PR closed or hand-off cleared`);
      return 'skipped';
    }
    const reasons = [...new Set(pending.flatMap((p) => [...p.body.matchAll(SLACK_PENDING)].map((m) => decodeURIComponent(m[1] ?? ''))))];
    const result = await notifyHandoffSlack(repoSlug, prNumber, reasons.join('; '), live, env, sleep);
    // Posted, or may have been: the record goes. Surely not posted: it stays for a later sweep (or a dismissal cancels it).
    if (result === 'sent' || result === 'unknown') for (const p of pending) await unmark(p);
    log(`handoff ${id}: Slack message ${result === 'unknown' ? 'outcome unknown, not resent' : result}`);
    return result;
  } catch (e) {
    log(`handoff ${id}: Slack message not delivered -> ${e instanceof Error ? e.message : String(e)}`);
    return 'failed';
  } finally {
    await release?.();
  }
}

/** The pending-Slack marker line for a hand-off comment, or nothing when no webhook is configured. */
export const slackOwed = (reason: string, env: NodeJS.ProcessEnv = process.env): string =>
  slackWebhook(env) !== undefined ? `\n${slackPendingMarker(reason)}` : '';
