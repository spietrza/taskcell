// Slack notifier (outbound only): posts each new agent question to one channel with chat.postMessage. The bot token
// is read once at hub start and removed from process.env (takeSlackConfig), so no child process inherits it; it is
// never logged. Posted keys and Slack's message ts live in <config dir>/slack-threads.json. See docs/hub.md "Slack".
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { redactForPublish } from '../core/secret-scan.js';
import { readEnv } from '../core/env.js';
import type { WaitingItem } from './push.js';
import { needsYouCaption } from '../needs-you-caption.js';

export interface SlackConfig {
  token: string;
  channel: string;
  /** The hub's public origin, for the link in each message. */
  hubUrl?: string;
  /** Slack API base; the real one by default. */
  apiUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface SlackThread {
  channel: string;
  ts: string;
  /** The item's repo and id, so a reply can be dispatched without parsing the key. */
  repoPath: string;
  id: string;
  /** The item's kind, so a reply can be dispatched without re-listing. */
  kind: string;
  /** A stop notice, not a question: a reply in its thread is not dispatched. */
  notice?: true;
}

const MAX_THREADS = 5000;
const MAX_TEXT = 3000;
/** Stop notices posted in one pass; the rest are stored as posted and summarised in one message. */
export const MAX_NOTICES_PER_PASS = 5;
const TIMEOUT_MS = 15_000;
const threadsFile = (configDir: string): string => join(configDir, 'slack-threads.json');

/** Both values, read once and then removed from `env`; undefined (feature off) when either is missing. */
export function takeSlackConfig(env: NodeJS.ProcessEnv = process.env): Pick<SlackConfig, 'token' | 'channel'> | undefined {
  // The token never had a VANGUARD_ name: read only the new one, and drop a stray legacy copy so no child inherits it.
  const token = env.TASKCELL_SLACK_BOT_TOKEN?.trim();
  const channel = readEnv('TASKCELL_SLACK_CHANNEL', env)?.trim();
  delete env.TASKCELL_SLACK_BOT_TOKEN;
  delete env.VANGUARD_SLACK_BOT_TOKEN;
  return token && channel ? { token, channel } : undefined;
}

/** The Socket Mode app token, read once and removed from `env` (like the bot token); undefined when unset. */
export function takeSlackAppToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const token = env.TASKCELL_SLACK_APP_TOKEN?.trim();
  delete env.TASKCELL_SLACK_APP_TOKEN;
  delete env.VANGUARD_SLACK_APP_TOKEN;
  return token || undefined;
}

/** Slack's control-character escapes: nothing else makes `<...>` a mention or link. */
export const slackEscape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const itemKey = (i: WaitingItem): string => `${i.repoPath ?? ''}|${i.id}|${i.reason}`;
/** A stop notice's own key, apart from any question thread for the same item, so neither suppresses the other. */
const noticeKey = (i: WaitingItem): string => `${itemKey(i)}|stop:${i.stop?.code ?? ''}`;

async function loadThreads(configDir: string): Promise<Record<string, SlackThread>> {
  try {
    const raw: unknown = JSON.parse(await readFile(threadsFile(configDir), 'utf8'));
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, SlackThread>) : {};
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' || e instanceof SyntaxError) return {};
    throw e;
  }
}

/** The posted thread record for a Slack `channel` and message `ts`; undefined when none, or the file is unreadable. */
export async function findSlackThread(configDir: string, channel: string, ts: string): Promise<SlackThread | undefined> {
  if (ts === '') return undefined;
  const threads = await loadThreads(configDir).catch(() => ({}) as Record<string, SlackThread>);
  return Object.values(threads).find(
    (t) => t !== null && typeof t === 'object' && t.notice !== true && t.ts === ts && t.channel === channel && typeof t.repoPath === 'string' && typeof t.id === 'string' && typeof t.kind === 'string',
  );
}

async function saveThreads(configDir: string, threads: Record<string, SlackThread>): Promise<void> {
  await mkdir(configDir, { recursive: true });
  const tmp = `${threadsFile(configDir)}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(threads), { mode: 0o600 });
  await rename(tmp, threadsFile(configDir));
}

/**
 * A question post carries the comment and leaves out the stop line (its stop, if any, goes out as a separate notice).
 * A `notice` carries only the stop line: its item was never eligible as a question, so its tracker comment stays out of the channel.
 */
export function slackText(item: WaitingItem, hubUrl?: string, notice = false): string {
  const body = redactForPublish(item.lastComment?.body ?? '').trim();
  const question = body.length > MAX_TEXT ? `${body.slice(0, MAX_TEXT - 1)}…` : body;
  const project = redactForPublish(item.repoSlug || item.repoName || '');
  const lines = [`${project}: ${redactForPublish(item.title)}`, notice && item.stop !== undefined ? `${needsYouCaption(item)}: ${item.stop.sentence}` : '', notice ? '' : question, hubUrl ? `${hubUrl.replace(/\/+$/, '')}/` : ''];
  return slackEscape(lines.filter((l) => l !== '').join('\n'));
}

let running = false;

const isNotice = (i: WaitingItem): boolean => i.stop !== undefined && i.stop.code !== 'human-review';

/**
 * Post each `ask: 'question'` item, and each item that stopped for a reason the list did not show before (any stop but
 * `human-review`, the long-standing "PR ready"), not posted before. A stop is posted as a separate notice under its own
 * key, whose thread takes no replies; a question post leaves the stop out. The key is stored BEFORE the post (a crash never posts twice);
 * a definite rejection (`ok: false`) drops the key so the next pass retries; a timeout or network error keeps it (the
 * message may have been posted). One warning is logged per pass (Slack's `error` code, never the token). Never throws.
 */
export async function postQuestions(configDir: string, items: WaitingItem[], cfg: SlackConfig): Promise<void> {
  if (running) return;
  running = true;
  try {
    const threads = await loadThreads(configDir);
    const posts = items.flatMap((item) => [
      ...(item.ask === 'question' ? [{ item, key: itemKey(item), notice: false }] : []),
      ...(isNotice(item) ? [{ item, key: noticeKey(item), notice: true }] : []),
    ]);
    const unposted = posts.filter((p) => !(p.key in threads));
    const freshNotices = unposted.filter((p) => p.notice);
    const over = freshNotices.slice(MAX_NOTICES_PER_PASS);
    const overSet = new Set(over);
    const fresh: { item: WaitingItem; key: string; notice: boolean; text?: string; covers?: typeof over }[] = unposted.filter((p) => !overSet.has(p));
    if (over.length > 0) {
      // One message says how many more stopped; its items are stored as posted only once Slack accepts it.
      const link = cfg.hubUrl ? ` Open the hub: ${cfg.hubUrl.replace(/\/+$/, '')}/` : '';
      fresh.push({ item: over[0]!.item, key: `summary|${randomUUID()}`, notice: true, text: slackEscape(`${over.length} more item(s) stopped.${link}`), covers: over });
    }
    let failed = 0;
    const reasons: string[] = [];
    const trim = (): void => {
      const entries = Object.entries(threads);
      for (const [k] of entries.slice(0, Math.max(0, entries.length - MAX_THREADS))) delete threads[k];
    };
    for (const { item, key, notice, text, covers } of fresh) {
      const ref = { repoPath: item.repoPath ?? '', id: item.id, kind: item.kind, ...(notice ? { notice: true as const } : {}) };
      // A summary keeps no record of its own (its thread takes no replies), so it never evicts a replyable thread.
      if (covers === undefined) {
        threads[key] = { channel: cfg.channel, ts: '', ...ref };
        trim();
        await saveThreads(configDir, threads);
      }
      try {
        const res = await (cfg.fetchImpl ?? fetch)(`${cfg.apiUrl ?? 'https://slack.com/api'}/chat.postMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${cfg.token}` },
          body: JSON.stringify({ channel: cfg.channel, text: text ?? slackText(item, cfg.hubUrl, notice), mrkdwn: false, link_names: false, unfurl_links: false, unfurl_media: false }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const out = (await res.json().catch(() => undefined)) as { ok?: boolean; ts?: string; channel?: string; error?: unknown } | undefined;
        if (out?.ok === false) {
          delete threads[key];
          await saveThreads(configDir, threads);
          failed += 1;
          reasons.push(typeof out.error === 'string' ? out.error.slice(0, 100) : 'rejected');
          continue;
        }
        if (!res.ok || out?.ok !== true || typeof out.ts !== 'string') throw new Error('unexpected response');
        if (covers === undefined) threads[key] = { channel: typeof out.channel === 'string' ? out.channel : cfg.channel, ts: out.ts, ...ref };
        // An accepted summary stores its items as posted; until then (rejected, no answer, restart) they stay eligible.
        for (const o of covers ?? []) threads[o.key] = { channel: cfg.channel, ts: '', repoPath: o.item.repoPath ?? '', id: o.item.id, kind: o.item.kind, notice: true };
        trim();
        await saveThreads(configDir, threads);
      } catch {
        failed += 1;
        reasons.push('no answer');
      }
    }
    if (failed > 0) console.error(`taskcell-hub: slack: ${failed} question post(s) failed (${[...new Set(reasons)].join(', ')})`);
  } catch (e) {
    console.error(`taskcell-hub: slack: ${e instanceof Error ? e.name : 'error'}`);
  } finally {
    running = false;
  }
}
