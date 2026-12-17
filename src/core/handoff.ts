import { readEnv } from './env.js';
import { hasLabel } from './labels.js';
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

/** Delays between Slack attempts, for failures where Slack surely did not post (no connection, 429, 503). */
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
 * not post is retried here; a timeout, a dropped connection or another 5xx may have posted and is reported `unknown`, never resent.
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
        if (res.status === 429 || res.status === 503) return 'retry';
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

/** A trusted hand-off comment or review that still carries a pending Slack marker. */
interface PendingSlack { path: string; method: 'PATCH' | 'PUT'; body: string }

/** jq predicate: a comment or review by a repo member or a bot, not an outsider. */
export const TRUSTED_AUTHOR_JQ = '((.author_association | IN("OWNER", "MEMBER", "COLLABORATOR")) or .user.type == "Bot")';

async function pendingSlack(gh: GhRunner, repoSlug: string, prNumber: number): Promise<PendingSlack[]> {
  const jq = `.[] | select(((.body // "") | contains("<!-- taskcell:handoff-slack ")) and ${TRUSTED_AUTHOR_JQ}) | [.id, .body] | @json`;
  const read = async (list: string, item: (id: number) => string, method: PendingSlack['method']): Promise<PendingSlack[]> =>
    (await gh(['api', list, '--paginate', '--jq', jq])).split('\n').filter((l) => l.trim() !== '').map((l) => {
      const [id, body] = JSON.parse(l) as [number, string]; // gh prints a jq string result raw
      return { path: item(id), method, body };
    });
  return [
    ...(await read(`repos/${repoSlug}/issues/${prNumber}/comments`, (id) => `repos/${repoSlug}/issues/comments/${id}`, 'PATCH')),
    ...(await read(`repos/${repoSlug}/pulls/${prNumber}/reviews`, (id) => `repos/${repoSlug}/pulls/${prNumber}/reviews/${id}`, 'PUT')),
  ];
}

/**
 * Sends the Slack message a hand-off still owes, at most one per PR per call, and only while the PR is open and still carries
 * the review label (a human clearing it or closing the PR cancels the message). The pending marker is the delivery record, kept
 * apart from the mention: it is removed before the send (so a lost response or a concurrent sweep cannot post twice) and put
 * back after a failure Slack surely did not post, so a later sweep retries. Never throws.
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
  const edit = (p: PendingSlack, body: string): Promise<string> => gh(['api', '-X', p.method, p.path, '-f', `body=${body}`]);
  try {
    const pending = await pendingSlack(gh, repoSlug, prNumber);
    if (pending.length === 0) return 'none';
    if (!(await live())) {
      log(`handoff ${id}: Slack message held -> PR closed or hand-off cleared`);
      return 'skipped';
    }
    const reasons = [...new Set(pending.flatMap((p) => [...p.body.matchAll(SLACK_PENDING)].map((m) => decodeURIComponent(m[1] ?? ''))))];
    const claimed: PendingSlack[] = [];
    try {
      for (const p of pending) {
        await edit(p, p.body.replace(SLACK_PENDING, '').trimEnd());
        claimed.push(p);
      }
    } catch (e) {
      // Nothing is sent unless every marker was claimed; put back the ones that were.
      for (const p of claimed) await edit(p, p.body).catch(() => undefined);
      throw e;
    }
    const result = await notifyHandoffSlack(repoSlug, prNumber, reasons.join('; '), live, env, sleep);
    if (result === 'failed' || result === 'skipped') {
      for (const p of claimed) await edit(p, p.body).catch(() => log(`handoff ${id}: Slack retry marker not restored`));
    }
    log(`handoff ${id}: Slack message ${result === 'unknown' ? 'outcome unknown, not resent' : result}`);
    return result;
  } catch (e) {
    log(`handoff ${id}: Slack message not delivered -> ${e instanceof Error ? e.message : String(e)}`);
    return 'failed';
  }
}

/** The pending-Slack marker line for a hand-off comment, or nothing when no webhook is configured. */
export const slackOwed = (reason: string, env: NodeJS.ProcessEnv = process.env): string =>
  slackWebhook(env) !== undefined ? `\n${slackPendingMarker(reason)}` : '';
