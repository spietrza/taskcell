import { cacheEfficiency } from '../agents/provider.js';
import { alignTable } from './table.js';
import { httpsUrl } from './links.js';
import { DIFFICULTY_LEVELS } from './decision-probe.js';
import { sanitizeSkillIds } from './skills-used.js';
import { medianVerifySteps, sanitizeVerifySteps, type VerifyStepMs } from './verify-steps.js';
import { parseTiming, type StageTiming } from './run-trace.js';

/** One parsed `run_complete` line from .taskcell/runs/metrics.jsonl. */
/** The non-implement run kinds a metric line can carry. */
export type RunKind = 'revise' | 'pr-review';

/** `actual`: a reported cost; `api-estimate`: priced from tokens at API rates; `subscription`: not billed per token. */
export type CostKind = 'actual' | 'api-estimate' | 'subscription';
const COST_KINDS: readonly string[] = ['actual', 'api-estimate', 'subscription'];

export interface MetricRecord extends StageTiming {
  taskId: string;
  /** ISO timestamp of the line; used to join probes to the run they preceded. */
  ts?: string;
  stage?: string;
  model?: string;
  requestedModel?: string;
  exitReason?: string;
  /** Agent calls folded into the stage (resumes/repairs); absent = 1. */
  attempts?: number;
  firstExitReason?: string;
  exitReasons?: string[];
  stoppedBy?: 'provider-limit';
  /** The stage's own provider failed and its fallback ran it (a provider name). */
  primaryFailed?: string;
  /** That failure was a refused credential (a provider name). */
  primaryAuthRefused?: string;
  costUsd: number;
  /** API-price estimate for a run without a reported cost; kept apart from `costUsd`. */
  estCostUsd?: number;
  /** How the line's cost was obtained; absent on older lines. */
  costKind?: CostKind;
  /** Tokens priced at the model's API rates; absent = unknown (no usage, or model not in the price table). */
  apiEquivalentUsd?: number;
  /** Per-model split of a stage folded across models; absent on single-model lines. */
  modelCosts?: Array<{ model?: string; costUsd: number; apiEquivalentUsd?: number }>;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  durationMs: number;
  /** The PR this run delivered to, when known (see run-store.ts's `opts.prUrl`) — the join key for
   * the lead-time rollup (lead-time-github.ts), which needs the PR number, not the taskId. */
  prUrl?: string;
  /** The CI run that wrote the line (an https URL); absent outside CI and on older lines. */
  ciUrl?: string;
  /** Lessons the run loaded (implement/revise runs); absent on records from before the field. */
  lessonsLoaded?: number;
  lessonIds?: string[];
  /** Skills the stage's agent used (parseSkillsUsed); absent on records from before the field. */
  skillsUsed?: string[];
  /** Review verdict, on reviewer/conformance stages only. */
  verdict?: string;
  /** Reviewed PR head sha, on `review-pr` lines. */
  headSha?: string;
  /** The run ended without a push or a delivered change (revise rounds, empty implement runs). */
  noChanges?: true;
  /** `revise` or `pr-review`: the run kind that wrote the line (absent on implement lines). */
  runKind?: RunKind;
  /** `'watch'` when a long-running `taskcell watch` worker wrote the line (not a `--once` CI sweep). */
  trigger?: 'watch';
  /** Provider the stage actually ran on and why its model was picked (model pools); absent on older lines and plain runs. */
  provider?: string;
  pick?: string;
  /** The user-given name of the stored hub credential that funded the stage (never the value). */
  credential?: string;
  /** Review tier the run used (review-tier.ts); absent when tier selection was off. */
  reviewTier?: string;
}

/** Aggregated totals for a group of metric records. */
export interface Bucket {
  entries: number;
  /** Provider-reported cost only. */
  costUsd: number;
  /** Sum of API-price estimates (records without a reported cost); never included in `costUsd`. */
  estCostUsd: number;
  /** How many records carry an estimate. */
  estEntries: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  durationMs: number;
}

/** One `decision_probe` line: the log-only difficulty probe taken before a run. */
export interface ProbeRecord {
  taskId: string;
  ts: string;
  completesFirstTry: number;
  difficulty: number;
  specClear: number;
}

/** Probe predictions bucketed by predicted difficulty level, joined to what the implementer did. */
export interface ProbeBucket {
  level: string;
  runs: number;
  /** Implementer stages that needed a repair/resume or did not complete. */
  repaired: number;
  /** Mean predicted probability of a clean first attempt. */
  predictedFirstTry: number;
  /** Observed share of clean first attempts (1 - repaired/runs). */
  observedFirstTry: number;
}

/** Per-model cost side by side: what was reported vs. the tokens at API prices. */
export interface CostModelRow {
  model: string;
  runs: number;
  /** Sum of reported costs (`actual`). */
  actualUsd: number;
  /** Sum of API-equivalent costs over the runs that have one; null when none has (unknown, not 0). */
  apiEquivalentUsd: number | null;
  /** Runs with no API-equivalent (model not in the price table, or no usage): unknown, not $0. */
  unknownRuns: number;
}

export interface StatsReport {
  costByModel?: CostModelRow[];
  byTask: Array<{ key: string } & Bucket>;
  byStage: Array<{ key: string } & Bucket>;
  /** Keyed by the model actually served (see modelKey), so a model swap can be priced against its predecessor. */
  byModel: Array<{ key: string } & Bucket>;
  /** Present only when runs carry a review tier: cost per tier, to weigh the tiers against post-merge fixes. */
  byTier?: Array<{ key: string } & Bucket>;
  /** Present with `byTier`: one row per tiered run (`taskId @ ts`, shared by the run's stages) and its tier. */
  byRunTier?: Array<{ key: string; tier: string } & Bucket>;
  /** Present only when records carry an exit reason: runs per stage × exit reason, so an idle stop and a stage timeout stay apart. */
  byExitReason?: Array<{ stage: string; exitReason: string; runs: number }>;
  total: Bucket;
  /** Present only when decision_probe lines exist: predicted vs observed, per difficulty level. */
  probes?: ProbeBucket[];
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Parse JSONL text into objects, tolerating blank lines and malformed JSON. `onSkip` gets each non-blank line that is not a JSON object. */
export function parseJsonlLines(text: string, onSkip?: (line: string) => void): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        onSkip?.(trimmed);
        continue;
      }
      lines.push(parsed as Record<string, unknown>);
    } catch {
      onSkip?.(trimmed);
    }
  }
  return lines;
}

/**
 * Whether a metric line carries a reported cost. A line stamped `costUnknown`, or an older unstamped
 * line with `costUsd: 0` and no `costKind`, does not; only such a line may carry an estimate.
 */
export function costReported(line: Record<string, unknown>): boolean {
  return (
    line.costUnknown !== true &&
    typeof line.costUsd === 'number' &&
    Number.isFinite(line.costUsd) &&
    !(line.costUsd === 0 && line.costKind === undefined)
  );
}

/** Parse metrics.jsonl text into records, tolerating blank and malformed lines. Keeps run_complete. */
export function parseMetrics(text: string): MetricRecord[] {
  return parseJsonlLines(text).map(normalizeMetric).filter((r): r is MetricRecord => r !== undefined);
}

// Branch data is untrusted: a provider name is a short identifier, nothing else reaches the UI.
const PROVIDER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

/** One well-formed `modelCosts` entry, or none. */
function modelCostOf(e: unknown): NonNullable<MetricRecord['modelCosts']> {
  if (typeof e !== 'object' || e === null) return [];
  const { model, costUsd, apiEquivalentUsd: api } = e as Record<string, unknown>;
  const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  if (!amount(costUsd) || (model !== undefined && typeof model !== 'string') || (api !== undefined && !amount(api))) return [];
  return [{
    ...(typeof model === 'string' ? { model } : {}),
    costUsd,
    ...(api !== undefined ? { apiEquivalentUsd: api } : {}),
  }];
}

/** A well-formed per-model split; none (the top-level amounts stand) when it is empty or any entry is malformed. */
function modelCostsOf(v: unknown): Pick<MetricRecord, 'modelCosts'> {
  if (!Array.isArray(v) || v.length === 0) return {};
  const modelCosts = v.flatMap(modelCostOf);
  return modelCosts.length === v.length ? { modelCosts } : {};
}

/** One parsed metrics line as a MetricRecord; undefined unless it is a `run_complete` line with a task id. */
export function normalizeMetric(parsed: Record<string, unknown>): MetricRecord | undefined {
  if (parsed.evt !== 'run_complete' || typeof parsed.taskId !== 'string') return undefined;
  return {
    taskId: parsed.taskId,
    ...(typeof parsed.ts === 'string' ? { ts: parsed.ts } : {}),
    ...(typeof parsed.stage === 'string' ? { stage: parsed.stage } : {}),
    ...(typeof parsed.model === 'string' ? { model: parsed.model } : {}),
    ...(typeof parsed.requestedModel === 'string' ? { requestedModel: parsed.requestedModel } : {}),
    ...(typeof parsed.exitReason === 'string' ? { exitReason: parsed.exitReason } : {}),
    ...(typeof parsed.attempts === 'number' ? { attempts: parsed.attempts } : {}),
    ...(typeof parsed.firstExitReason === 'string' ? { firstExitReason: parsed.firstExitReason } : {}),
    ...(Array.isArray(parsed.exitReasons) ? { exitReasons: parsed.exitReasons.filter((r: unknown): r is string => typeof r === 'string') } : {}),
    ...(parsed.stoppedBy === 'provider-limit' ? { stoppedBy: parsed.stoppedBy } : {}),
    ...(typeof parsed.primaryFailed === 'string' && PROVIDER_NAME_RE.test(parsed.primaryFailed) ? { primaryFailed: parsed.primaryFailed } : {}),
    ...(typeof parsed.primaryAuthRefused === 'string' && PROVIDER_NAME_RE.test(parsed.primaryAuthRefused) ? { primaryAuthRefused: parsed.primaryAuthRefused } : {}),
    ...(typeof parsed.prUrl === 'string' ? { prUrl: parsed.prUrl } : {}),
    ...(typeof parsed.ciUrl === 'string' && parsed.ciUrl.startsWith('https://') && httpsUrl(parsed.ciUrl) !== undefined ? { ciUrl: parsed.ciUrl } : {}),
    ...(typeof parsed.lessonsLoaded === 'number' ? { lessonsLoaded: parsed.lessonsLoaded } : {}),
    ...(Array.isArray(parsed.lessonIds) ? { lessonIds: parsed.lessonIds.filter((x): x is string => typeof x === 'string') } : {}),
    ...(Array.isArray(parsed.skillsUsed) ? { skillsUsed: sanitizeSkillIds(parsed.skillsUsed) } : {}),
    ...(typeof parsed.verdict === 'string' ? { verdict: parsed.verdict } : {}),
    ...(typeof parsed.headSha === 'string' && /^[0-9a-f]{7,64}$/i.test(parsed.headSha) ? { headSha: parsed.headSha } : {}),
    ...(parsed.noChanges === true ? { noChanges: true as const } : {}),
    ...(parsed.runKind === 'revise' || parsed.runKind === 'pr-review' ? { runKind: parsed.runKind } : {}),
    ...(parsed.trigger === 'watch' ? { trigger: 'watch' as const } : {}),
    ...(typeof parsed.provider === 'string' ? { provider: parsed.provider } : {}),
    ...(typeof parsed.pick === 'string' ? { pick: parsed.pick } : {}),
    ...(typeof parsed.credential === 'string' ? { credential: parsed.credential } : {}),
    ...(typeof parsed.reviewTier === 'string' ? { reviewTier: parsed.reviewTier } : {}),
    costUsd: num(parsed.costUsd),
    ...(typeof parsed.estCostUsd === 'number' && Number.isFinite(parsed.estCostUsd) && parsed.estCostUsd >= 0 && !costReported(parsed) ? { estCostUsd: parsed.estCostUsd } : {}),
    ...(typeof parsed.costKind === 'string' && COST_KINDS.includes(parsed.costKind) ? { costKind: parsed.costKind as CostKind } : {}),
    ...(typeof parsed.apiEquivalentUsd === 'number' && Number.isFinite(parsed.apiEquivalentUsd) && parsed.apiEquivalentUsd >= 0 ? { apiEquivalentUsd: parsed.apiEquivalentUsd } : {}),
    ...modelCostsOf(parsed.modelCosts),
    inputTokens: num(parsed.inputTokens),
    outputTokens: num(parsed.outputTokens),
    cacheReadInputTokens: num(parsed.cacheReadInputTokens),
    durationMs: num(parsed.durationMs),
    ...parseTiming(parsed),
  };
}

/** Parse `decision_probe` lines (see persistDecisionProbe); malformed lines are skipped. */
export function parseProbes(text: string): ProbeRecord[] {
  const probes: ProbeRecord[] = [];
  for (const parsed of parseJsonlLines(text)) {
    if (parsed.evt !== 'decision_probe' || typeof parsed.taskId !== 'string' || typeof parsed.ts !== 'string') continue;
    if (typeof parsed.completesFirstTry !== 'number' || typeof parsed.difficulty !== 'number' || typeof parsed.specClear !== 'number') continue;
    probes.push({ taskId: parsed.taskId, ts: parsed.ts, completesFirstTry: parsed.completesFirstTry, difficulty: parsed.difficulty, specClear: parsed.specClear });
  }
  return probes;
}

/**
 * Join each probe to the implementer record of THE RUN IT PRECEDED — the first implementer line for
 * that task at or after the probe's timestamp and before the task's next probe — and bucket by the
 * rounded difficulty level (x.5 rounds up). "Repaired" = the stage needed more than one attempt or did
 * not end completed, i.e. the outcome the probe is supposed to predict. A probe whose run never
 * produced an implementer record (cancelled, threw before the pipeline) is dropped, and a re-run task
 * contributes one pair per run instead of N probes against its last outcome.
 */
export function probeReport(records: ReadonlyArray<MetricRecord>, probes: ReadonlyArray<ProbeRecord>): ProbeBucket[] {
  const implementersByTask = new Map<string, MetricRecord[]>();
  for (const r of records) {
    // A provider-limit stop says nothing about the task's difficulty.
    if (r.stage !== 'implementer' || r.ts === undefined || r.stoppedBy !== undefined) continue;
    implementersByTask.set(r.taskId, [...(implementersByTask.get(r.taskId) ?? []), r]);
  }
  for (const list of implementersByTask.values()) list.sort((a, b) => (a.ts ?? '').localeCompare(b.ts ?? ''));
  const probesByTask = new Map<string, ProbeRecord[]>();
  for (const p of probes) probesByTask.set(p.taskId, [...(probesByTask.get(p.taskId) ?? []), p]);
  const acc = new Map<number, { runs: number; repaired: number; predicted: number }>();
  for (const [taskId, taskProbes] of probesByTask) {
    taskProbes.sort((a, b) => a.ts.localeCompare(b.ts));
    const runs = implementersByTask.get(taskId) ?? [];
    for (const [i, probe] of taskProbes.entries()) {
      const next = taskProbes[i + 1]?.ts;
      const run = runs.find((r) => (r.ts ?? '') >= probe.ts && (next === undefined || (r.ts ?? '') < next));
      if (run === undefined) continue;
      const level = Math.min(DIFFICULTY_LEVELS.length - 1, Math.max(0, Math.round(probe.difficulty)));
      const bucket = acc.get(level) ?? { runs: 0, repaired: 0, predicted: 0 };
      bucket.runs += 1;
      bucket.predicted += probe.completesFirstTry;
      const repaired = (run.attempts ?? 1) > 1 || (run.exitReason !== undefined && run.exitReason !== 'completed');
      if (repaired) bucket.repaired += 1;
      acc.set(level, bucket);
    }
  }
  return [...acc.entries()]
    .sort(([a], [b]) => a - b)
    .map(([level, b]) => ({
      level: DIFFICULTY_LEVELS[level] ?? String(level),
      runs: b.runs,
      repaired: b.repaired,
      predictedFirstTry: Math.round((b.predicted / b.runs) * 1000) / 1000,
      observedFirstTry: Math.round((1 - b.repaired / b.runs) * 1000) / 1000,
    }));
}

function emptyBucket(): Bucket {
  return { entries: 0, costUsd: 0, estCostUsd: 0, estEntries: 0, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, durationMs: 0 };
}

function add(bucket: Bucket, record: MetricRecord): void {
  bucket.entries += 1;
  bucket.costUsd += record.costUsd;
  bucket.estCostUsd += record.estCostUsd ?? 0;
  if (record.estCostUsd !== undefined) bucket.estEntries += 1;
  bucket.inputTokens += record.inputTokens;
  bucket.outputTokens += record.outputTokens;
  bucket.cacheReadInputTokens += record.cacheReadInputTokens;
  bucket.durationMs += record.durationMs;
}

/**
 * Bucket key for the BY MODEL table: the served model, annotated with the configured one when a
 * gateway served something else — a silent substitution then shows up as its own row instead of
 * being folded into the model the operator asked for. Records predating the model field land in
 * one '(no model recorded)' row.
 */
/** `sonnet` served as `claude-sonnet-5-5` is the alias doing its job, not a substitution. */
function aliasResolvesTo(requested: string, served: string): boolean {
  return /^[a-z]+$/.test(requested) && served.startsWith(`claude-${requested}-`);
}

export function modelKey(record: Pick<MetricRecord, 'model' | 'requestedModel'>): string {
  if (record.model === undefined) return record.requestedModel ?? '(no model recorded)';
  if (record.requestedModel === undefined || record.requestedModel === record.model) return record.model;
  if (aliasResolvesTo(record.requestedModel, record.model)) return record.model;
  return `${record.model} (requested ${record.requestedModel})`;
}

/**
 * Per-stage bucket key. A revise round runs the implement pipeline's stage names, so its lines read
 * `revise:<stage>` and never add to the implement totals (lines before `runKind` by their `revise-pr-` task id).
 */
export function stageKey(record: Pick<MetricRecord, 'stage' | 'runKind' | 'taskId'>): string {
  const stage = record.stage ?? '(none)';
  return record.runKind === 'revise' || (record.runKind === undefined && record.taskId.startsWith('revise-pr-')) ? `revise:${stage}` : stage;
}

/** Aggregate records into per-task, per-stage, per-model, and grand-total buckets (+ probe join when given). */
export function aggregateMetrics(records: ReadonlyArray<MetricRecord>, probes: ReadonlyArray<ProbeRecord> = []): StatsReport {
  const byTask = new Map<string, Bucket>();
  const byStage = new Map<string, Bucket>();
  const byModel = new Map<string, Bucket>();
  const byTier = new Map<string, Bucket>();
  const byRun = new Map<string, Bucket>();
  const runTier = new Map<string, string>();
  const exitRuns = new Map<string, { stage: string; exitReason: string; runs: number }>();
  const total = emptyBucket();
  const costByModel = new Map<string, CostModelRow & { apiRuns: number }>();
  const addTo = (map: Map<string, Bucket>, key: string, record: MetricRecord): void => {
    const bucket = map.get(key) ?? emptyBucket();
    add(bucket, record);
    map.set(key, bucket);
  };
  for (const record of records) {
    const stage = stageKey(record);
    addTo(byTask, record.taskId, record);
    addTo(byStage, stage, record);
    addTo(byModel, modelKey(record), record);
    if (record.reviewTier !== undefined) {
      addTo(byTier, record.reviewTier, record);
      const run = `${record.taskId} @ ${record.ts ?? '?'}`;
      addTo(byRun, run, record);
      runTier.set(run, record.reviewTier);
    }
    // A resumed stage reads as its final state (an idle stop that a resume finished reads `completed`),
    // so count every distinct reason any of its attempts ended with.
    for (const exitReason of new Set([...(record.exitReasons ?? []), record.firstExitReason, record.exitReason])) {
      if (exitReason === undefined) continue;
      const key = `${stage}|${exitReason}`;
      const exit = exitRuns.get(key) ?? { stage, exitReason, runs: 0 };
      exit.runs += 1;
      exitRuns.set(key, exit);
    }
    add(total, record);
    // Folded stages can carry billing-adjusted shares even for a single model.
    const parts = record.modelCosts ?? [{ model: record.model, costUsd: record.costKind === 'subscription' ? 0 : record.costUsd, apiEquivalentUsd: record.apiEquivalentUsd ?? record.estCostUsd }];
    for (const part of parts) {
      // Keyed by the served model alone, so a substituted run and a direct one on that model share a row.
      // An unlabelled share of a fold gets its own bucket, never the line's (final attempt's) model;
      // a lone share of a line with no served model may still take the stage's requested model.
      const model = part.model ?? (record.modelCosts === undefined || (parts.length === 1 && record.model === undefined) ? modelKey(record) : modelKey({}));
      const cost = costByModel.get(model) ?? { model, runs: 0, actualUsd: 0, apiEquivalentUsd: 0, unknownRuns: 0, apiRuns: 0 };
      cost.runs += 1;
      cost.actualUsd += part.costUsd;
      if (part.apiEquivalentUsd !== undefined) {
        cost.apiEquivalentUsd = (cost.apiEquivalentUsd ?? 0) + part.apiEquivalentUsd;
        cost.apiRuns += 1;
      } else cost.unknownRuns += 1;
      costByModel.set(model, cost);
    }
  }
  const entries = (map: Map<string, Bucket>): Array<{ key: string } & Bucket> =>
    [...map.entries()].map(([key, bucket]) => ({ key, ...bucket }));
  return {
    byTask: entries(byTask),
    byStage: entries(byStage),
    byModel: entries(byModel),
    ...(records.length > 0 ? { costByModel: [...costByModel.values()].map(({ apiRuns, ...c }) => ({ ...c, apiEquivalentUsd: apiRuns > 0 ? c.apiEquivalentUsd : null })) } : {}),
    ...(byTier.size > 0 ? { byTier: entries(byTier), byRunTier: entries(byRun).map((b) => ({ ...b, tier: runTier.get(b.key) ?? '' })) } : {}),
    ...(exitRuns.size > 0 ? { byExitReason: [...exitRuns.values()] } : {}),
    total,
    ...(probes.length > 0 ? { probes: probeReport(records, probes) } : {}),
  };
}

function pct(bucket: Bucket): string {
  const fraction = cacheEfficiency({
    inputTokens: bucket.inputTokens,
    outputTokens: bucket.outputTokens,
    cacheReadInputTokens: bucket.cacheReadInputTokens,
  });
  return `${Math.round(fraction * 100)}%`;
}

function row(label: string, bucket: Bucket, withEst: boolean): string[] {
  return [
    label,
    String(bucket.entries),
    String(bucket.inputTokens),
    String(bucket.outputTokens),
    String(bucket.cacheReadInputTokens),
    pct(bucket),
    bucket.costUsd.toFixed(4),
    ...(withEst ? [bucket.estCostUsd > 0 ? `≈${bucket.estCostUsd.toFixed(4)}` : '-'] : []),
    `${(bucket.durationMs / 1000).toFixed(1)}s`,
  ];
}

const HEADER = ['', 'runs', 'in', 'out', 'cacheR', 'cache%', '$cost', 'time'];
const EST_NOTE = '≈ = estimate at API prices for runs that reported no cost (a subscription run is not billed per token); not included in $cost.';

/** Render a stats report: per-task, per-stage and per-model tables, and a grand total. */
export function formatStats(report: StatsReport): string {
  const withEst = report.total.estCostUsd > 0;
  const header = (title: string): string[] => {
    const cols = HEADER.slice(1);
    if (withEst) cols.splice(cols.indexOf('time'), 0, '$est');
    return [title, ...cols];
  };
  const taskTable = alignTable([
    header('BY TASK'),
    ...report.byTask.map((b) => row(b.key, b, withEst)),
  ]);
  const stageTable = alignTable([
    header('BY STAGE'),
    ...report.byStage.map((b) => row(b.key, b, withEst)),
  ]);
  const modelTable = alignTable([
    header('BY MODEL'),
    ...report.byModel.map((b) => row(b.key, b, withEst)),
  ]);
  const tierTable =
    report.byTier !== undefined ? alignTable([header('BY REVIEW TIER'), ...report.byTier.map((b) => row(b.key, b, withEst))]) : undefined;
  // One row per run (a run's stages share taskId + ts), so repeated runs of a task show their own tier.
  const withTier = ([label = '', ...rest]: string[], tier: string): string[] => [label, tier, ...rest];
  const runTierTable =
    report.byRunTier !== undefined
      ? alignTable([withTier(header('BY RUN (REVIEW TIER)'), 'tier'), ...report.byRunTier.map((b) => withTier(row(b.key, b, withEst), b.tier))])
      : undefined;
  // Runs per stage × exit reason: an idle-watchdog stop (`idle`) is counted apart from a stage `timeout`.
  const exitTable =
    report.byExitReason !== undefined
      ? alignTable([['BY EXIT REASON', 'exit', 'runs'], ...report.byExitReason.map((e) => [e.stage, e.exitReason, String(e.runs)])])
      : undefined;
  const totalLine = alignTable([row('TOTAL', report.total, withEst)]);
  const sections = [taskTable, '', stageTable, '', ...(exitTable !== undefined ? [exitTable, ''] : []), modelTable, '', ...(tierTable !== undefined ? [tierTable, ''] : []), ...(runTierTable !== undefined ? [runTierTable, ''] : []), totalLine, ...(withEst ? [EST_NOTE] : [])];
  if (report.costByModel !== undefined) {
    sections.push('', alignTable([
      ['COST BY MODEL', 'runs', '$actual', '$api-equiv'],
      ...report.costByModel.map((c) => [c.model, String(c.runs), c.actualUsd.toFixed(4), c.apiEquivalentUsd === null ? 'unknown' : `${c.apiEquivalentUsd.toFixed(4)}${c.unknownRuns > 0 ? ` (+${c.unknownRuns} unknown)` : ''}`]),
    ]));
  }
  if (report.probes !== undefined && report.probes.length > 0) {
    // Predicted vs observed clean-first-attempt rate per predicted difficulty: if the probe is any
    // good, "predicted" tracks "observed" and both fall as the level rises.
    const probeTable = alignTable([
      ['PROBE: predicted difficulty', 'runs', 'repaired', 'pred.first-try', 'obs.first-try'],
      ...report.probes.map((b) => [b.level, String(b.runs), String(b.repaired), `${Math.round(b.predictedFirstTry * 100)}%`, `${Math.round(b.observedFirstTry * 100)}%`]),
    ]);
    sections.push('', probeTable);
  }
  return sections.join('\n');
}

/** One row of the per-stage model comparison: a stage × provider/model × pick reason. */
export interface ModelPickRow {
  stage: string;
  model: string;
  pick: string;
  runs: number;
  costUsd: number;
  /** Runs of this row whose verify gate ran / passed (same run: same taskId + timestamp). */
  gateRuns: number;
  gatePassed: number;
  /** Runs whose reviewer verdict is known / was `pass`. */
  reviewed: number;
  reviewPassed: number;
  /** Revise records of the same task after this run. */
  reviseRounds: number;
}

/**
 * Compare models per stage (the comparison data behind model pools): every metric line that names
 * its provider and pick, grouped by stage, provider/model and pick, with cost, verify gate pass rate,
 * reviewer verdict and later revise rounds of the same run. `text` is metrics.jsonl (verify lines join on taskId + ts).
 */
export function modelPickReport(text: string): ModelPickRow[] {
  const lines = parseJsonlLines(text);
  const gate = new Map<string, boolean>();
  for (const l of lines) {
    if (l.evt === 'verify' && typeof l.taskId === 'string' && typeof l.ts === 'string' && typeof l.passed === 'boolean') gate.set(`${l.taskId}|${l.ts}`, l.passed);
  }
  const records = parseMetrics(text);
  const verdicts = new Map<string, string>();
  for (const r of records) if (r.stage === 'reviewer' && r.verdict !== undefined && r.ts !== undefined) verdicts.set(`${r.taskId}|${r.ts}`, r.verdict);
  const reviseTs = new Map<string, string[]>();
  for (const r of records) if ((r.stage ?? '').startsWith('revis')) reviseTs.set(r.taskId, [...(reviseTs.get(r.taskId) ?? []), r.ts ?? '']);
  const rows = new Map<string, ModelPickRow>();
  for (const r of records) {
    if (r.pick === undefined || r.provider === undefined) continue;
    const stage = stageKey(r);
    const model = `${r.provider}/${r.requestedModel ?? r.model ?? 'default'}`;
    const key = `${stage}|${model}|${r.pick}`;
    const row = rows.get(key) ?? { stage, model, pick: r.pick, runs: 0, costUsd: 0, gateRuns: 0, gatePassed: 0, reviewed: 0, reviewPassed: 0, reviseRounds: 0 };
    row.runs += 1;
    row.costUsd += r.costUsd;
    const run = `${r.taskId}|${r.ts ?? ''}`;
    const passed = gate.get(run);
    if (passed !== undefined) {
      row.gateRuns += 1;
      if (passed) row.gatePassed += 1;
    }
    const verdict = verdicts.get(run);
    if (verdict !== undefined) {
      row.reviewed += 1;
      if (verdict === 'pass') row.reviewPassed += 1;
    }
    row.reviseRounds += (reviseTs.get(r.taskId) ?? []).filter((ts) => ts > (r.ts ?? '')).length;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => a.stage.localeCompare(b.stage) || a.model.localeCompare(b.model) || a.pick.localeCompare(b.pick));
}

/** Render the per-stage model comparison; empty string when no line names a pick. */
export function formatModelPicks(rows: readonly ModelPickRow[]): string {
  if (rows.length === 0) return '';
  const rate = (n: number, of: number): string => (of === 0 ? '-' : `${Math.round((n / of) * 100)}% (${n}/${of})`);
  return alignTable([
    ['BY MODEL PER STAGE', 'model', 'pick', 'runs', '$cost', 'gate pass', 'review pass', 'revise/run'],
    ...rows.map((r) => [r.stage, r.model, r.pick, String(r.runs), r.costUsd.toFixed(4), rate(r.gatePassed, r.gateRuns), rate(r.reviewPassed, r.reviewed), (r.reviseRounds / r.runs).toFixed(2)]),
  ]);
}

/** One row of the per-credential usage: what each stored hub credential funded. */
export interface CredentialRow {
  credential: string;
  runs: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  /** Stages that stopped on this credential's provider limit. */
  limitStops: number;
}

/** Usage per stored credential name; metric lines without a credential (CLI/CI runs, no stored account) are skipped. */
export function credentialReport(text: string): CredentialRow[] {
  const rows = new Map<string, CredentialRow>();
  for (const r of parseMetrics(text)) {
    if (r.credential === undefined) continue;
    const row = rows.get(r.credential) ?? { credential: r.credential, runs: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, limitStops: 0 };
    row.runs += 1;
    row.costUsd += r.costUsd;
    row.inputTokens += r.inputTokens;
    row.outputTokens += r.outputTokens;
    if (r.stoppedBy === 'provider-limit') row.limitStops += 1;
    rows.set(r.credential, row);
  }
  return [...rows.values()].sort((a, b) => a.credential.localeCompare(b.credential));
}

/** Render the per-credential table; empty string when no line names a credential. */
export function formatCredentials(rows: readonly CredentialRow[]): string {
  if (rows.length === 0) return '';
  return alignTable([
    ['BY CREDENTIAL', 'runs', '$cost', 'input tok', 'output tok', 'limit stops'],
    ...rows.map((r) => [r.credential, String(r.runs), r.costUsd.toFixed(4), String(r.inputTokens), String(r.outputTokens), String(r.limitStops)]),
  ]);
}

/** Median wall time per `verify:gate` step over every recorded `verify` line that carries `stepMs`. */
export function verifyStepReport(text: string): ReturnType<typeof medianVerifySteps> {
  const rounds: VerifyStepMs[] = [];
  for (const l of parseJsonlLines(text)) {
    const steps = l.evt === 'verify' ? sanitizeVerifySteps(l.stepMs) : undefined;
    if (steps !== undefined) rounds.push(steps);
  }
  return medianVerifySteps(rounds);
}

/** Render the VERIFY STEPS table; empty string when no run recorded step times. */
export function formatVerifyStepStats(rows: ReturnType<typeof verifyStepReport>): string {
  if (rows.length === 0) return '';
  return alignTable([['VERIFY STEPS', 'rounds', 'median'], ...rows.map((r) => [r.step, String(r.rounds), `${(r.medianMs / 1000).toFixed(1)}s`])]);
}
