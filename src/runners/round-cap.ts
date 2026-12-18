/**
 * The review round cap: after a fixed number of factory reviews on one PR only security findings, regressions and
 * failing CI block; every other blocking finding is downgraded (applyReReviewRules) and filed here as a follow-up issue.
 * The round is counted from the PR's own earlier reviews, never from a label.
 */
import { createHash } from 'node:crypto';
import { parseMarkers, stripAllMarkers, writeMarker } from '../core/comment-ledger.js';
import type { RoundCapPayload, RoundCapPendingPayload } from '../core/comment-ledger.js';
import { readStateFileNoSymlink } from '../core/state-path.js';
import { redactForPublish } from '../core/secret-scan.js';
import type { GhRunner } from '../tasks/github.js';

export const ROUND_CAP_LABELS = ['needs triage', 'P3'] as const;

/**
 * The round of the review being made (earlier factory reviews + 1), the follow-ups those reviews already filed
 * (key -> issue URL) and the ones they could not file and no later review filed (retried this round).
 */
export interface RoundCapState {
  round: number;
  filed: Record<string, string>;
  pending: Array<{ title: string; evidence: string }>;
}

/** From the PR's earlier factory reviews (see factoryReviews in pr-review.ts): the round and the follow-ups they recorded. */
export function roundCapState(earlierBodies: readonly string[]): RoundCapState {
  const filed: Record<string, string> = {};
  const pending = new Map<string, { title: string; evidence: string }>();
  for (const body of earlierBodies) {
    for (const m of parseMarkers<RoundCapPayload>('round-cap', body)) filed[m.key] ??= m.url;
    for (const m of parseMarkers<RoundCapPendingPayload>('round-cap-pending', body)) if (!pending.has(m.key)) pending.set(m.key, { title: m.title, evidence: m.evidence });
  }
  return { round: earlierBodies.length + 1, filed, pending: [...pending].filter(([key]) => filed[key] === undefined).map(([, f]) => f) };
}

/**
 * Same finding across rounds: its title, case and spacing aside. Never the evidence, which a later review may reword;
 * so findings that share a title share one follow-up.
 */
export const roundCapKey = (f: { title: string }): string => createHash('sha256').update(f.title.replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex').slice(0, 16);

const oneLine = (s: string): string => stripAllMarkers(s).replace(/\s+/g, ' ').trim();

/**
 * File a follow-up issue (`needs triage`, `P3`, never `ready for agent`) per downgraded finding not filed in an earlier
 * round, and return the review note: that the cap applied and the follow-ups, with a hidden record per issue, or a pending
 * record (retried by later rounds, see roundCapState) per issue that could not be filed.
 */
export async function fileRoundCapFollowUps(
  input: { repoSlug: string; prNumber: number; prUrl: string; round: number; cap: number; capped: ReadonlyArray<{ title: string; evidence: string }>; filed: Readonly<Record<string, string>>; publish: boolean },
  gh: GhRunner,
  log?: (line: string) => void,
): Promise<string> {
  const lines = [`_Review round ${input.round}: past the round cap of ${input.cap}, only security findings, regressions and failing CI block. Other findings are non-blocking follow-ups._`];
  const records: string[] = [];
  const seen = new Set<string>();
  let labelled = false;
  for (const f of input.capped) {
    const key = roundCapKey(f);
    if (seen.has(key)) continue;
    seen.add(key);
    const title = oneLine(f.title);
    const existing = input.filed[key];
    if (existing !== undefined) {
      lines.push(`- ${title}: follow-up already filed, ${existing}`);
      records.push(writeMarker('round-cap', { key, url: existing }));
      continue;
    }
    if (!input.publish) {
      lines.push(`- ${title}: no follow-up filed (nothing is published in this run)`);
      continue;
    }
    try {
      if (!labelled) {
        for (const label of ROUND_CAP_LABELS) await gh(['label', 'create', '--repo', input.repoSlug, '--', label]).catch(() => undefined);
        labelled = true;
      }
      // A run that filed this issue but failed to post its review left no record: find the issue by the tag in its body instead of filing it twice.
      const tag = `taskcell-round-cap-key: ${input.prNumber}-${key}`;
      const found = await existingIssue(input.repoSlug, tag, gh);
      if (found !== undefined) {
        lines.push(`- ${title}: follow-up already filed, ${found}`);
        records.push(writeMarker('round-cap', { key, url: found }));
        continue;
      }
      const body = [`Follow-up from the review of ${input.prUrl} (PR #${input.prNumber}), round ${input.round}: a finding past the review round cap, so it did not block the merge.`, '', `**${title}**`, '', oneLine(f.evidence), '', tag].join('\n');
      const url = (await gh(['issue', 'create', '--repo', input.repoSlug, '--title', redactForPublish(title), '--body', redactForPublish(body), ...ROUND_CAP_LABELS.flatMap((l) => ['--label', l])])).trim().split('\n').pop() ?? '';
      if (!/^https:\/\/\S+$/.test(url)) throw new Error(`unexpected gh output: ${url}`);
      lines.push(`- ${title}: follow-up filed, ${url}`);
      records.push(writeMarker('round-cap', { key, url }));
    } catch (error) {
      log?.(`review-pr ${input.repoSlug}#${input.prNumber}: follow-up for "${title}" not filed (${error instanceof Error ? error.message : String(error)})`);
      lines.push(`- ${title}: follow-up could not be filed; the next review retries it`);
      // Redacted here: the record is encoded, so the publish-time secret scan cannot see into it.
      records.push(writeMarker('round-cap-pending', { key, title: redactForPublish(title), evidence: redactForPublish(oneLine(f.evidence)) }));
    }
  }
  return [...lines, ...(records.length > 0 ? [''] : []), ...records].join('\n');
}

/** `reviewRoundCap` from the repo's approver policy as checked out (the base branch in CI); undefined when absent or unreadable, so the default applies. */
export async function readRoundCap(repoPath: string): Promise<number | undefined> {
  try {
    const cap = (JSON.parse(await readStateFileNoSymlink(repoPath, 'approver.json')) as { reviewRoundCap?: unknown }).reviewRoundCap;
    return typeof cap === 'number' && Number.isInteger(cap) && cap >= 1 ? cap : undefined;
  } catch {
    return undefined;
  }
}

/** An issue of the repo whose body carries `tag`, searched in any state; undefined when none or the search fails. */
async function existingIssue(repoSlug: string, tag: string, gh: GhRunner): Promise<string | undefined> {
  try {
    const issues = JSON.parse(await gh(['issue', 'list', '--repo', repoSlug, '--state', 'all', '--search', `"${tag}" in:body`, '--json', 'url,body', '--limit', '20'])) as Array<{ url?: string; body?: string }>;
    return issues.find((i) => (i.body ?? '').includes(tag))?.url;
  } catch {
    return undefined;
  }
}
