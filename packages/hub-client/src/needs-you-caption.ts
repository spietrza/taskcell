// GENERATED from src/needs-you-caption.ts — do not edit; run pnpm gen:wire
/**
 * The Needs-you caption, alert flag and age wording: one rule for the hub's push notification, the desktop Home/inbox
 * and the mobile app. Copied to packages/hub-client/src by `pnpm gen:wire` (drift guard: src/wire.test.ts).
 *
 * RULES (enforced by src/wire.test.ts): ZERO imports, static or dynamic — safe in Node, the browser and React Native.
 */

/** The parts of a Needs-you item the caption depends on. */
export interface NeedsYouCaptionInput {
  kind: 'issue' | 'pr' | 'card' | 'credential';
  reason: string;
  ask?: string;
  stop?: { caption: string };
}

/** What the item is: PR first (changes requested, verify failed as the `:verify-failed` suffix of either label prefix), else the agent's question. */
export function needsYouCaption(item: NeedsYouCaptionInput): string {
  // The two long-standing reasons keep their caption whatever else stopped the item (its stop sentence still shows).
  if (item.stop !== undefined && item.reason !== 'needs info' && item.reason !== 'changes requested') return item.stop.caption;
  if (item.kind === 'pr') {
    if (item.reason === 'changes requested') return 'Changes requested';
    return item.reason.endsWith(':verify-failed') ? 'Verify failed' : 'PR ready';
  }
  if (item.kind === 'credential') return 'Credential refused';
  return item.ask === 'too-vague' ? 'Too vague' : 'Question';
}

/** True for a state that is broken, not just waiting. */
export const needsYouAlert = (item: NeedsYouCaptionInput): boolean => item.kind === 'credential' || needsYouCaption(item) === 'Verify failed';

/** Compact "Ns/m/h/d ago" from elapsed milliseconds; negative (future) clamps to "0s ago". */
export function agoWords(elapsedMs: number): string {
  const s = Math.max(0, Math.round(elapsedMs / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/**
 * Drop a PR listed again under another registered project (a repository and its worktree): one item per PR URL stays,
 * at the URL's first position. That item is the first copy `fresh` accepts (a successful read), else the first copy.
 */
export function dedupePrs<T extends { kind: string; url: string }>(items: readonly T[], fresh: (item: T) => boolean = () => true): T[] {
  const pick = new Map<string, T>();
  for (const i of items) {
    if (i.kind !== 'pr' || !i.url) continue;
    const cur = pick.get(i.url);
    if (cur === undefined || (!fresh(cur) && fresh(i))) pick.set(i.url, i);
  }
  const placed = new Set<string>();
  return items.flatMap((i) => {
    if (i.kind !== 'pr' || !i.url) return [i];
    if (placed.has(i.url)) return [];
    placed.add(i.url);
    return [pick.get(i.url) ?? i];
  });
}
