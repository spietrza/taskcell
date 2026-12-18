import { normalizeMetric, parseJsonlLines } from './stats.js';
import { parseSince } from './skill-stats.js';
import { alignTable } from './table.js';
import type { MetricRecord } from './stats.js';

/** The catalogue and thresholds are fixed: the factory never tunes its own detector at runtime. */
export const RETRO_WINDOW_DEFAULT = '14d';
export const RETRO_EVIDENCE_MAX = 10;
/** Count at or above `threshold * RETRO_BUMP_FACTOR` raises the priority one level. */
export const RETRO_BUMP_FACTOR = 3;

export type RetroPriority = 'P1' | 'P2' | 'P3';

export interface RetroPattern {
  key: string;
  title: string;
  priority: RetroPriority;
  threshold: number;
}

export const RETRO_PATTERNS = {
  'implement-turn-cap': { key: 'implement-turn-cap', title: 'Implementer hit the turn cap', priority: 'P2', threshold: 3 },
  'implement-ended-incomplete': { key: 'implement-ended-incomplete', title: 'Implementer ended without completing', priority: 'P2', threshold: 3 },
  'review-no-verdict': { key: 'review-no-verdict', title: 'Review ended without a verdict', priority: 'P3', threshold: 3 },
  'review-verdict-flip': { key: 'review-verdict-flip', title: 'Review verdict flipped on an unchanged patch', priority: 'P2', threshold: 2 },
  'pr-review-missing': { key: 'pr-review-missing', title: 'PR head has no review', priority: 'P3', threshold: 3 },
} as const satisfies Record<string, RetroPattern>;

export interface RetroEvidence {
  ts: string;
  taskId?: string;
  issue?: number;
  prUrl?: string;
  /** The CI run of the line, only when it is a run of this repo. */
  ciUrl?: string;
}

export interface RetroFinding {
  key: string;
  title: string;
  priority: RetroPriority;
  count: number;
  threshold: number;
  firstSeen: string;
  lastSeen: string;
  evidence: RetroEvidence[];
}

export interface RetroInput {
  metrics: string;
  decisions: string;
  now: Date;
  /** Window such as `14d` or `12h`; default RETRO_WINDOW_DEFAULT. */
  since?: string;
  /** `owner/repo` of the selected checkout: only rows of this repo count. */
  repo: string;
  /** Only rows strictly after this instant count (a refile after a pattern was closed as completed). */
  after?: Date;
  /** Report a pattern at any count, zero included (the evidence of an issue already filed), not only at its threshold. */
  anyCount?: boolean;
}

const EXIT_REASONS: ReadonlySet<string> = new Set(['completed', 'incomplete', 'maxTurns', 'timeout', 'idle', 'error', 'needs_human', 'budget_exceeded']);
const TASK_ID_RE = /^(gh|spec)-[a-z0-9-]+-\d+$/;
export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)$/;
const SHA_RE = /^[0-9a-f]{7,64}$/i;

/** One validated item: a metric line or a decision line, reduced to what the patterns read. */
interface Item {
  ts: string;
  at: number;
  repo?: string;
}
interface MetricItem extends Item {
  rec: MetricRecord;
  prUrl?: string;
  ciUrl?: string;
}
interface DecisionItem extends Item {
  pr: number;
  headSha?: string;
  patchId?: string;
  verdict?: string;
  reviewSha: string | null;
}

/** Evidence plus the timestamp it sorts by, and the unit's earliest qualifying timestamp. */
type Unit = RetroEvidence & { at: number; first: number; firstTs: string };

const exitReasonsOf = (r: MetricRecord): (string | undefined)[] => [r.exitReason, r.firstExitReason, ...(r.exitReasons ?? [])];
const bump = (p: RetroPriority): RetroPriority => (p === 'P3' ? 'P2' : 'P1');

const validExit = (v: unknown): boolean => v === undefined || (typeof v === 'string' && EXIT_REASONS.has(v));

/** True unless `taskId` is a GitHub task id of another repo (`gh-<owner>-<repo>-<n>`, as the GitHub runner builds it). */
const taskOfRepo = (taskId: string, repo: string): boolean =>
  !taskId.startsWith('gh-') || taskId.slice(0, taskId.lastIndexOf('-')) === `gh-${repo.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase()}`;

function metricItems(text: string, now: number, windowMs: number, repo: string, after: number): MetricItem[] {
  const ciRe = new RegExp(`^https://github\\.com/${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/actions/runs/\\d+$`, 'i');
  const out: MetricItem[] = [];
  for (const raw of parseJsonlLines(text)) {
    // The task id first: nothing else of a line with a bad or foreign id is read.
    if (typeof raw.taskId !== 'string' || !TASK_ID_RE.test(raw.taskId) || !taskOfRepo(raw.taskId, repo)) continue;
    // Validate the raw fields: parseMetrics drops a field of the wrong type, which would let a bad line through.
    if (!validExit(raw.exitReason) || !validExit(raw.firstExitReason)) continue;
    if (raw.exitReasons !== undefined && (!Array.isArray(raw.exitReasons) || !raw.exitReasons.every((r) => typeof r === 'string' && EXIT_REASONS.has(r)))) continue;
    const m = raw.prUrl === undefined ? undefined : typeof raw.prUrl === 'string' ? PR_URL_RE.exec(raw.prUrl) : null;
    if (m === null) continue;
    const rec = normalizeMetric(raw);
    if (rec === undefined || rec.ts === undefined) continue;
    const at = Date.parse(rec.ts);
    if (!Number.isFinite(at) || at < now - windowMs || at > now || at <= after) continue;
    out.push({ ts: new Date(at).toISOString(), at, rec, ...(m ? { repo: m[1]!, prUrl: m[0] } : {}), ...(rec.ciUrl !== undefined && ciRe.test(rec.ciUrl) ? { ciUrl: rec.ciUrl } : {}) });
  }
  return out;
}

function decisionItems(text: string, now: number, windowMs: number, after: number): DecisionItem[] {
  const out: DecisionItem[] = [];
  for (const d of parseJsonlLines(text)) {
    const at = typeof d.timestamp === 'string' ? Date.parse(d.timestamp) : NaN;
    const review = d.review as { verdict?: unknown; sha?: unknown } | null | undefined;
    if (!Number.isFinite(at) || at < now - windowMs || at > now || at <= after) continue;
    if (!Number.isInteger(d.prNumber) || (d.prNumber as number) < 1) continue;
    if (typeof d.repo !== 'string' || !REPO_RE.test(d.repo)) continue;
    if (review === null || typeof review !== 'object' || (review.sha !== null && typeof review.sha !== 'string')) continue;
    const item: DecisionItem = { ts: new Date(at).toISOString(), at, repo: d.repo, pr: d.prNumber as number, reviewSha: review.sha as string | null };
    if (typeof d.headSha === 'string' && SHA_RE.test(d.headSha)) item.headSha = d.headSha;
    if (typeof d.patchId === 'string' && SHA_RE.test(d.patchId)) item.patchId = d.patchId;
    if (review.verdict === 'blocking' || review.verdict === 'clean') item.verdict = review.verdict;
    out.push(item);
  }
  return out;
}

const issueOf = (taskId: string): number => Number(/(\d+)$/.exec(taskId)![1]);

function finding(p: RetroPattern, units: Map<string, Unit>, anyCount = false): RetroFinding | undefined {
  const count = units.size;
  if (!anyCount && count < p.threshold) return undefined;
  // An issue already filed whose occurrences all aged out shows an empty evidence block.
  if (count === 0) return { key: p.key, title: p.title, priority: p.priority, count, threshold: p.threshold, firstSeen: '', lastSeen: '', evidence: [] };
  const sorted = [...units.entries()].sort((a, b) => b[1].at - a[1].at || a[0].localeCompare(b[0]));
  const strip = ({ at: _at, first: _first, firstTs: _firstTs, ...e }: Unit): RetroEvidence => e;
  const earliest = sorted.reduce((a, b) => (b[1].first < a[1].first ? b : a))[1];
  return {
    key: p.key,
    title: p.title,
    priority: count >= p.threshold * RETRO_BUMP_FACTOR ? bump(p.priority) : p.priority,
    count,
    threshold: p.threshold,
    firstSeen: earliest.firstTs,
    lastSeen: sorted[0]![1].ts,
    evidence: sorted.slice(0, RETRO_EVIDENCE_MAX).map(([, e]) => strip(e)),
  };
}

/** Pure: the same input gives byte-identical output. No free text from a record reaches a finding. */
export function detectRetro(input: RetroInput): RetroFinding[] {
  const now = input.now.getTime();
  const windowMs = parseSince(input.since ?? RETRO_WINDOW_DEFAULT);
  if (windowMs === undefined) throw new Error(`retro: bad window '${input.since}'.`);
  const repo = input.repo;
  const after = input.after?.getTime() ?? -Infinity;
  const metrics = metricItems(input.metrics, now, windowMs, repo, after).filter((m) => m.repo === undefined || m.repo === repo);
  const decisions = decisionItems(input.decisions, now, windowMs, after).filter((d) => d.repo === repo);

  // One unit (task or PR) keeps its newest evidence row, so retries and several stage lines count once;
  // its earliest qualifying timestamp is kept apart so a retry never moves firstSeen forward.
  const withFirst = (u: Unit, prev: Unit | undefined): Unit => (prev !== undefined && prev.first < u.first ? { ...u, first: prev.first, firstTs: prev.firstTs } : u);
  const taskUnits = (pick: (r: MetricRecord) => boolean, stage: string): Map<string, Unit> => {
    const units = new Map<string, Unit>();
    for (const m of metrics) {
      if (m.rec.stage !== stage || !pick(m.rec)) continue;
      const prev = units.get(m.rec.taskId);
      const next: Unit = { at: m.at, ts: m.ts, first: m.at, firstTs: m.ts, taskId: m.rec.taskId, issue: issueOf(m.rec.taskId), ...(m.prUrl !== undefined ? { prUrl: m.prUrl } : {}), ...(m.ciUrl !== undefined ? { ciUrl: m.ciUrl } : {}) };
      const newer = prev === undefined || m.at > prev.at || (m.at === prev.at && m.prUrl !== undefined);
      units.set(m.rec.taskId, newer ? withFirst(next, prev) : withFirst(prev!, next));
    }
    return units;
  };
  const prEvidence = (pr: number, items: readonly DecisionItem[], qualifying: readonly DecisionItem[] = items): Unit => {
    const newest = items.reduce((a, b) => (b.at > a.at ? b : a));
    const oldest = qualifying.reduce((a, b) => (b.at < a.at ? b : a));
    return { at: newest.at, ts: newest.ts, first: oldest.at, firstTs: oldest.ts, prUrl: `https://github.com/${repo}/pull/${pr}` };
  };
  const groupBy = (key: (d: DecisionItem) => string | undefined): Map<string, DecisionItem[]> => {
    const g = new Map<string, DecisionItem[]>();
    for (const d of decisions) {
      const k = key(d);
      if (k === undefined) continue;
      const list = g.get(k);
      if (list === undefined) g.set(k, [d]);
      else list.push(d);
    }
    return g;
  };

  const flips = new Map<string, Unit>();
  for (const [k, items] of groupBy((d) => (d.patchId === undefined ? undefined : `${d.pr}|${d.patchId}`))) {
    const verdicts = new Set(items.map((d) => d.verdict));
    if (verdicts.has('blocking') && verdicts.has('clean')) flips.set(k, prEvidence(items[0]!.pr, items, items.filter((d) => d.verdict !== undefined)));
  }
  const missing = new Map<string, Unit>();
  for (const [k, items] of groupBy((d) => (d.headSha === undefined ? undefined : `${d.pr}|${d.headSha}`))) {
    if (items.every((d) => d.reviewSha === null)) missing.set(k, prEvidence(items[0]!.pr, items));
  }
  // A PR with several flipped patches (or unreviewed heads) is one PR.
  const perPr = (m: Map<string, Unit>): Map<string, Unit> => {
    const out = new Map<string, Unit>();
    for (const [k, e] of m) {
      const pr = k.split('|')[0]!;
      const prev = out.get(pr);
      out.set(pr, prev === undefined || e.at > prev.at ? withFirst(e, prev) : withFirst(prev, e));
    }
    return out;
  };

  const turnCap = (r: MetricRecord): boolean => exitReasonsOf(r).includes('maxTurns');
  const P = RETRO_PATTERNS;
  const findings = [
    finding(P['implement-turn-cap'], taskUnits(turnCap, 'implementer'), input.anyCount),
    finding(P['implement-ended-incomplete'], taskUnits((r) => r.exitReason !== undefined && r.exitReason !== 'completed' && r.stoppedBy === undefined, 'implementer'), input.anyCount),
    finding(P['review-no-verdict'], taskUnits((r) => r.stoppedBy === undefined && (r.verdict === 'incomplete' || (r.exitReason !== undefined && r.exitReason !== 'completed')), 'reviewer'), input.anyCount),
    finding(P['review-verdict-flip'], perPr(flips), input.anyCount),
    finding(P['pr-review-missing'], perPr(missing), input.anyCount),
  ].filter((f): f is RetroFinding => f !== undefined);
  return findings.sort((a, b) => a.priority.localeCompare(b.priority) || b.count - a.count || a.key.localeCompare(b.key));
}

export function formatRetro(findings: readonly RetroFinding[]): string {
  const summary = alignTable([
    ['PRIORITY', 'KEY', 'COUNT', 'THRESHOLD', 'FIRST SEEN', 'LAST SEEN', 'TITLE'],
    ...findings.map((f) => [f.priority, f.key, String(f.count), String(f.threshold), f.firstSeen, f.lastSeen, f.title]),
  ]);
  const detail = findings.map((f) =>
    [`\n${f.key} (${f.priority}): ${f.title}`, alignTable(f.evidence.map((e) => ['  ' + e.ts, e.taskId ?? '-', e.issue === undefined ? '-' : `#${e.issue}`, e.prUrl ?? '-']))].join('\n'),
  );
  return [summary, ...detail].join('\n');
}
