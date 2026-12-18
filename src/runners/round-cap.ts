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
 * (key -> issue URL, and the finding signature -> key where recorded) and the ones they could not file and no later
 * review filed (retried this round).
 */
export interface RoundCapState {
  round: number;
  filed: Record<string, string>;
  filedSigs: Record<string, string>;
  pending: RoundCapPending[];
}

/** A follow-up an earlier round could not file, under the key it was to be filed with. */
export interface RoundCapPending {
  key: string;
  title: string;
  evidence: string;
}

/** From the PR's earlier factory reviews (see factoryReviews in pr-review.ts): the round and the follow-ups they recorded. */
export function roundCapState(earlierBodies: readonly string[]): RoundCapState {
  const filed: Record<string, string> = {};
  const filedSigs: Record<string, string> = {};
  const pending = new Map<string, RoundCapPending>();
  for (const body of earlierBodies) {
    for (const m of parseMarkers<RoundCapPayload>('round-cap', body)) {
      filed[m.key] ??= m.url;
      if (m.sig !== undefined) filedSigs[m.sig] ??= m.key;
    }
    for (const m of parseMarkers<RoundCapPendingPayload>('round-cap-pending', body)) if (!pending.has(m.key)) pending.set(m.key, { key: m.key, title: m.title, evidence: m.evidence });
  }
  return { round: earlierBodies.length + 1, filed, filedSigs, pending: [...pending.values()].filter((p) => filed[p.key] === undefined) };
}

const normTitle = (title: string): string => title.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Same finding across rounds: its title, case and spacing aside, and which of the round's findings with that title it is
 * (`occurrence`, 0 for the first). Never the evidence, which a later review may reword.
 */
export const roundCapKey = (f: { title: string }, occurrence = 0): string =>
  createHash('sha256').update(`${normTitle(f.title)}${occurrence > 0 ? `#${occurrence}` : ''}`).digest('hex').slice(0, 16);

const oneLine = (s: string): string => stripAllMarkers(s).replace(/\s+/g, ' ').trim();

/** One finding exactly (title and evidence, as a pending record stores them): ties a finding to its own earlier record when same-title ones shift. */
const findingSig = (f: { title: string; evidence: string }): string =>
  createHash('sha256').update(`${normTitle(redactForPublish(oneLine(f.title)))}\0${redactForPublish(oneLine(f.evidence))}`).digest('hex').slice(0, 16);

/**
 * File a follow-up issue (`needs triage`, `P3`, never `ready for agent`) per downgraded finding not filed in an earlier
 * round, and return the review note: that the cap applied and the follow-ups, with a hidden record per issue, or a pending
 * record (retried by later rounds, see roundCapState) per issue that could not be filed; `unfiled` counts those.
 * `capped` are this round's distinct findings; `pending` the earlier unfiled ones, skipped when a capped one has their key.
 * A capped finding takes the key of the earlier record (filed, by `filedSigs`, or pending) with its exact title and evidence,
 * or one of its `aliases` (the wordings earlier reviews recorded it under); otherwise its title and occurrence among the rest,
 * so reworded evidence keeps the key. When more follow-ups of that title are on file than findings left to match them, which
 * one it is cannot be told: it gets a key of its own rather than a sibling's issue. `authors` are the identities the
 * factory files issues as (default `github-actions`).
 */
export async function fileRoundCapFollowUps(
  input: { repoSlug: string; prNumber: number; prUrl: string; round: number; cap: number; capped: ReadonlyArray<{ title: string; evidence: string; aliases?: ReadonlyArray<{ title: string; evidence: string }> }>; pending?: readonly RoundCapPending[]; filed: Readonly<Record<string, string>>; filedSigs?: Readonly<Record<string, string>>; authors?: readonly string[]; publish: boolean },
  gh: GhRunner,
  log?: (line: string) => void,
): Promise<{ note: string; unfiled: number }> {
  const lines = [`_Review round ${input.round}: past the round cap of ${input.cap}, only security findings, regressions and failing CI block. Other findings are non-blocking follow-ups._`];
  const records: string[] = [];
  const known = new Map<string, string>([...Object.entries(input.filedSigs ?? {}), ...(input.pending ?? []).map((p): [string, string] => [findingSig(p), p.key])]);
  const taken = new Set<string>();
  const bySig = input.capped.map((f) => {
    const key = [f, ...(f.aliases ?? [])].map((a) => known.get(findingSig(a))).find((k) => k !== undefined && !taken.has(k));
    if (key !== undefined) taken.add(key);
    return key;
  });
  // Per title: earlier keys (filed or pending) no signature claimed, against this round's findings left to take them.
  const recordedKeys = new Set([...Object.keys(input.filed), ...(input.pending ?? []).map((p) => p.key)]);
  const openOf = (f: { title: string }): number => Array.from({ length: recordedKeys.size + 1 }, (_, n) => roundCapKey(f, n)).filter((k) => recordedKeys.has(k) && !taken.has(k)).length;
  const missing = (f: { title: string }): number => input.capped.filter((g, i) => bySig[i] === undefined && normTitle(g.title) === normTitle(f.title)).length;
  const ambiguous = new Set(input.capped.filter((f) => openOf(f) > missing(f)).map((f) => normTitle(f.title)));
  const occurrences = new Map<string, number>();
  const keyed = input.capped.map((f, i) => {
    let key = bySig[i];
    if (key === undefined) {
      let n = occurrences.get(normTitle(f.title)) ?? 0;
      while (taken.has(roundCapKey(f, n)) || (ambiguous.has(normTitle(f.title)) && recordedKeys.has(roundCapKey(f, n)))) n += 1;
      occurrences.set(normTitle(f.title), n + 1);
      key = roundCapKey(f, n);
      taken.add(key);
    }
    return { ...f, key };
  });
  let labelled = false;
  let unfiled = 0;
  for (const { key, ...f } of [...keyed, ...(input.pending ?? []).filter((p) => !keyed.some((k) => k.key === p.key))]) {
    const title = oneLine(f.title);
    const existing = input.filed[key];
    if (existing !== undefined) {
      lines.push(`- ${title}: follow-up already filed, ${existing}`);
      records.push(...sigRecords(key, existing, f));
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
      const found = await existingIssue(input.repoSlug, tag, input.authors ?? ['github-actions'], gh);
      if (found !== undefined) {
        lines.push(`- ${title}: follow-up already filed, ${found}`);
        records.push(...sigRecords(key, found, f));
        continue;
      }
      const body = [`Follow-up from the review of ${input.prUrl} (PR #${input.prNumber}), round ${input.round}: a finding past the review round cap, so it did not block the merge.`, '', `**${title}**`, '', oneLine(f.evidence), '', tag].join('\n');
      const url = (await gh(['issue', 'create', '--repo', input.repoSlug, '--title', redactForPublish(title), '--body', redactForPublish(body), ...ROUND_CAP_LABELS.flatMap((l) => ['--label', l])])).trim().split('\n').pop() ?? '';
      if (!/^https:\/\/\S+$/.test(url)) throw new Error(`unexpected gh output: ${url}`);
      lines.push(`- ${title}: follow-up filed, ${url}`);
      records.push(...sigRecords(key, url, f));
    } catch (error) {
      log?.(`review-pr ${input.repoSlug}#${input.prNumber}: follow-up for "${title}" not filed (${error instanceof Error ? error.message : String(error)})`);
      unfiled += 1;
      lines.push(`- ${title}: follow-up could not be filed; the review blocks until a later review files it`);
      // Redacted here: the record is encoded, so the publish-time secret scan cannot see into it.
      records.push(writeMarker('round-cap-pending', { key, title: redactForPublish(title), evidence: redactForPublish(oneLine(f.evidence)) }));
    }
  }
  return { note: [...lines, ...(records.length > 0 ? [''] : []), ...records].join('\n'), unfiled };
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

/** One record per wording of the finding (itself and its aliases), so a later round finds the issue by any of them. */
const sigRecords = (key: string, url: string, f: { title: string; evidence: string; aliases?: ReadonlyArray<{ title: string; evidence: string }> }): string[] =>
  [...new Set([f, ...(f.aliases ?? [])].map(findingSig))].map((sig) => writeMarker('round-cap', { key, url, sig }));

/** The logins an issue author may be shown as: an App's `app/<slug>` is `<slug>[bot]`, and GitHub Actions' also its review login. */
const issueAuthorLogins = (login: string): string[] =>
  login.startsWith('app/') ? [`${login.slice(4)}[bot]`, ...(login === 'app/github-actions' ? ['github-actions'] : [])] : [login];

/**
 * An issue of the repo the factory filed for `tag`: its body carries the tag, one of `authors` opened it and it has the
 * follow-up labels (and not `ready for agent`). Searched in any state; undefined when none or the search fails. Anyone can
 * open an issue that quotes the tag: only the factory's own one stands for the follow-up.
 */
async function existingIssue(repoSlug: string, tag: string, authors: readonly string[], gh: GhRunner): Promise<string | undefined> {
  try {
    type Listed = { url?: string; body?: string; author?: { login?: string } | null; labels?: Array<{ name?: string }> | null };
    const issues = JSON.parse(await gh(['issue', 'list', '--repo', repoSlug, '--state', 'all', '--search', `"${tag}" in:body`, '--json', 'url,body,author,labels', '--limit', '20'])) as Listed[];
    const ours = (i: Listed): boolean => {
      const labels = (i.labels ?? []).map((l) => l.name ?? '');
      return issueAuthorLogins(i.author?.login ?? '').some((l) => authors.includes(l)) && ROUND_CAP_LABELS.every((l) => labels.includes(l)) && !labels.includes('ready for agent');
    };
    return issues.find((i) => (i.body ?? '').includes(tag) && ours(i))?.url;
  } catch {
    return undefined;
  }
}
