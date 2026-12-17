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

/** One Slack message per hand-off when `TASKCELL_SLACK_WEBHOOK_URL` is set; never throws. */
export async function notifyHandoffSlack(repoSlug: string, prNumber: number, reason: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = readEnv('TASKCELL_SLACK_WEBHOOK_URL', env)?.trim();
  if (!url) return;
  const text = `PR needs a human: https://github.com/${repoSlug}/pull/${prNumber} (${reason})`;
  try {
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10_000) });
  } catch {
    // a failed ping must not fail the hand-off
  }
}
