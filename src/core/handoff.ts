import { readEnv } from './env.js';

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

/** Delays between Slack attempts: a transient failure (network, 429, 5xx) is retried in the same run, without reposting the GitHub mention. */
const SLACK_RETRY_MS = [1_000, 4_000];

/**
 * One Slack message per hand-off when `TASKCELL_SLACK_WEBHOOK_URL` is set; never throws. Delivery is tracked apart from the
 * GitHub mention: a non-2xx response or a transport error counts as a failure, and a transient one is retried here.
 * Resolves `off` without a webhook, else whether a message was delivered.
 */
export async function notifyHandoffSlack(
  repoSlug: string,
  prNumber: number,
  reason: string,
  env: NodeJS.ProcessEnv = process.env,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<'off' | 'sent' | 'failed'> {
  const url = readEnv('TASKCELL_SLACK_WEBHOOK_URL', env)?.trim();
  if (!url) return 'off';
  const text = `PR needs a human: https://github.com/${repoSlug}/pull/${prNumber} (${reason})`;
  for (let attempt = 0; ; attempt += 1) {
    const status = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10_000) })
      .then((res) => res.status, () => 0); // 0: transport failure
    if (status >= 200 && status < 300) return 'sent';
    // A 4xx other than 429 (bad URL, revoked hook) will not change on retry.
    const transient = status === 0 || status === 429 || status >= 500;
    const delay = SLACK_RETRY_MS[attempt];
    if (!transient || delay === undefined) return 'failed';
    await sleep(delay);
  }
}
