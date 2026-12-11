import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { reviewVerdictOf } from '../pipeline/review-verdict.js';
import type { Finding } from '../wire.js';

/** The dataset slice and revision the benchmark is pinned to; the report also records the content hash. */
export const AACR_DATASET = 'Alibaba-Aone/aacr-bench';
export const AACR_VERSION = 'data/v2';
export const AACR_DEFAULT_SAMPLE = 25;
/** A finding within this many lines of an annotated issue's range matches without asking the judge. */
export const LINE_TOLERANCE = 5;
/** Beyond LINE_TOLERANCE, up to this many lines (or no line at all) in the same file is a close call for the judge. */
export const JUDGE_WINDOW = 30;

export interface BenchIssue {
  file: string;
  startLine: number;
  endLine: number;
  text: string;
  /** `right` lines are anchors in the head; `left` lines are in the base. Absent for the per-PR shape. */
  side?: string;
  category?: string;
}

export interface BenchPr {
  id: string;
  repo: string;
  title: string;
  body: string;
  diff: string;
  issues: BenchIssue[];
  /** v2 records carry no diff: it is fetched between these commits. */
  baseSha?: string;
  headSha?: string;
}

/** A reviewer finding plus the file/line it points at, read from its title/evidence (the findings schema has no location field). */
export interface LocatedFinding extends Finding {
  file?: string;
  line?: number;
}

export interface ReviewRun {
  findings: Finding[];
  completed: boolean;
  tokens: number;
  costUsd?: number;
  durationMs: number;
}

export type CloseCallJudge = (finding: LocatedFinding, issue: BenchIssue) => Promise<boolean>;

export interface PrScore {
  prId: string;
  findings: number;
  issues: number;
  /** Base-side (`left`) annotations no head-anchored finding can match: left out of `issues` (the recall denominator). */
  excludedIssues?: number;
  matchedFindings: number;
  matchedIssues: number;
  blocking: number;
  blockingMatched: number;
  completed: boolean;
  tokens: number;
  costUsd?: number;
  durationMs: number;
}

export interface ModelScore {
  model: string;
  prs: number;
  findings: number;
  issues: number;
  excludedIssues: number;
  matchedFindings: number;
  matchedIssues: number;
  precision: number;
  recall: number;
  f1: number;
  blocking: number;
  blockingMatched: number;
  nonBlocking: number;
  nonBlockingMatched: number;
  incomplete: number;
  tokens: number;
  costUsd?: number;
  durationMs: number;
  perPr: PrScore[];
}

export interface BenchReport {
  dataset: string;
  version: string;
  datasetHash: string;
  sampleSize: number;
  /** Sampled PRs dropped before review (e.g. diff fetch failed), with the reason. */
  skipped?: SkippedPr[];
  models: ModelScore[];
}

export interface SkippedPr {
  prId: string;
  reason: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined;
  return n !== undefined && Number.isFinite(n) ? n : undefined;
};

function parseIssue(raw: unknown): BenchIssue | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const file = str(r.path) ?? str(r.file) ?? str(r.file_path);
  const text = str(r.text) ?? str(r.comment) ?? str(r.body) ?? str(r.description) ?? str(r.issue) ?? '';
  if (file === undefined) return undefined;
  const start = num(r.start_line) ?? num(r.line) ?? num(r.new_line) ?? num(r.line_start) ?? 1;
  const end = num(r.end_line) ?? num(r.line_end) ?? start;
  return { file: normalizePath(file), startLine: Math.min(start, end), endLine: Math.max(start, end), text };
}

// GitHub only: the owner/repo captures go into an authenticated `gh api` path.
const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#]|$)/;
/** `owner/name` safe to put in an API path and a cache file name. */
const REPO_RE = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;

/** One v2 record (a single review comment, no diff) joins its PR, keyed by `pr_url`; id = `owner/repo#number`. */
function addFlatRecord(prs: Map<string, BenchPr>, r: Record<string, unknown>): void {
  const m = PR_URL_RE.exec(str(r.pr_url) ?? '');
  const file = str(r.path);
  const from = num(r.from_line);
  if (m === null || file === undefined || from === undefined) return;
  const to = num(r.to_line) ?? from;
  const repo = `${m[1]}/${m[2]}`;
  const id = `${repo}#${m[3]}`;
  let pr = prs.get(id);
  if (pr === undefined) {
    // v2 naming is inverted: pr_source_commit is the PR base, pr_target_commit the reviewed PR commit
    // (checked against the GitHub API for elastic/elasticsearch#127697 and ClickHouse/ClickHouse#80597).
    const baseSha = str(r.pr_source_commit);
    const headSha = str(r.pr_target_commit);
    pr = { id, repo, title: '', body: '', diff: '', issues: [], ...(baseSha !== undefined ? { baseSha } : {}), ...(headSha !== undefined ? { headSha } : {}) };
    prs.set(id, pr);
  }
  const side = str(r.side);
  const category = str(r.category);
  pr.issues.push({
    file: normalizePath(file),
    startLine: Math.min(from, to),
    endLine: Math.max(from, to),
    text: str(r.note) ?? '',
    ...(side !== undefined ? { side } : {}),
    ...(category !== undefined ? { category } : {}),
  });
}

/**
 * Read AACR-Bench records (a JSON array or JSONL). Field names are matched tolerantly
 * (`diff`|`patch`, `issues`|`comments`|`annotations`) because the schema is read from the dataset, not owned here.
 * A per-PR record without a diff or without any parseable issue is dropped. The real v2 shape is flat (one
 * record per review comment, no diff): those are grouped by `pr_url` and their diff is fetched later.
 */
export function parseAacrDataset(text: string): BenchPr[] {
  const trimmed = text.trim();
  const records: unknown[] = trimmed.startsWith('[')
    ? (JSON.parse(trimmed) as unknown[])
    : trimmed.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as unknown);
  const prs: BenchPr[] = [];
  const flat = new Map<string, BenchPr>();
  for (const rec of records) {
    if (typeof rec !== 'object' || rec === null) continue;
    const r = rec as Record<string, unknown>;
    if (str(r.pr_url) !== undefined && ![r.issues, r.comments, r.annotations].some(Array.isArray)) {
      addFlatRecord(flat, r);
      continue;
    }
    const diff = str(r.diff) ?? str(r.patch);
    const rawIssues = [r.issues, r.comments, r.annotations].find(Array.isArray) as unknown[] | undefined;
    const issues = (rawIssues ?? []).map(parseIssue).filter((i): i is BenchIssue => i !== undefined);
    if (diff === undefined || issues.length === 0) continue;
    const repo = str(r.repo) ?? str(r.repository) ?? 'unknown/unknown';
    const number = num(r.pr_number) ?? num(r.number) ?? num(r.id);
    prs.push({
      id: str(r.instance_id) ?? str(r.id) ?? `${repo}#${number ?? prs.length}`,
      repo,
      title: str(r.title) ?? str(r.pr_title) ?? '',
      body: str(r.body) ?? str(r.description) ?? '',
      diff,
      issues,
    });
  }
  return [...prs, ...flat.values()];
}

/** Hash of the fetched dataset bytes: the report's proof of which corpus the numbers came from. */
export function datasetHash(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

/** Deterministic sample of `n` PRs: ordered by a hash of the id so the same dataset and n pick the same PRs. */
export function samplePrs(prs: BenchPr[], n: number): BenchPr[] {
  return prs
    .map((pr) => ({ pr, key: createHash('sha256').update(pr.id).digest('hex') }))
    .sort((a, b) => a.key.localeCompare(b.key))
    .slice(0, Math.max(0, n))
    .map((x) => x.pr);
}

function normalizePath(p: string): string {
  return p.trim().replace(/^[ab]\//, '').replace(/^\.\//, '');
}

/** Same file when equal, or one path is a `/`-boundary suffix of the other (the reviewer may cite a short path). */
export function samePath(a: string, b: string): boolean {
  const x = normalizePath(a);
  const y = normalizePath(b);
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

const LOCATION_RE = /([\w@.\-/]+\.[A-Za-z][\w]*):(\d+)(?:\s*[-–]\s*(\d+))?/;

/** Pull `path/to/file.ext:42` (or `:42-50`) out of a finding's evidence/title; absent when it cites none. */
export function locateFinding(f: Finding): LocatedFinding {
  const m = LOCATION_RE.exec(f.evidence) ?? LOCATION_RE.exec(f.title);
  if (m?.[1] === undefined || m[2] === undefined) return f;
  return { ...f, file: normalizePath(m[1]), line: Number(m[2]) };
}

export type MatchKind = 'match' | 'close' | 'none';

/** Distance in lines from `line` to the issue's range (0 inside it). */
const lineDistance = (line: number, issue: BenchIssue): number =>
  line < issue.startLine ? issue.startLine - line : line > issue.endLine ? line - issue.endLine : 0;

/**
 * `match`: same file and within LINE_TOLERANCE lines. `close`: same file but farther away (up to
 * JUDGE_WINDOW) or with no line cited — the judge decides. `none`: other file, or no file cited.
 */
export function classifyMatch(f: LocatedFinding, issue: BenchIssue): MatchKind {
  // Findings point into the head; a base-side (`left`) annotation is not a head anchor.
  if (issue.side === 'left') return 'none';
  if (f.file === undefined || !samePath(f.file, issue.file)) return 'none';
  if (f.line === undefined) return 'close';
  const d = lineDistance(f.line, issue);
  return d <= LINE_TOLERANCE ? 'match' : d <= JUDGE_WINDOW ? 'close' : 'none';
}

/**
 * Greedy one-to-one matching of findings to annotated issues: clear location matches first, then
 * close calls via `judge` (when given). Returns the matched index pairs.
 */
export async function matchFindings(
  findings: Finding[],
  issues: BenchIssue[],
  judge?: CloseCallJudge,
): Promise<Array<{ finding: number; issue: number }>> {
  const located = findings.map(locateFinding);
  const pairs: Array<{ finding: number; issue: number }> = [];
  const usedF = new Set<number>();
  const usedI = new Set<number>();
  for (const pass of ['match', 'close'] as const) {
    if (pass === 'close' && judge === undefined) break;
    for (const [fi, f] of located.entries()) {
      if (usedF.has(fi)) continue;
      for (const [ii, issue] of issues.entries()) {
        if (usedI.has(ii) || classifyMatch(f, issue) !== pass) continue;
        if (pass === 'close' && !(await judge!(f, issue))) continue;
        pairs.push({ finding: fi, issue: ii });
        usedF.add(fi);
        usedI.add(ii);
        break;
      }
    }
  }
  return pairs;
}

const isBlocking = (f: Finding): boolean => f.severity === 'high' || f.severity === 'critical';

/** Score one reviewer reply against one PR's annotated issues. */
export async function scorePr(pr: BenchPr, run: ReviewRun, judge?: CloseCallJudge): Promise<PrScore> {
  const scorable = pr.issues.filter((i) => i.side !== 'left');
  const pairs = await matchFindings(run.findings, scorable, judge);
  const matched = new Set(pairs.map((p) => p.finding));
  const excluded = pr.issues.length - scorable.length;
  return {
    prId: pr.id,
    findings: run.findings.length,
    issues: scorable.length,
    ...(excluded > 0 ? { excludedIssues: excluded } : {}),
    matchedFindings: pairs.length,
    matchedIssues: pairs.length,
    blocking: run.findings.filter(isBlocking).length,
    blockingMatched: run.findings.filter((f, i) => isBlocking(f) && matched.has(i)).length,
    completed: run.completed,
    tokens: run.tokens,
    ...(run.costUsd !== undefined ? { costUsd: run.costUsd } : {}),
    durationMs: run.durationMs,
  };
}

/** Findings from a raw reviewer reply (`[]` when it carries no parseable `<findings>` block). */
export function findingsOfReply(text: string): Finding[] {
  return reviewVerdictOf(text).findings;
}

const ratio = (n: number, d: number): number => (d === 0 ? 0 : n / d);

/** Micro-averaged precision/recall/F1 over all of a model's PRs, plus the blocking split and usage totals. */
export function aggregateScores(model: string, perPr: PrScore[]): ModelScore {
  const sum = (pick: (s: PrScore) => number): number => perPr.reduce((a, s) => a + pick(s), 0);
  const findings = sum((s) => s.findings);
  const matchedFindings = sum((s) => s.matchedFindings);
  const issues = sum((s) => s.issues);
  const matchedIssues = sum((s) => s.matchedIssues);
  const precision = ratio(matchedFindings, findings);
  const recall = ratio(matchedIssues, issues);
  const blocking = sum((s) => s.blocking);
  const blockingMatched = sum((s) => s.blockingMatched);
  const priced = perPr.filter((s) => s.costUsd !== undefined);
  return {
    model,
    prs: perPr.length,
    findings,
    issues,
    excludedIssues: sum((s) => s.excludedIssues ?? 0),
    matchedFindings,
    matchedIssues,
    precision,
    recall,
    f1: precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall),
    blocking,
    blockingMatched,
    nonBlocking: findings - blocking,
    nonBlockingMatched: matchedFindings - blockingMatched,
    incomplete: perPr.filter((s) => !s.completed).length,
    tokens: sum((s) => s.tokens),
    ...(priced.length > 0 ? { costUsd: priced.reduce((a, s) => a + (s.costUsd ?? 0), 0) } : {}),
    durationMs: sum((s) => s.durationMs),
    perPr,
  };
}

export interface RunBenchOptions {
  prs: BenchPr[];
  models: string[];
  review: (model: string, pr: BenchPr) => Promise<ReviewRun>;
  judge?: CloseCallJudge;
  log?: (line: string) => void;
}

/** Run every model over every PR (sequentially: a subscription's usage window is the constraint) and score it. */
export async function runReviewerBench(opts: RunBenchOptions): Promise<ModelScore[]> {
  const scores: ModelScore[] = [];
  for (const model of opts.models) {
    const perPr: PrScore[] = [];
    for (const [i, pr] of opts.prs.entries()) {
      opts.log?.(`reviewer-bench ${model} ${i + 1}/${opts.prs.length}: ${pr.id}`);
      perPr.push(await scorePr(pr, await opts.review(model, pr), opts.judge));
    }
    scores.push(aggregateScores(model, perPr));
  }
  return scores;
}

export interface DiffDeps {
  /** Unified diff of `baseSha...headSha` in `repo` (`owner/name`). */
  fetchDiff: (repo: string, baseSha: string, headSha: string) => Promise<string>;
  cacheDir: string;
}

const SHA_RE = /^[0-9a-f]{7,64}$/i;

/** `diff --git <a> <b>`: each path is C-quoted or bare, and bare paths may contain spaces. */
const DIFF_HEADER_RE = /^diff --git (?:"(?:[^"\\]|\\.)+"|\S.*) (?:"(?:[^"\\]|\\.)+"|\S.*)$/;
/** Extended header lines, captured as `[kind, value]` so paired lines can be matched up. */
const META_RE = /^((?:old|new|deleted file|new file) mode|(?:dis)?similarity index|(?:rename|copy) (?:from|to)) (.+)$/;
const MODE_RE = /^\d{6}$/;
const PERCENT_RE = /^\d{1,3}%$/;
const INDEX_RE = /^index [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?$/;
const HUNK_RE = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const BINARY_RE = /^Binary files .+ differ$/;
const BINARY_BLOCK_RE = /^(?:literal|delta) \d+$/;
/** A base85 data line: a length char (A-Z = 1..26 bytes, a-z = 27..52) and then the encoded bytes. */
const BASE85_RE = /^[A-Za-z][0-9A-Za-z!#$%&()*+;<=>?@^_`{|}~-]+$/;

/** Whether `line` is a base85 line whose payload length matches its length char. */
function isBase85Line(line: string): boolean {
  if (!BASE85_RE.test(line)) return false;
  const c = line.charCodeAt(0);
  const bytes = c <= 90 ? c - 64 : c - 96 + 26;
  return line.length - 1 === Math.ceil(bytes / 4) * 5;
}

/**
 * Index just past a complete `GIT binary patch` payload that starts at line `i`, or -1. The payload is a forward block
 * and an optional reverse block, each a `literal`/`delta` line, one or more base85 lines and a blank line.
 */
function binaryPatchEnd(lines: string[], i: number): number {
  for (let block = 0; block < 2; block++) {
    if (!BINARY_BLOCK_RE.test(lines[i] ?? '')) return block === 0 ? -1 : i;
    const start = ++i;
    while (i < lines.length && isBase85Line(lines[i]!)) i++;
    if (i === start || lines[i] !== '') return -1;
    i++;
  }
  return i;
}

/**
 * Whether extended header lines `meta` (kind → value) are complete: `old mode`/`new mode`, `rename from`/`rename to`
 * and `copy from`/`copy to` come in pairs, a similarity index comes with a rename or copy, and modes and percentages are
 * well formed. A `headerOnly` section has nothing after its header, so the header itself must say what changed.
 */
function metaComplete(meta: Map<string, string>, headerOnly: boolean): boolean {
  for (const [kind, value] of meta) {
    if (kind.endsWith(' mode') && !MODE_RE.test(value)) return false;
    if (kind.endsWith(' index') && !PERCENT_RE.test(value)) return false;
  }
  for (const [a, b] of [['old mode', 'new mode'], ['rename from', 'rename to'], ['copy from', 'copy to']] as const) {
    if (meta.has(a) !== meta.has(b)) return false;
  }
  const moved = meta.has('rename from') || meta.has('copy from');
  if (meta.has('similarity index') && !moved) return false;
  if (meta.has('new file mode') && meta.has('deleted file mode')) return false;
  if (!headerOnly) return true;
  return moved || meta.has('old mode') || meta.has('new file mode') || meta.has('deleted file mode');
}

/** The only backslash line git writes inside a hunk. */
const NO_EOL = '\\ No newline at end of file';

/**
 * Whether `text` is a well-formed git diff: one or more `diff --git` sections, each of extended header lines and then
 * a `Binary files` line, a `GIT binary patch`, or `---`/`+++` and hunks whose line counts match their headers.
 * HTML error pages, truncated downloads and a plausible prefix followed by anything else are all rejected.
 */
function isUnifiedDiff(text: string): boolean {
  if (!text.endsWith('\n')) return false; // git ends every diff line with a newline; without one the download was cut
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 0) return false;
  let i = 0;
  while (i < lines.length) {
    if (!DIFF_HEADER_RE.test(lines[i]!)) return false;
    i++;
    const meta = new Map<string, string>();
    for (; i < lines.length; i++) {
      const m = META_RE.exec(lines[i]!);
      if (m === null) {
        if (!INDEX_RE.test(lines[i]!)) break;
      } else {
        if (meta.has(m[1]!)) return false;
        meta.set(m[1]!, m[2]!);
      }
    }
    const line = lines[i];
    // A header-only section (mode change, pure rename, empty new file) needs complete metadata saying what changed.
    const headerOnly = line === undefined || line.startsWith('diff --git ');
    if (!metaComplete(meta, headerOnly)) return false;
    if (headerOnly) continue;
    if (BINARY_RE.test(line)) {
      i++;
      continue;
    }
    if (line === 'GIT binary patch') {
      i = binaryPatchEnd(lines, i + 1);
      if (i < 0) return false;
      continue;
    }
    if (!line.startsWith('--- ') || !lines[i + 1]?.startsWith('+++ ')) return false;
    i += 2;
    let hunks = 0;
    let oldEof = false; // a no-newline marker closed this side's last line: nothing may follow on it in this file
    let newEof = false;
    let last = ''; // the kind of the hunk line a marker annotates
    const mark = (oldLeft: number, newLeft: number): boolean => {
      if (last !== '+') oldEof = true;
      if (last !== '-') newEof = true;
      return (last === '+' || oldLeft === 0) && (last === '-' || newLeft === 0);
    };
    for (let m = HUNK_RE.exec(lines[i] ?? ''); m !== null; m = HUNK_RE.exec(lines[i] ?? '')) {
      hunks++;
      i++;
      let oldLeft = Number(m[1] ?? 1);
      let newLeft = Number(m[2] ?? 1);
      if (oldLeft === 0 && newLeft === 0) return false; // git never writes a hunk with no lines
      let annotated = true; // the marker annotates the hunk line just before it, so none may lead or repeat
      while (oldLeft > 0 || newLeft > 0) {
        const l = lines[i++];
        if (l === undefined) return false;
        if (l === NO_EOL) {
          if (annotated || !mark(oldLeft, newLeft)) return false;
          annotated = true;
          continue;
        }
        annotated = false;
        last = l === '' ? ' ' : l[0]!;
        if ((last !== '+' && oldEof) || (last !== '-' && newEof)) return false;
        if (l === '' || l.startsWith(' ')) {
          oldLeft--;
          newLeft--;
        } else if (l.startsWith('-')) oldLeft--;
        else if (l.startsWith('+')) newLeft--;
        else return false;
        if (oldLeft < 0 || newLeft < 0) return false;
      }
      if (lines[i] === NO_EOL && !annotated) {
        mark(0, 0);
        i++;
      }
    }
    if (hunks === 0) return false;
  }
  return true;
}

/**
 * Fill in `diff` for PRs that have none, from `<cacheDir>/<owner>__<name>__<baseSha>..<headSha>.diff` or else a fetch that is then cached.
 * A PR whose diff cannot be had is skipped with a reason; the run goes on.
 */
export async function withDiffs(prs: BenchPr[], deps: DiffDeps): Promise<{ prs: BenchPr[]; skipped: SkippedPr[] }> {
  const out: BenchPr[] = [];
  const skipped: SkippedPr[] = [];
  for (const pr of prs) {
    if (pr.diff !== '') {
      out.push(pr);
      continue;
    }
    try {
      if (pr.baseSha === undefined || pr.headSha === undefined || !SHA_RE.test(pr.baseSha) || !SHA_RE.test(pr.headSha)) {
        throw new Error('missing or invalid pr_source_commit/pr_target_commit');
      }
      if (!REPO_RE.test(pr.repo)) throw new Error(`invalid repository "${pr.repo}"`);
      // The repo is part of the key: abbreviated SHAs can collide across repositories.
      const file = join(deps.cacheDir, `${pr.repo.replace('/', '__')}__${pr.baseSha}..${pr.headSha}.diff`);
      let diff = await readFile(file, 'utf8').catch(() => '');
      if (!isUnifiedDiff(diff)) {
        diff = await deps.fetchDiff(pr.repo, pr.baseSha, pr.headSha);
        if (diff.trim() === '') throw new Error('empty diff');
        if (!isUnifiedDiff(diff)) throw new Error('response is not a unified diff');
        await mkdir(deps.cacheDir, { recursive: true });
        // Unique temp file in the same directory, then rename: readers never see a partial entry.
        const tmp = join(dirname(file), `.${randomUUID()}.tmp`); // short name: the cache key may already be near NAME_MAX
        try {
          await writeFile(tmp, diff, { flag: 'wx', mode: 0o600 }); // exclusive, owner-only: never follow a planted file
          await rename(tmp, file);
        } catch (e) {
          await rm(tmp, { force: true });
          throw e;
        }
      }
      out.push({ ...pr, diff });
    } catch (e) {
      skipped.push({ prId: pr.id, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { prs: out, skipped };
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

/** Human-readable report: dataset version/hash, then one row per model. */
export function formatBenchReport(report: BenchReport): string {
  const lines = [
    `Reviewer benchmark: ${report.dataset} @ ${report.version}`,
    `Dataset hash: ${report.datasetHash}`,
    `Sample: ${report.sampleSize} PRs`,
    'Dataset is positive-only (expert-verified issues): recall is the primary number; precision is a lower bound, since unmatched findings may be valid issues the annotators did not list.',
    ...(report.skipped ?? []).map((k) => `Skipped ${k.prId}: ${k.reason}`),
    '',
  ];
  for (const m of report.models) {
    lines.push(
      `${m.model}`,
      `  precision ${pct(m.precision)}  recall ${pct(m.recall)}  F1 ${pct(m.f1)}`,
      `  findings ${m.findings} (${m.matchedFindings} matched) vs ${m.issues} annotated issues (${m.matchedIssues} found)${m.excludedIssues > 0 ? `; ${m.excludedIssues} base-side (left) issues excluded from recall` : ''}`,
      `  blocking ${m.blockingMatched}/${m.blocking} matched; non-blocking ${m.nonBlockingMatched}/${m.nonBlocking} matched`,
      `  tokens ${m.tokens}  cost ${m.costUsd !== undefined ? `$${m.costUsd.toFixed(2)}` : 'n/a'}  time ${(m.durationMs / 1000).toFixed(0)}s${m.incomplete > 0 ? `  incomplete reviews ${m.incomplete}` : ''}`,
      '',
    );
  }
  return lines.join('\n').trimEnd();
}
