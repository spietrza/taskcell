// The daily factory digest: what merged, what waits for a human (longest first), what is in revise, what failed and
// what it cost over a window. Pure over the metrics records and the PR lists; `cli/digest.ts` fetches and posts.
import { aggregateMetrics, type MetricRecord } from './stats.js';
import { hasLabel } from './labels.js';
import { GITHUB_REVIEW_LABEL } from '../github-labels.js';

export const DIGEST_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A PR waiting for a human longer than this is listed first, flagged stale. */
export const STALE_PARKED_MS = 12 * 60 * 60 * 1000;
export const DIGEST_TITLE = 'Taskcell factory digest';
/** Marks the pinned issue's body. */
export const DIGEST_MARKER = '<!-- taskcell-digest -->';
/** Labels the pinned issue so a rerun finds it; applying a label needs triage access, so an issue author cannot fake it. */
export const DIGEST_LABEL = 'taskcell:digest';

const REVISING_LABEL = 'taskcell:revising';
const REVISE_REQUEST_LABEL = 'needs revision';

export interface DigestPr {
  number: number;
  title: string;
  url: string;
  labels: string[];
  /** Merged PRs: when. */
  mergedAt?: string;
  /** Open PRs: when the PR was opened; the wait is bounded by it when `parkedAt` is unknown. */
  createdAt?: string;
  /** Open PRs: when the needs-human-review label was applied, when the timeline says. */
  parkedAt?: string;
}

export interface Digest {
  since: string;
  until: string;
  merged: Array<{ number: number; title: string; url: string; mergedAt: string }>;
  parked: Array<{ number: number; title: string; url: string; waitingMs: number; stale: boolean; approximate?: true }>;
  revising: Array<{ number: number; title: string; url: string }>;
  failures: Array<{ taskId: string; stage: string; reason: string; prUrl?: string }>;
  cost: { totalUsd: number; byStage: Array<{ stage: string; usd: number }> };
}

const ms = (iso: string | undefined): number => (iso === undefined ? NaN : Date.parse(iso));

/** The digest of `[now - 24h, now]` from the branch's records, the PRs merged in it and the PRs open now. */
export function buildDigest(records: ReadonlyArray<MetricRecord>, merged: ReadonlyArray<DigestPr>, open: ReadonlyArray<DigestPr>, now: number): Digest {
  const since = now - DIGEST_WINDOW_MS;
  const inWindow = records.filter((r) => ms(r.ts) >= since && ms(r.ts) <= now);
  const report = aggregateMetrics(inWindow);
  const failures: Digest['failures'] = [];
  for (const r of inWindow) {
    if (r.exitReason === undefined || r.exitReason === 'completed') continue;
    const stage = r.stage ?? '(none)';
    failures.push({ taskId: r.taskId, stage, reason: r.stoppedBy === 'provider-limit' ? `${r.exitReason} (provider limit)` : r.exitReason, ...(r.prUrl !== undefined ? { prUrl: r.prUrl } : {}) });
  }
  const parked = open
    .filter((p) => hasLabel(p.labels, GITHUB_REVIEW_LABEL))
    .flatMap((p) => {
      const from = ms(p.parkedAt ?? p.createdAt);
      if (Number.isNaN(from)) return [];
      const waitingMs = Math.max(0, now - from);
      // Without the label time the wait is only an upper bound (since the PR opened), so it is never flagged stale.
      const approximate = p.parkedAt === undefined;
      return [{ number: p.number, title: p.title, url: p.url, waitingMs, stale: !approximate && waitingMs > STALE_PARKED_MS, ...(approximate ? { approximate: true as const } : {}) }];
    })
    // Confirmed stale first, then other confirmed waits, then upper bounds; longest wait first within each.
    .sort((a, b) => Number(b.stale) - Number(a.stale) || Number(a.approximate === true) - Number(b.approximate === true) || b.waitingMs - a.waitingMs);
  return {
    since: new Date(since).toISOString(),
    until: new Date(now).toISOString(),
    merged: merged
      .filter((p) => p.mergedAt !== undefined && ms(p.mergedAt) >= since)
      .map((p) => ({ number: p.number, title: p.title, url: p.url, mergedAt: p.mergedAt as string }))
      .sort((a, b) => (a.mergedAt < b.mergedAt ? 1 : -1)),
    parked,
    revising: open.filter((p) => hasLabel(p.labels, REVISING_LABEL) || hasLabel(p.labels, REVISE_REQUEST_LABEL)).map(({ number, title, url }) => ({ number, title, url })),
    failures,
    cost: { totalUsd: report.total.costUsd, byStage: report.byStage.map((b) => ({ stage: b.key, usd: b.costUsd })) },
  };
}

export function formatAge(waitingMs: number): string {
  const h = Math.floor(waitingMs / 3_600_000);
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : h >= 1 ? `${h}h` : `${Math.floor(waitingMs / 60_000)}m`;
}

const usd = (n: number): string => `$${n.toFixed(2)}`;
const pr = (p: { number: number; title: string; url: string }): string => `[#${p.number}](${p.url}) ${p.title}`;

/** The digest as markdown (the issue body and the Slack text). */
export function formatDigest(d: Digest): string {
  const section = (title: string, lines: string[]): string[] => [`### ${title} (${lines.length})`, ...(lines.length > 0 ? lines : ['_none_']), ''];
  return [
    `Last 24 hours, ${d.since} to ${d.until}.`,
    '',
    ...section('Merged', d.merged.map((p) => `- ${pr(p)}`)),
    ...section('Waiting for a human', d.parked.map((p) => `- ${p.stale ? '**STALE** ' : ''}${pr(p)} — waiting ${p.approximate === true ? 'up to ' : ''}${formatAge(p.waitingMs)}${p.approximate === true ? ' (label time unavailable; since the PR opened)' : ''}`)),
    ...section('In revise', d.revising.map((p) => `- ${pr(p)}`)),
    ...section('Failed runs', d.failures.map((f) => `- \`${f.taskId}\` ${f.stage}: ${f.reason}${f.prUrl !== undefined ? ` (${f.prUrl})` : ''}`)),
    `### Cost: ${usd(d.cost.totalUsd)}`,
    ...d.cost.byStage.map((s) => `- ${s.stage}: ${usd(s.usd)}`),
  ].join('\n').trimEnd();
}
