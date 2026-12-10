import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { isProviderName } from '../agents/registry.js';
import { estimatedCostUsd } from '../core/run-metric.js';
import { openRunEnvironment, readOnlyRunEnvRequest } from '../runners/run-environment.js';
import type { RunEnvironment } from '../runners/run-environment.js';
import { openAgentSession } from '../runners/agent-session.js';
import {
  AACR_DATASET, AACR_DEFAULT_SAMPLE, AACR_VERSION, datasetHash, findingsOfReply, formatBenchReport, parseAacrDataset,
  runReviewerBench, samplePrs, withDiffs,
} from '../evals/reviewer-bench.js';
import type { BenchPr, BenchReport, CloseCallJudge, ReviewRun } from '../evals/reviewer-bench.js';
import type { ProviderName } from '../agents/registry.js';
import type { SummaryOutcome } from '../core/run-summary.js';
import type { PullRequestForReview } from '../runners/pr-review.js';
import { runDefaultReviewer } from './review-pr.js';
import { makeCliComplete } from './eval.js';
import type { Command } from './args.js';

type EvalCommand = Extract<Command, { kind: 'eval' }>;

/** Dataset file pinned to the `data/v2` directory; override with --bench-dataset (a local path or URL). */
export const AACR_DEFAULT_URL = `https://huggingface.co/datasets/${AACR_DATASET}/resolve/main/${AACR_VERSION}/dataset.json`;

/**
 * The PR-review prompt asks for a Markdown review only, which `findingsOfReply` cannot score: without this
 * every real run would read as zero findings. Blocking maps to high/critical, as `isBlocking` counts it.
 */
export const BENCH_FINDINGS_INSTRUCTION =
  'End the Markdown review with every finding (blocking and non-blocking) as one JSON array in a <findings></findings> block: ' +
  '[{"severity":"critical|high|medium|low","kind":"security|perf|correctness|style","title":"…","evidence":"path/to/file.ext:LINE …"}]. ' +
  'Use critical or high only for blocking findings. Start each evidence with the file path and line it points at. With no findings write <findings>[]</findings>.';

export interface ReviewerBenchDeps {
  readDataset?: (source: string) => Promise<string>;
  /** Review one PR on one `provider/model`; default runs the real read-only reviewer in a sandbox. */
  review?: (model: string, pr: BenchPr) => Promise<ReviewRun>;
  judge?: CloseCallJudge;
  /** Diff of `base...head` in `owner/name`; default uses `gh api`. */
  fetchDiff?: (repo: string, baseSha: string, headSha: string) => Promise<string>;
  /** Where fetched diffs are cached; default `.vanguard/eval-cache/aacr`. */
  cacheDir?: string;
}

const DIFF_TIMEOUT_MS = 60_000;
const DIFF_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Public compare diff, fetched without credentials: the dataset picks the repo, so an authenticated
 * call could pull a private repository's diff into a model prompt. A private repo is a 404 here.
 */
export async function publicCompareDiff(
  repo: string, baseSha: string, headSha: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number } = {},
): Promise<string> {
  const { fetchImpl = fetch, timeoutMs = DIFF_TIMEOUT_MS, maxBytes = DIFF_MAX_BYTES } = opts;
  // One deadline for headers and body: the signal also aborts a stalled body read.
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetchImpl(`https://github.com/${repo}/compare/${baseSha}...${headSha}.diff`, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (res.body === null) throw new Error('empty response body');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) throw new Error(`diff larger than ${maxBytes} bytes`);
        text += decoder.decode(value, { stream: true });
      }
    } catch (e) {
      await reader.cancel().catch(() => undefined);
      throw e;
    }
    return text + decoder.decode();
  } catch (e) {
    if (signal.aborted) throw new Error(`diff download timed out after ${timeoutMs}ms`);
    throw e;
  }
}

async function readDatasetSource(source: string): Promise<string> {
  if (!/^https?:\/\//.test(source)) return readFile(source, 'utf8');
  const res = await fetch(source);
  if (!res.ok) throw new Error(`reviewer-bench: fetching ${source} failed: HTTP ${res.status}`);
  return res.text();
}

/** `provider/model` (e.g. `codex/gpt-6-sol`); a bare provider uses its default model. */
export function parseBenchModel(spec: string): { provider: ProviderName; model?: string } {
  const [provider = '', ...rest] = spec.split('/');
  if (!isProviderName(provider)) throw new Error(`reviewer-bench: unknown provider in "${spec}" (use provider/model, e.g. codex/gpt-6-sol)`);
  return { provider, ...(rest.length > 0 ? { model: rest.join('/') } : {}) };
}

/** LLM judge for close calls: same file, lines too far apart (or unstated) to match mechanically. */
export function makeCloseCallJudge(complete: (prompt: string) => Promise<string>): CloseCallJudge {
  return async (finding, issue) => {
    const reply = await complete(
      [
        'Does the code-review finding below report the same defect as the annotated issue? Answer YES or NO only.',
        `Annotated issue (${issue.file}:${issue.startLine}-${issue.endLine}): ${issue.text}`,
        `Finding (${finding.severity}): ${finding.title}\n${finding.evidence}`,
      ].join('\n\n'),
    );
    return /^\s*YES\b/i.test(reply);
  };
}

/**
 * An empty git repo with one empty commit on `main`: the tree the reviewer reads. The benchmark PR's own
 * repo is not checked out, so the reviewer must not see this checkout's files or its CLAUDE.md severity
 * rules; it reviews the diff alone.
 */
export async function makeScratchRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'taskcell-reviewer-bench-'));
  const git = (...args: string[]) => execa('git', ['-C', dir, '-c', 'user.name=bench', '-c', 'user.email=bench@localhost', ...args]);
  await git('init', '-q', '-b', 'main');
  await git('commit', '-q', '--allow-empty', '-m', 'empty');
  return dir;
}

function synthPr(pr: BenchPr): PullRequestForReview {
  return {
    repoSlug: pr.repo, number: 0, title: pr.title, body: pr.body, url: '', author: 'bench', headRefName: 'bench-head',
    headRefOid: 'bench', baseRefName: 'main', isCrossRepository: false, headRepositoryOwner: '', diff: pr.diff, labels: [],
  };
}

/**
 * `eval --reviewer-bench`: run the PR reviewer (the review-pr agent path, read-only) over a sample of
 * AACR-Bench PRs per `provider/model` and print precision/recall/F1, cost and time. Never touches GitHub.
 */
export async function reviewerBenchCommand(cmd: EvalCommand, deps: ReviewerBenchDeps = {}): Promise<void> {
  const specs = (cmd.benchModels ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (specs.length === 0) throw new Error('reviewer-bench: pass --bench-models provider/model[,provider/model…] (e.g. codex/gpt-6-sol,claude/claude-opus-5-5)');
  const parsed = new Map(specs.map((s) => [s, parseBenchModel(s)]));

  const text = await (deps.readDataset ?? readDatasetSource)(cmd.benchDataset ?? AACR_DEFAULT_URL);
  const { prs: sample, skipped } = await withDiffs(samplePrs(parseAacrDataset(text), cmd.benchSample ?? AACR_DEFAULT_SAMPLE), {
    fetchDiff: deps.fetchDiff ?? publicCompareDiff,
    cacheDir: deps.cacheDir ?? join('.vanguard', 'eval-cache', 'aacr-public'),
  });
  for (const k of skipped) process.stderr.write(`reviewer-bench: skipping ${k.prId}: ${k.reason}\n`);
  if (sample.length === 0) {
    throw new Error(skipped.length > 0
      ? `reviewer-bench: all ${skipped.length} sampled PRs were skipped (reasons above); no results`
      : 'reviewer-bench: the dataset yielded no usable PRs (schema mismatch?)');
  }

  let review = deps.review;
  let cleanup: (() => Promise<void>) | undefined;
  let scratchRepo: string | undefined;
  if (review === undefined) {
    scratchRepo = await makeScratchRepo();
    const repoPath = scratchRepo;
    // One sandbox per provider (its auth), started on first use and torn down at the end.
    const environments = new Map<string, Promise<RunEnvironment>>();
    const environmentFor = (provider: ProviderName): Promise<RunEnvironment> => {
      const existing = environments.get(provider);
      if (existing !== undefined) return existing;
      const started = openRunEnvironment(readOnlyRunEnvRequest({ choice: { provider }, egress: false, llmProxy: false }));
      environments.set(provider, started);
      return started;
    };
    cleanup = async () => {
      for (const e of environments.values()) await (await e).close();
    };
    review = async (spec, pr): Promise<ReviewRun> => {
      const { provider, model } = parsed.get(spec)!;
      const reviewCmd = { kind: 'review-pr' as const, prRef: pr.id, repoPath, egress: false, provider, ...(model !== undefined ? { reviewModel: model } : {}) };
      const outcomes: SummaryOutcome[] = [];
      const started = Date.now();
      // The default-branch lookup is stubbed: the bench PR's repo is not the checkout under review.
      const gh = async (): Promise<string> => JSON.stringify({ defaultBranchRef: { name: 'main' } });
      const environment = await environmentFor(provider);
      const outcome = await runDefaultReviewer(synthPr(pr), reviewCmd, environment.auth, environment.sandbox, { isRetry: false }, outcomes, gh, openAgentSession, [BENCH_FINDINGS_INSTRUCTION]);
      const result = outcomes.at(-1)?.result;
      const cost = result?.costUsd ?? (result !== undefined ? estimatedCostUsd(result) : undefined);
      return {
        findings: findingsOfReply(outcome.text),
        completed: outcome.completed,
        tokens: (result?.usage?.inputTokens ?? 0) + (result?.usage?.outputTokens ?? 0),
        ...(cost !== undefined ? { costUsd: cost } : {}),
        durationMs: result?.durationMs ?? Date.now() - started,
      };
    };
  }
  try {
    const judge = deps.judge ?? makeCloseCallJudge(makeCliComplete(cmd.judgeModel ?? 'claude-haiku-5-5'));
    const models = await runReviewerBench({ prs: sample, models: specs, review, judge, log: (l) => process.stderr.write(`${l}\n`) });
    const report: BenchReport = { dataset: AACR_DATASET, version: AACR_VERSION, datasetHash: datasetHash(text), sampleSize: sample.length, skipped, models };
    console.log(cmd.json ? JSON.stringify(report, null, 2) : formatBenchReport(report));
  } finally {
    await cleanup?.();
    if (scratchRepo !== undefined) await rm(scratchRepo, { recursive: true, force: true });
  }
}
