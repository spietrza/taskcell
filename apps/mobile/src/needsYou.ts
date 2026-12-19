import type { HubClient } from '../../../packages/hub-client/src/client';
import { agoWords, needsYouAlert, needsYouCaption } from '../../../packages/hub-client/src/needs-you-caption';
import type { CallerCapabilities, NeedsYouItem, NeedsYouStopAction, RepoReadFailure, RepoStamp } from '../../../packages/hub-client/src/wire';

export type WaitingItem = NeedsYouItem & Partial<RepoStamp>;

export interface Row {
  id: string;
  /** What the item is, as the desktop Home captions it. */
  kind: string;
  /** What the list and sheet show: the stop's caption when the item has one, else `kind` (which gates the sheet's reply and merge). */
  caption: string;
  title: string;
  repo: string;
  /** "3h ago"; '' when the hub gave no time. */
  age: string;
  /** The PR/issue page, or null when it has none (a hub-board card). */
  url: string | null;
  /** True for a state that is broken, not just waiting (shown in red). */
  alert: boolean;
  /** Every project the item is listed under (a repository and its worktree can share one PR), for a tapped notification to find it by. */
  repoNames: string[];
  /** The hub's item, kept so the detail sheet can act on it (its `repoPath` is the hub's, never typed). */
  item: WaitingItem;
}

const parseTime = (iso: string | undefined): number => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? ms : -Infinity;
};

export function ageOf(iso: string | undefined, now: number): string {
  const ms = parseTime(iso);
  return ms === -Infinity ? '' : agoWords(now - ms);
}

const rowOf = (item: WaitingItem, prUrl: string | null, now: number, repoNames: string[]): Row => ({
  // A PR keyed by its URL keeps its row (and an open sheet) when the newest copy switches projects.
  id: prUrl ? `pr|${prUrl}` : `${item.repoPath ?? ''}|${item.id}`,
  kind: needsYouCaption(item),
  caption: item.stop?.caption ?? needsYouCaption(item),
  title: item.title,
  repo: item.repoSlug || item.repoName || '',
  age: ageOf(item.updatedAt, now),
  url: /^https:\/\//.test(item.url) ? item.url : null,
  alert: needsYouAlert(item),
  repoNames,
  item,
});

/**
 * Hub items → rows, newest first (items with no time last, in the hub's order). A PR listed under two projects shows once,
 * as the newest copy from a project read that succeeded (`failed`: paths whose read failed and returned last-known items).
 */
export function toRows(items: readonly WaitingItem[], now: number = Date.now(), failed: ReadonlySet<string> = new Set()): Row[] {
  const byUrl = new Map<string, Row>();
  const rows: Row[] = [];
  const stale = (item: WaitingItem): boolean => failed.has(item.repoPath ?? '');
  const sorted = items.map((item, i) => ({ item, i, t: parseTime(item.updatedAt) })).sort((a, b) => (b.t === a.t ? a.i - b.i : b.t - a.t));
  for (const { item } of sorted) {
    const prUrl = item.kind === 'pr' && item.url ? item.url : null;
    const seen = prUrl ? byUrl.get(prUrl) : undefined;
    if (seen) {
      seen.repoNames.push(item.repoName ?? '');
      if (stale(seen.item) && !stale(item)) Object.assign(seen, rowOf(item, prUrl, now, seen.repoNames));
      continue;
    }
    const row = rowOf(item, prUrl, now, [item.repoName ?? '']);
    if (prUrl) byUrl.set(prUrl, row);
    rows.push(row);
  }
  // A swapped-in copy carries its own time: re-sort by what is shown (stable, so ties keep the hub's order).
  return rows.sort((a, b) => {
    const ta = parseTime(a.item.updatedAt);
    const tb = parseTime(b.item.updatedAt);
    return ta === tb ? 0 : tb - ta;
  });
}

/** The same hub call the desktop Home makes: the waiting items of every repository, and the repositories that could not be read. */
export async function loadWaiting(client: HubClient): Promise<{ items: WaitingItem[]; failures: RepoReadFailure[] }> {
  const { items, failures } = await client.call('list_needs_you_all');
  return { items, failures: failures ?? [] };
}

/** The hub's `merge_needs_you`; the hub gates it (checks, state, role). Rejects with the hub's message. */
export async function mergeItem(client: HubClient, item: WaitingItem): Promise<void> {
  await client.call('merge_needs_you', { repoPath: item.repoPath ?? '', id: item.id });
}

/** The hub's `reply_needs_you`. Rejects with the hub's message. */
export async function replyItem(client: HubClient, item: WaitingItem, body: string): Promise<void> {
  if (item.kind === 'credential') throw new Error('Nothing to answer: refresh the credential secret.');
  await client.call('reply_needs_you', { repoPath: item.repoPath ?? '', id: item.id, kind: item.kind, body });
}

/** The hub's `rereview_pr`: puts an open factory PR back through review. Rejects with the hub's message. */
export async function rereviewItem(client: HubClient, item: WaitingItem): Promise<void> {
  await client.call('rereview_pr', { repoPath: item.repoPath ?? '', id: item.id });
}

/** The unstick actions an item offers: its stop's, plus Review again for any PR (the phone always offered it; `rereview_pr` accepts, for example, a verify-failed PR). */
export const unstickActions = (item: WaitingItem): NeedsYouStopAction[] => {
  const actions = item.stop?.actions ?? [];
  return item.kind === 'pr' && !actions.includes('rereview') ? [...actions, 'rereview'] : actions;
};

/** The hub's `unstick_item` (re-queue, send to revise, review again, close), with an optional note posted first. A Review again its stop does not list goes through `rereview_pr`. Rejects with the hub's message. */
export async function unstickItem(client: HubClient, item: WaitingItem, action: NeedsYouStopAction, note?: string): Promise<void> {
  if (action === 'rereview' && !item.stop?.actions.includes('rereview')) return rereviewItem(client, item);
  if (item.kind !== 'issue' && item.kind !== 'pr') throw new Error('Nothing to unstick here.');
  const text = note?.trim();
  await client.call('unstick_item', { repoPath: item.repoPath ?? '', id: item.id, kind: item.kind, action, ...(text ? { note: text } : {}) });
}

/** What the hub says the caller may do on one project (`caller_capabilities`); null while unread or unreadable, which leaves every action open for the hub to refuse. */
export async function loadCapabilities(client: HubClient, repoPath: string): Promise<CallerCapabilities['project'] | null> {
  try {
    return (await client.call('caller_capabilities', { repoPath })).project ?? null;
  } catch {
    return null;
  }
}

/** The flows a card of `repoPath` can run: the built-ins, then the repo's valid flows (a broken or shadowing one is not offered). */
export async function listRunnableFlows(client: HubClient, repoPath: string): Promise<{ name: string; label: string }[]> {
  const [caps, repo] = await Promise.all([client.call('api_capabilities', undefined), client.call('api_list_flows', { repoPath }).catch(() => ({ flows: [] }))]);
  const out = caps.flows.map((f) => ({ name: f.name, label: f.label }));
  for (const f of repo.flows) if (f.name !== undefined && f.error === undefined && !out.some((o) => o.name === f.name)) out.push({ name: f.name, label: f.label ?? f.name });
  return out;
}

/** The hub's retry for a failed or paused task: `hub_task_retry` for a hub card, `retry_paused_task` for a GitHub issue (`gh-N`). Rejects with the hub's message. */
export async function rerunTask(client: HubClient, repoPath: string, taskId: string): Promise<void> {
  const gh = /^gh-(\d+)$/.exec(taskId)?.[1];
  if (gh !== undefined) await client.call('retry_paused_task', { repoPath, number: Number(gh) });
  else await client.call('hub_task_retry', { repoPath, id: taskId });
}
