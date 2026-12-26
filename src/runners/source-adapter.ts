import type { ForgeCi } from '../pipeline/base-ci.js';
import { readFile } from 'node:fs/promises';
import { openAgentSession } from './agent-session.js';
import type { CredentialDeps } from './agent-session.js';
import type { FlowSource } from '../core/step-summary.js';
import { readCooldowns } from '../core/model-pool.js';
import { skillRegistryForRun } from '../context/skill-registry.js';
import type { SecretBlock } from '../core/secret-scan.js';
import type { DeliveryTarget } from './deliver-change.js';
import type { SandboxWiring } from '../sandbox/sandbox-context.js';
import type { Task } from '../tasks/fetcher.js';
import type { AgentAuth } from '../agents/auth.js';
import type { ProviderChoice } from '../agents/registry.js';
import type { PipelineStage, StageOutcome } from '../pipeline/pipeline.js';
import type { RunEvent } from '../pipeline/events.js';
import { FLOW_LABEL_PREFIX, flowOf, flowsFromLabels, planIssueRun, resolveBaseStages } from './run-plan.js';
import { assertFlowResolvable, availableFlows, FlowError } from '../flows/repo.js';
import type { FlowDoc } from '../flows/types.js';
import { executeIssueRun } from './run-execution.js';
import { DamagedGateError, isGateComment, openGate, TASK_CHANGED, type GateStore } from './stage-gate.js';
import { scopeToRun } from '../sandbox/egress-refusals.js';
import { applyProjectEgress, finishRunProjectEgress } from '../sandbox/project-hosts.js';
import { withLimitRetries } from './limit-policy.js';
import { beginRun, issueNumberOf, listRuns, newestRuns, persistAssigned, persistAssignmentStopped, runsRoot } from '../core/run-store.js';
import { taskRefKey } from '../tasks/board.js';
import { failureReason } from '../core/errors.js';
import { STAGE } from '../pipeline/pipeline.js';

// The decisions and the execution moved out; these names stay importable from here.
export { MODEL_LABEL_PREFIX, modelFromLabels, resolveForkScorerConfig } from './run-plan.js';
export { BASE_RED_OK_LABEL, conventionalCommitMessage, stagePicks } from './run-execution.js';

/** Agent-pipeline options shared by the `run` and `watch` commands, threaded verbatim into the *Deps. */
export interface RunOptions extends ProviderChoice {
  providerModel?: string;
  reviewModel?: string;
  /** Model for the implementer fallback provider (ProviderChoice.fallbackProvider); undefined = its default. */
  fallbackModel?: string;
  /** Model for gate repairs after the first failed one; undefined = keep the implementer model. */
  escalateModel?: string;
  /** How --fork variants are scored; 'decision' needs decision-model credentials (fails fast without). */
  forkScorer?: 'llm' | 'decision';
  noSimplify?: boolean;
  verifyCmd?: string;
  visualProofCmd?: string;
  /** When true, run the conformance stage (opt-in; default off). */
  conformance?: boolean;
  /** Model override for the conformance stage (e.g. 'opus'). */
  conformanceModel?: string;
  /** Git author for the commit (default: `Taskcell <vanguard@local>`). Set via --commit-author. */
  commitAuthor?: { name: string; email: string };
  /**
   * When true, run a dedicated planning stage first (opus, high effort) before implement/review — the
   * plan-implement-review pipeline — instead of the source's default implement-first stages. Set via --plan.
   */
  plan?: boolean;
  /**
   * Named flow key (a `FLOWS` registry entry, e.g. 'flow-b'). Set via `--flow`. `--plan` is the
   * back-compat alias for `flow: 'plan'`. When set, `FLOWS[flow].build()` supplies the base stages
   * instead of the tracker's — EXCEPT `'default'`, which means "the tracker's own stages" (a tracker
   * may customize them; Linear does). Validated at the CLI/sidecar boundary.
   */
  flow?: string;
  /** Base branch to branch off and target the PR at (default: `main`). Set via --base. */
  baseBranch?: string;
  /**
   * Override the implementer stage's turn cap (default: 30; base/fast stays 12). Opt-in, higher
   * token cost — lets one run finish a deliberately large, multi-file task. Set via --max-turns.
   */
  maxTurns?: number;
  /**
   * Override the conformance/verify repair loop-back cap (default: 2). Opt-in — gives the
   * manifest-driven loop-back more passes on large tasks. Set via --max-repair-iterations.
   */
  maxRepairIterations?: number;
  /**
   * Local spec file injected as a virtual issue comment: the implementer prompt ({{COMMENTS}}),
   * triage, and the conformance manifest read it exactly like a posted spec, but nothing is written
   * to the tracker. Pairs with `taskcell spec --out` for a no-trace client-repo flow. Set via --spec-file.
   */
  specFile?: string;
  feedbackAuthors?: string[];
  /**
   * Skills directory injected into the sandbox (Taskcell's bundled `skills/` in the factory), merged
   * with the target repo's own `.github/vanguard-skills/`. Set via --skills.
   */
  skillsDir?: string;
  /**
   * Skills the run must load, named by hand (`--skill`, repeatable); merged with the task body's
   * `Skills:` line. An id that is not installed fails the run before any model call.
   */
  namedSkills?: string[];
  /**
   * Opt-in persistent pnpm store (off by default): mounts `/pnpm-store` into the sandbox and sets
   * `npm_config_store_dir`, so the base-red install and the post-implement reinstall (#655) stop
   * re-downloading a repo's dependencies from scratch. One store per repo, never shared — see
   * `pnpmStoreConfig` in sandbox/limits.ts and docs/cli.md for the store-poisoning tradeoff. Set via
   * --pnpm-store / TASKCELL_PNPM_STORE.
   */
  pnpmStore?: boolean;
  /**
   * Let a repo flow's `ref` stages load (off by default): a ref is `import()`ed into the controller with
   * its tokens, so this is the operator's trust decision, never read from a repo file (docs/flows.md).
   * Set via --allow-flow-refs / the hub run option `allowFlowRefs`.
   */
  allowFlowRefs?: boolean;
}

/**
 * Extract the shared RunOptions fields from a `run` or `watch` command (or any compatible shape).
 *
 * Booleans (`noSimplify`, `conformance`) are copied on `!== undefined`, relying on the parse-time
 * invariant that the CLI only ever emits `true` or omits them. A future caller passing an explicit
 * `false` will therefore propagate it — a conscious choice, not a dropped flag.
 */
export function pickRunOptions(cmd: Readonly<Partial<RunOptions>>): RunOptions {
  return {
    ...(cmd.feedbackAuthors !== undefined ? { feedbackAuthors: cmd.feedbackAuthors } : {}),
    ...(cmd.provider !== undefined ? { provider: cmd.provider } : {}),
    ...(cmd.reviewProvider !== undefined ? { reviewProvider: cmd.reviewProvider } : {}),
    ...(cmd.fallbackProvider !== undefined ? { fallbackProvider: cmd.fallbackProvider } : {}),
    ...(cmd.fallbackModel !== undefined ? { fallbackModel: cmd.fallbackModel } : {}),
    // Loaded repo customs must survive this copy or selectAgents sees a bare name (S6).
    ...(cmd.customProviders !== undefined ? { customProviders: cmd.customProviders } : {}),
    ...(cmd.providerModel !== undefined ? { providerModel: cmd.providerModel } : {}),
    ...(cmd.reviewModel !== undefined ? { reviewModel: cmd.reviewModel } : {}),
    ...(cmd.escalateModel !== undefined ? { escalateModel: cmd.escalateModel } : {}),
    ...(cmd.forkScorer !== undefined ? { forkScorer: cmd.forkScorer } : {}),
    ...(cmd.noSimplify !== undefined ? { noSimplify: cmd.noSimplify } : {}),
    ...(cmd.verifyCmd !== undefined ? { verifyCmd: cmd.verifyCmd } : {}),
    ...(cmd.visualProofCmd !== undefined ? { visualProofCmd: cmd.visualProofCmd } : {}),
    ...(cmd.conformance !== undefined ? { conformance: cmd.conformance } : {}),
    ...(cmd.conformanceModel !== undefined ? { conformanceModel: cmd.conformanceModel } : {}),
    ...(cmd.commitAuthor !== undefined ? { commitAuthor: cmd.commitAuthor } : {}),
    ...(cmd.plan !== undefined ? { plan: cmd.plan } : {}),
    ...(cmd.flow !== undefined ? { flow: cmd.flow } : {}),
    ...(cmd.baseBranch !== undefined ? { baseBranch: cmd.baseBranch } : {}),
    ...(cmd.maxTurns !== undefined ? { maxTurns: cmd.maxTurns } : {}),
    ...(cmd.maxRepairIterations !== undefined ? { maxRepairIterations: cmd.maxRepairIterations } : {}),
    ...(cmd.specFile !== undefined ? { specFile: cmd.specFile } : {}),
    ...(cmd.skillsDir !== undefined ? { skillsDir: cmd.skillsDir } : {}),
    ...(cmd.namedSkills !== undefined ? { namedSkills: cmd.namedSkills } : {}),
    ...(cmd.pnpmStore !== undefined ? { pnpmStore: cmd.pnpmStore } : {}),
    ...(cmd.allowFlowRefs !== undefined ? { allowFlowRefs: cmd.allowFlowRefs } : {}),
  };
}

/** What the attempts of one run share about its stage gate. */
export interface GateMemo {
  /** Why the gate was dropped: the dropping attempt removed it, so a retry cannot find this out again. */
  restarted?: string;
  /** The run records' task id, once the task was fetched. */
  taskId?: string;
  /** Whether the flow declares a gate, once it is resolved. */
  gated?: boolean;
}

/**
 * Call before a run starts; call the result when the run throws. A run that had an answer to resume from and wrote no
 * record would leave the paused run the newest, and its answered question would be asked again. Best effort: a failed
 * write must not replace the run's error.
 */
export async function watchGateFailure(
  issueRef: string,
  gate: GateStore,
  memo: GateMemo,
  deps: Pick<RunIssueDeps, 'repoPath' | 'startedBy' | 'customProviders'>,
): Promise<(error: unknown) => Promise<void>> {
  const newest = async (): Promise<ReturnType<typeof newestRuns<Awaited<ReturnType<typeof listRuns>>[number]>>> =>
    newestRuns(await listRuns(runsRoot(deps.repoPath)).catch(() => []));
  const before = await newest();
  return async (error) => {
    try {
      // Only a store that records its question on the run names the task by its ref, fetched or not.
      const taskId = memo.taskId ?? (gate.asksOnRecord === true ? issueRef : undefined);
      if (taskId === undefined || memo.gated === false) return;
      const key = taskRefKey(taskId);
      if ((await newest()).get(key)?.timestamp !== before.get(key)?.timestamp) return;
      // A damaged gate may hold an answer: record the run, so the failure shows on the card.
      const answered = (): Promise<boolean> => gate.read(issueRef).then(
        (found) => (found?.replies.length ?? 0) > 0,
        (readError: unknown) => {
          if (readError instanceof DamagedGateError) return true;
          throw readError;
        },
      );
      if (memo.restarted === undefined && !(await answered())) return;
      const result = { taskId, completed: false, exitReason: 'error' as const, turns: 0, worktreePath: deps.repoPath, worktreePreserved: false, finalText: failureReason(error) };
      const writer = beginRun(deps.repoPath, taskId, undefined, {
        secretEnvVars: deps.customProviders?.flatMap((c) => c.spec?.keyEnv ?? []) ?? [],
        ...(deps.startedBy !== undefined ? { startedBy: deps.startedBy } : {}),
      });
      // No bundle: the path is the operator's checkout, not work of this run.
      await writer.writeStages([{ name: 'run', result }], { withoutMetric: true, withoutBundle: true });
    } catch (writeError) {
      console.warn(`taskcell: ${issueRef} could not record the failed run: ${failureReason(writeError)}`);
    }
  };
}

/** The repository's default flow; `doc` is its verified document, for a repo flow checked against the default branch. */
export interface DefaultFlow {
  flow: string;
  doc?: FlowDoc;
}

/** Shared dependencies for all source-backed issue runners. */
export interface RunIssueDeps extends RunOptions, CredentialDeps {
  /** Read when the run names no flow (`--flow` / `--plan`): the repository's default flow. Unset = the built-in default. */
  repoDefaultFlow?: () => Promise<DefaultFlow | undefined>;
  /** Set with a default-branch `repoDefaultFlow`: throws when a label's flow differs from the default branch's copy. */
  assertLabelFlow?: (flow: string) => Promise<FlowDoc | void>;
  /** Holds the `flow:` label check of one run. A caller that restarts a run (hub account rotation) passes the same object to every attempt. */
  labelMemo?: { choice?: Promise<LabelChoice> };
  /** Like `labelMemo`, for the stage gate. */
  gateMemo?: GateMemo;
  /** `plan` came from app.json, not `--plan`: a repository default, which a `flow:` label beats. */
  planIsDefault?: boolean;
  /** Where the run's flow came from, for the run summary; set by the run itself. */
  flowSource?: FlowSource;
  /** The hub login (or `token`) that started this run; stamped on its run records. */
  startedBy?: string;
  /** `namedSkills` is the whole hand-picked list (the hub form, which preselects the card's skills): the body's `Skills:` line is not merged in. */
  namedSkillsOnly?: boolean;
  auth?: AgentAuth;
  /** Run budget in USD (pipeline default when unset). Hub runs: `budgetUsd` from app.json. */
  maxCostUsd?: number;
  repoPath: string;
  /** Egress enclave + llm-proxy wiring from `startSandboxContext`; absent = direct mode. */
  sandboxContext?: SandboxWiring;
  /** The label that triggered this run (watch mode); stamped on its `assigned` metric line. */
  triggerLabel?: string;
  /** The `assigned` metric line was already written for this run (triageAgentRun); runSourcedIssue does not write another. */
  assignmentRecorded?: boolean;
  reuse?: boolean;
  /** Keep a local base that is ahead of/diverged from origin (default: outside CI only). See resolveRemoteBaseRef. */
  keepLocalIfAhead?: boolean;
  forkN?: number;
  reviewGate?: boolean;
  /** When set, receives structured run events. Absent ⇒ no events (CLI path). Threaded to runStages + run-start/run-end. */
  onEvent?: (e: RunEvent) => void;
  /** When set, aborts the run — the sandbox is torn down via the caller's finally. Threaded into runStages. */
  signal?: AbortSignal;
}

/** Semantic kind of a PR/MR triage signal; trackers map it to a platform label string. */
export type ProofFailureKind = 'verify' | 'visual-proof' | 'gate-config';

/** Input to the per-source publishVerdict hook (platform-neutral subset of PublishReviewVerdictInput). */
export interface PublishVerdictInput {
  /** Full PR or MR URL returned by publishForReview. */
  prUrl: string;
  /** The commit SHA — also the dedupe marker embedded in the comment. */
  headSha: string;
  /** The 'reviewer' StageOutcome. Missing → hard error (no-silence guarantee). */
  reviewerOutcome?: StageOutcome | undefined;
  /** The 'conformance' StageOutcome. Optional; when present appends a ## Conformance section. */
  conformanceOutcome?: StageOutcome | undefined;
  /** Attribution string e.g. "codex" or "claude/sonnet". */
  attribution: string;
  /** Set when the fallback produced this review because the primary failed: shown above the verdict. */
  fallbackNote?: string;
  /** When true, blocking (high/critical) findings gate the PR/MR. */
  gate?: boolean;
}

/** What a run decides about its new PR/MR; the host adds the CLI and push credential. */
export type NewPrTarget = Omit<Extract<DeliveryTarget, { kind: 'new-pr' }>, 'kind' | 'cli' | 'tokenProvider'>;

/** The review surface a run delivers to: opens/labels/annotates the PR or MR. Written once per host, picked by the caller. */
export interface ReviewHost {
  /** `gh`/`glab`: the CLI that opens the draft PR/MR. `local`: the result stays a local branch — nothing is pushed and no PR/MR is opened (a hub-board task in a repository with no GitHub origin). */
  kind: 'gh' | 'glab' | 'local';
  /** Where a new change goes: this host's PR/MR (CLI and push credential included), or a local branch. */
  newPrTarget(pr: NewPrTarget): DeliveryTarget;
  /** Post the reviewer verdict (+ optional conformance section) onto the opened PR/MR. */
  publishVerdict(input: PublishVerdictInput): Promise<void>;
  /** Add a proof-failure label to the opened PR/MR (best-effort; must never throw). */
  addFailureLabel(prUrl: string, kind: ProofFailureKind): Promise<void>;
  /**
   * Flag the opened PR/MR as touching gate config. Unlike addFailureLabel this is NOT best-effort:
   * the label IS the gate a human review keys off (GATE_CONFIG_REVIEW_INSTRUCTION in pr-review.ts /
   * mr-review.ts), so a failed flip must throw rather than hand back an unflagged PR. A no-op on a
   * host that has no labelable review surface.
   */
  addGateConfigLabel(prUrl: string): Promise<void>;
  /**
   * Snapshot the draft before publishing a blocking review. The returned function hands it to revise (`needs revision` and
   * `taskcell:needs-human-review`, written with the push credential). Never throws; a host without revise omits it.
   */
  prepareBlockedHandoff?(prUrl: string, commentBody: string): Promise<(() => Promise<boolean>) | undefined>;
  /** True when the PR this host opens is factory-authored and the hand-off has its push PAT: only then may a blocked PR be forced to draft. */
  blockedHandoffReady?(): boolean;
}

const none = async (): Promise<void> => undefined;

/** No review host: the result is a local branch, so there is no verdict to post and nothing to label. */
export const localReviewHost: ReviewHost = { kind: 'local', newPrTarget: () => ({ kind: 'local-branch' }), publishVerdict: none, addFailureLabel: none, addGateConfigLabel: none };

/** Per-source seam (the issue tracker): fetch/prepare, extra secrets, id derivation, stage set, extra variables, PR link-back. */
export interface Tracker {
  /** Fetch the task. Runs on the host. */
  prepare(issueRef: string): Promise<{ task: Task }>;
  /** Extra sandbox secrets merged in before agent secrets (e.g. LINEAR_API_KEY). */
  secrets?: Record<string, string>;
  /** Derive the worktree/task id from the fetched task. */
  taskId(task: Task): string;
  /** Base pipeline stages (canonical, or implementer-swapped for Linear). */
  stages(): PipelineStage[];
  /** Extra prompt variables (e.g. ISSUE for Linear). */
  variables?(issueRef: string, task: Task): Record<string, string>;
  /** Whether the review body should include source-control auto-close syntax for this task id. */
  closeIssueOnMerge?: boolean;
  /**
   * Surface a secret-scan block on the source issue (label + masked comment). Best-effort: must
   * never throw (mirrors addFailureLabel). Called for BOTH the findings block and the scan-error
   * precautionary block.
   */
  signalSecretBlock(issueRef: string, task: Task, block: SecretBlock): Promise<void>;
  /**
   * Surface a "base branch is red" notice (pre-rendered by the caller via `baseRedBlock`) on the
   * source issue: the baseline verify command already failed on the base commit, before the
   * implementer ran, so no implement run was started. A plain comment/note, no label: a red base is
   * not a held issue, and the body itself asks for the trigger label to be re-applied once the base
   * is green. Best-effort: must never throw (mirrors signalSecretBlock).
   */
  signalBaseRed(issueRef: string, task: Task, body: string): Promise<void>;
  /** Say on the task why a flow ended without a PR (`body` is publish-safe). Best-effort: must never throw. */
  signalFlowEnd(issueRef: string, task: Task, body: string): Promise<void>;
  /**
   * Present: the task's `flow:<name>` label picks its flow. Called when it names no runnable flow: say why on the
   * task and mark it `needs info`. Best-effort: must never throw.
   */
  refuseFlowLabel?(issueRef: string, task: Task, problem: string): Promise<void>;
  /** The `flow:` labels that count: those applied by someone with write access. Absent: all of them. */
  trustedFlowLabels?(issueRef: string, labels: string[]): Promise<string[]>;
  /** Forge CI lookup for the base SHA: green there lets the run skip its own baseline verify. Absent for Linear/local. */
  baseCi?: ForgeCi;
  /** Where a flow's stage gate posts its question and reads the answer. Absent: the source cannot pause a run. */
  gate?: GateStore;
  /** Write the PR link back onto the source issue. */
  linkPr(issueRef: string, task: Task, prUrl: string): Promise<void>;
}

/** Shared result shape for all source-backed issue runners. */
export interface RunIssueResult {
  task: Task;
  /** A stage gate stopped the run, or it still waits for an answer: nothing was delivered. */
  parked?: true;
  /** Set with `parked`: the `flow:` label named no runnable flow, so nothing ran. */
  unknownFlow?: true;
  /** A flow stage chose `end`: the reason. Nothing was delivered. */
  ended?: string;
  /** Absent when the agent produced no changes (no PR opened). */
  prUrl?: string;
  /** A `local` delivery: the branch that holds the committed result. */
  branch?: string;
  /** True when a PR was withheld because the secret scan flagged the outgoing diff — NOT "no changes". */
  secretBlocked?: boolean;
  /** True when the run stopped before implementing because the base branch is already red — NOT "no changes". */
  baseRed?: boolean;
  /** True when a result was delivered (a PR or a local branch) but its verify command failed. */
  verificationFailed?: boolean;
  /** True when the implementer stopped before signalling it was done (e.g. it asked a question): the result is partial. */
  implementerIncomplete?: boolean;
}

/** Read the local --spec-file eagerly with a clear error — an ENOENT deep inside a run is not actionable. */
async function readSpecFile(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (cause) {
    throw new Error(`--spec-file: cannot read ${path}: ${String(cause)}`);
  }
}

/** What the task's `flow:` labels say: the flow they pick, or why they cannot pick one. Neither: no label counts. */
export interface LabelChoice {
  flow?: string;
  problem?: string;
  /** The verified document of a repo flow: the run uses it instead of reading the checkout again. */
  doc?: FlowDoc;
  /** `flow:` labels that do not count, until the run has reported them. */
  ignored?: string[];
}

async function chooseLabelFlow(issueRef: string, task: Task, deps: RunIssueDeps, tracker: Tracker): Promise<LabelChoice> {
  const present = task.labels.filter((l) => l.startsWith(FLOW_LABEL_PREFIX));
  if (present.length === 0) return {};
  const counted = tracker.trustedFlowLabels === undefined ? present : await tracker.trustedFlowLabels(issueRef, present);
  const ignored = present.filter((l) => !counted.includes(l));
  if (ignored.length > 0) console.log(`taskcell: ${issueRef} ignored ${ignored.join(', ')}: not applied by someone with write access`);
  const skipped = ignored.length > 0 ? { ignored } : {};
  const names = flowsFromLabels(counted);
  const flow = names[0];
  if (flow === undefined) return skipped;
  if (names.length > 1) {
    const all = (await availableFlows(deps.repoPath)).join(', ');
    return { ...skipped, problem: `more than one flow label: ${names.map((n) => `flow:${n}`).join(', ')} — choose one of: ${all}` };
  }
  // Before the resolvability check: a flow the checkout lacks but the default branch has means a stale checkout, not a
  // bad label. A stale checkout fails the run, as it does for the app.json default.
  const doc = await deps.assertLabelFlow?.(flow);
  try {
    await assertFlowResolvable(flow, deps.repoPath);
  } catch (error) {
    if (error instanceof FlowError) return { ...skipped, problem: error.message };
    throw error;
  }
  return { ...skipped, flow, ...(doc ? { doc } : {}) };
}

/**
 * Shared pipeline body for GitHub and Linear issue runners, parameterised by a Tracker and a ReviewHost. A model
 * pool whose entry hits a provider limit is re-run on the next entry, then on the fallback chain; the
 * limit escapes (as today) only once every entry the stage can use is out.
 */
export async function runSourcedIssue(
  issueRef: string,
  configuredDeps: RunIssueDeps,
  tracker: Tracker,
  host: ReviewHost,
): Promise<RunIssueResult> {
  // Entries that hit a limit during this run: skipped by the next attempt even when the cool-down file cannot be written.
  const exhausted = new Set<string>();
  // Every run writes one `assigned` line on entry, before preflight (unless triageAgentRun already wrote it); one that ends
  // before the implementer starts also writes `assignment_stopped` under the same taskId (best-effort telemetry; no stop
  // line when the assigned line could not be written).
  const taskId = issueRef;
  const assigned =
    configuredDeps.assignmentRecorded === true ||
    (await persistAssigned(configuredDeps.repoPath, { taskId, issue: issueNumberOf(issueRef), trigger: configuredDeps.triggerLabel }).catch(() => false));
  let runStarted = false;
  let implementerStarted = false;
  const stop = async (reason: string): Promise<void> => {
    if (assigned && !implementerStarted) await persistAssignmentStopped(configuredDeps.repoPath, { taskId, reason }).catch(() => undefined);
  };
  // The default flow is looked up once per run: every retry attempt reuses it, so none can switch flows mid-run.
  const lookup = configuredDeps.repoDefaultFlow;
  let defaultFlow: Promise<DefaultFlow | undefined> | undefined;
  const runDeps: RunIssueDeps = lookup === undefined ? configuredDeps : { ...configuredDeps, repoDefaultFlow: () => (defaultFlow ??= lookup()) };
  // Its stages too: a retry must not re-read a flow file the checkout changed after the first attempt.
  let baseStages: ReturnType<typeof resolveBaseStages> | undefined;
  const stagesOnce: typeof resolveBaseStages = (...args) => (baseStages ??= resolveBaseStages(...args));
  // And the flow labels: checked once, so a retry cannot refuse or change a run that already started.
  const labelMemo = configuredDeps.labelMemo ?? {};
  const labelChoiceOnce: typeof chooseLabelFlow = (...args) => (labelMemo.choice ??= chooseLabelFlow(...args));
  const gateMemo = configuredDeps.gateMemo ?? {};
  const recordGateFailure = tracker.gate === undefined ? undefined : await watchGateFailure(issueRef, tracker.gate, gateMemo, configuredDeps);
  try {
    const result = await withLimitRetries(issueRef, runDeps, (deps) =>
      runSourcedIssueAttempt(
        issueRef,
        {
          ...deps,
          onEvent: (e) => {
            if (e.type === 'run-start') runStarted = true;
            if (e.type === 'stage-start' && e.name === STAGE.IMPLEMENTER) implementerStarted = true;
            deps.onEvent?.(e);
          },
        },
        tracker,
        host,
        exhausted,
        stagesOnce,
        labelChoiceOnce,
        gateMemo,
      ),
    );
    if (result.baseRed === true) await stop('preflight failure: base branch red');
    if (result.parked === true) await stop(result.unknownFlow === true ? 'unknown flow label' : 'waiting at a stage gate');
    if (result.ended !== undefined) await stop('flow ended without a change');
    return result;
  } catch (error) {
    await recordGateFailure?.(error);
    await stop(`${runStarted ? 'crash' : 'preflight failure'}: ${failureReason(error)}`);
    throw error;
  }
}

async function runSourcedIssueAttempt(
  issueRef: string,
  attemptDeps: RunIssueDeps,
  tracker: Tracker,
  host: ReviewHost,
  exhausted: Set<string>,
  stagesOnce: typeof resolveBaseStages,
  labelChoiceOnce: typeof chooseLabelFlow,
  gateMemo: GateMemo,
): Promise<RunIssueResult> {
  // The run's own proxy credential: a `watch` worker's runs share one enclave proxy, each reports only its own refusals.
  const scoped = attemptDeps.sandboxContext !== undefined ? { ...attemptDeps, sandboxContext: scopeToRun(attemptDeps.sandboxContext) } : attemptDeps;
  // The project's allowed hosts, read now: an owner's approval or removal applies to this run, not just the worker's next start.
  await applyProjectEgress(scoped.sandboxContext, scoped.repoPath);
  // Stamp usage and release this run's allowances on every exit path, so the shared proxy never holds a finished run's grants.
  try {
    const named = flowOf(scoped.planIsDefault === true ? { ...scoped, plan: false } : scoped);
    // Only a label can pick the flow of an unnamed run before the default does, so only then is the task fetched first.
    const early = named === undefined && tracker.refuseFlowLabel !== undefined ? await tracker.prepare(issueRef) : undefined;
    const label = early === undefined ? {} : await labelChoiceOnce(issueRef, early.task, scoped, tracker);
    if (early !== undefined && label.problem !== undefined) {
      console.log(`taskcell: ${issueRef} not run: ${label.problem}`);
      scoped.onEvent?.({ type: 'warning', message: `not run: ${label.problem}` });
      await tracker.refuseFlowLabel!(issueRef, early.task, label.problem);
      return { task: early.task, parked: true, unknownFlow: true };
    }
    const labelFlow = label.flow;
    const appDefault = named === undefined && labelFlow === undefined ? await scoped.repoDefaultFlow?.() : undefined;
    const repoFlow = named === undefined && labelFlow === undefined ? appDefault?.flow ?? flowOf(scoped) : undefined;
    const flowSource: FlowSource = named !== undefined ? 'input' : labelFlow !== undefined ? 'label' : repoFlow !== undefined ? 'app.json' : 'built-in';
    const picked = labelFlow ?? repoFlow;
    const deps: RunIssueDeps = { ...scoped, flowSource, ...(picked !== undefined ? { flow: picked } : {}) };
    console.log(`taskcell: ${issueRef} flow ${flowOf(deps) ?? 'default'} (from ${flowSource})`);
    // Named-flow dispatch, resolved FIRST: a flow typo must fail before the tracker fetch, the
    // provider proxies, and the sandbox spin-up (the CLI mirror of the sidecar fail-fast, S5 D6).
    // `--flow <name>` selects a FLOWS builder or a repo `.taskcell/flows/*.hcl` flow; `--plan` is
    // the back-compat alias for flow 'plan'.
    const baseStages = await stagesOnce(flowOf(deps), deps.repoPath, tracker, deps.customProviders, deps.allowFlowRefs, label.doc ?? appDefault?.doc);
    // Every source gets the same skills: the --skills dir plus the repo's own .github/vanguard-skills/.
    const [{ task: preparedTask }, skills] = await Promise.all([early ?? tracker.prepare(issueRef), skillRegistryForRun(deps.skillsDir, deps.repoPath)]);
    gateMemo.taskId = tracker.taskId(preparedTask);
    gateMemo.gated = baseStages.some((s) => s.gate !== undefined);
    // Only a gated flow reads the gate state: a flow without gates runs exactly as before.
    const opened = gateMemo.gated && tracker.gate !== undefined
      ? await openGate(tracker.gate, issueRef, preparedTask)
      : undefined;
    if (opened === 'waiting') {
      console.log(`taskcell: ${issueRef} still waits for an answer from someone with write access; not run`);
      deps.onEvent?.({ type: 'warning', message: 'still waits for an answer from someone with write access; not run' });
      return { task: preparedTask, parked: true };
    }
    // After the waiting check: a run that does not start uses no flow. The labels are checked once per run, so is this.
    if (label.ignored !== undefined) {
      const names = label.ignored.join(', ');
      delete label.ignored;
      const message = `ignored ${names} (not applied by someone with write access); used the ${flowOf(deps) ?? 'default'} flow (from ${flowSource}) instead`;
      deps.onEvent?.({ type: 'warning', message });
      // White-label runs keep the automation invisible in the client repo. Indented: the label text stays literal.
      if (deps.commitAuthor === undefined) await tracker.signalFlowEnd(issueRef, preparedTask, `**Taskcell ignored a flow label.**\n\n    ${message}`);
    }
    const gate = opened === 'stale' ? undefined : opened;
    if (opened === 'stale') gateMemo.restarted = TASK_CHANGED;
    // The gate's own comments hold recorded state, not discussion: they never reach a prompt or the spec reader.
    const fetchedTask = preparedTask.comments.some((c) => isGateComment(c.body))
      ? { ...preparedTask, comments: preparedTask.comments.filter((c) => !isGateComment(c.body)) }
      : preparedTask;
    const cooldowns = await readCooldowns(deps.repoPath).catch(() => new Map<string, Date>());
    const plan = await planIssueRun({
      fetchedTask,
      deps,
      baseStages,
      tracker,
      skillIds: skills.ids(),
      ...(deps.specFile !== undefined ? { specFileText: await readSpecFile(deps.specFile) } : {}),
      cooldowns,
      exhausted,
    });
    for (const warning of plan.warnings) console.warn(warning);
    for (const line of plan.logs) console.log(line);
    // One credential context for the whole run: every provider key reader (agents, rotation, fork scorer,
    // difficulty probe) and every secret gate/redaction takes it from here.
    const session = await openAgentSession({
      choice: plan.choice,
      repoPath: deps.repoPath,
      usageCap: 'stages',
      ...(deps.auth !== undefined ? { auth: deps.auth } : {}),
      ...(deps.sandboxContext !== undefined ? { sandboxContext: deps.sandboxContext } : {}),
      ...(deps.pnpmStore !== undefined ? { pnpmStore: deps.pnpmStore } : {}),
      ...(tracker.secrets !== undefined ? { secrets: tracker.secrets } : {}),
    });
    // The session owns the provider sidecars, sandbox and context: closed on every exit path below.
    try {
      const result = await executeIssueRun({ issueRef, plan, session, skills, tracker, host, exhausted, ...(gate !== undefined ? { resume: gate } : {}), ...(gate === undefined && gateMemo.restarted !== undefined ? { gateRestart: gateMemo.restarted } : {}), onGateRestart: (why) => { gateMemo.restarted = why; } });
      if (gate !== undefined && result.parked !== true && result.secretBlocked !== true && result.baseRed !== true) {
        // The result is already delivered: a failed close must not turn it into a failed run.
        await tracker.gate!.close(issueRef).catch((error: unknown) => console.warn(`taskcell: ${issueRef} could not close its flow gate: ${failureReason(error)}`));
      }
      return result;
    } finally {
      await session.close();
    }
  } finally {
    await finishRunProjectEgress(scoped.sandboxContext, scoped.repoPath);
  }
}
