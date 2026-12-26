import { loadGateConfig } from '../context/gate-config.js';
import { clearStageMarker, writeStageMarker } from '../core/run-stage-marker.js';
import { reviewVerdictLine, reviewVerdictOf } from '../pipeline/review-verdict.js';
import { trustedSpecText, isTrustedComment } from '../tasks/comment-trust.js';
import { taskToVariables } from '../tasks/fetcher.js';
import { escapePromptTags, neutralizeMentions, neutralizePromptTags } from '../context/escape.js';
import { hasLabel } from '../core/labels.js';
import { limitPolicy } from './limit-policy.js';
import type { AgentSession } from './agent-session.js';
import { probeTaskDifficulty, decisionProbeConfig } from '../core/decision-probe.js';
import { applyReviewTier, reviewTierConfig, selectReviewTier, tierReviewModel, withTierReviewModel } from '../core/review-tier.js';
import { failureReason, FlowTransitionError, TaskcellError } from '../core/errors.js';
import { inTransition } from '../flows/next.js';
import { entryKey } from '../core/model-pool.js';
import type { StagePick } from './model-pool-routing.js';
import { decisionDiffScorer } from '../evals/decision-judge.js';
import { hasSpecTag } from '../tasks/triage.js';
import { sandboxComplete, STAGE } from '../pipeline/pipeline.js';
import { buildReviewerAttribution, hasBlockingFinding } from '../pipeline/review-publish.js';
import { buildMainLoopReviewComment } from './pr-review.js';
import { captureDiff, discardChanges, gateAsk, gateRecord, planResume, restoreChanges, withGatePrompts, type OpenGate } from './stage-gate.js';
import { runGatedStages, loopNote, deliveryDecision, implementerDeviationTable } from './issue-gate.js';
import { generateGuidedReview } from './guided-review.js';
import { beginRun, persistDecisionProbe, type OmitDiff } from '../core/run-store.js';
import { proxyCredential } from '../sandbox/llm-proxy.js';
import type { ProxyCredential } from '../sandbox/llm-proxy.js';
import { runRefusals } from '../sandbox/egress-refusals.js';
import type { EgressRefusal } from '../sandbox/egress-refusals.js';
import type { RunSkills } from '../core/run-store.js';
import type { SecretBlock } from '../core/secret-scan.js';
import { redactForPublish } from '../core/secret-scan.js';
import { appendStepSummary, authFallbackNotice } from '../core/step-summary.js';
import { emitFallbackWarning, fallbackReviewNote, outcomeFailureKind } from '../core/primary-failure.js';
import type { StepSummary, StepSummaryExit } from '../core/step-summary.js';
import { loadRetrospectiveMemory, refreshRetrospectiveMemory } from '../core/retrospective-memory.js';
import { resolveVerifyCommand, renderVerificationFeedback, proofBlock, verifySkippedBlock, baseRedBlock } from '../pipeline/verify.js';
import { reviseVerifyInstruction, verifyInstruction } from '../pipeline/verify-prompt.js';
import { gateChangedFilesEnv } from '../core/gate-scope.js';
import { resolveBaselineVerify } from '../pipeline/baseline-verify.js';
import { resolveAndRunVisualProof, visualProofBlock } from '../pipeline/visual-proof.js';
import { reviewRequestBody } from './review-body.js';
import { prNotesSection, prSummarySection, prSummaryText, withPrSummary } from './pr-notes.js';
import { SANDBOX_WORKDIR, gitHostScreens, sandboxBaseCheckout, sandboxCapture, screensSection } from './ui-screens.js';
import { testWeakeningWarningBlock } from '../pipeline/test-weakening.js';
import { deliverChange, conventionalPrTitle } from './deliver-change.js';
import {
  parseSpecManifest,
  primaryModuleScope,
  renderDeviationTable,
  commitLeakWarningBlock,
  prBodyGapWarningBlock,
} from '../pipeline/conformance-gate.js';
import { scanOutgoingForSecrets } from './deliver-change.js';
import type { StageOutcome } from '../pipeline/pipeline.js';
import type { RunEvent } from '../pipeline/events.js';
import type { SkillRegistry } from '../context/skill-registry.js';
import { REVIEW_TIER, MAX_REPAIR_ITERATIONS, branchIdFromTaskId, planIssuePipeline, planIssueSkills, resolveForkScorerConfig, tierPick } from './run-plan.js';
import type { IssueRunPlan } from './run-plan.js';
import type { ReviewHost, RunIssueResult, Tracker } from './source-adapter.js';

/** A stage's reason is agent-written text bound for public surfaces: no secrets, mentions or forged markers. */
const publicReason = (reason: string, secretValues: readonly string[]): string =>
  neutralizeMentions(neutralizePromptTags(redactForPublish(reason, secretValues)));

/** The run-summary lines of a branching flow: the path taken, then each choice and its reason. */
function flowPathNotes(outcomes: readonly StageOutcome[], secretValues: readonly string[]): string[] {
  return [
    `path: ${[...new Set(outcomes.map((o) => o.name))].join(' → ')}`,
    ...outcomes.flatMap((o) => o.choice === undefined ? [] : [`${o.name} chose ${o.choice.to}: ${publicReason(o.choice.reason, secretValues)}`]),
  ];
}

/** Issue label that skips the base-red check: the task is meant to fix the red base. */
export const BASE_RED_OK_LABEL = 'taskcell:base-red-ok';
/** A verify command that installs its dependencies before running anything (the auto-detected JS shape). */
const SELF_INSTALLING_VERIFY_RE = /^\s*(?:(?:pnpm|yarn|npm) install --frozen-lockfile|npm ci|npm install --no-package-lock)\s*&&/;

/**
 * Conventional-Commits-safe commit message for white-label mode: `<type>(<scope>)?: <lower-case
 * subject> (#<issue>)` with a header ≤100 chars. Reuses `conventionalPrTitle` so a title that already
 * carries a type (e.g. `refactor(hub): …`) keeps it instead of getting a second `feat: ` prefix.
 * Lower-casing the whole subject is the reliable way to pass commitlint's `subject-case` (never
 * sentence/start/pascal/upper-case); the trailing `#<n>` satisfies task-number rules.
 */
export function conventionalCommitMessage(title: string, taskId: string, opts: { bugLabel?: boolean } = {}): string {
  const prefixed = conventionalPrTitle(title, opts);
  const suffix = ` (#${branchIdFromTaskId(taskId)})`;
  const subject = prefixed.toLowerCase().replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim();
  const room = 100 - suffix.length;
  const clipped = subject.length > room ? subject.slice(0, room).trimEnd() : subject;
  return `${clipped}${suffix}`;
}

const pinnedName = (p: string | { name: string } | undefined): string | undefined => (typeof p === 'string' ? p : p?.name);

/**
 * Per stage that ran: the provider/model actually used and why it was picked (rotation, skip after a
 * limit, fallback, label, flow pin, or plain config). Written to every stage record of the run so
 * `taskcell stats` can compare a cheaper entry on cost, gate pass rate, verdict and revise rounds.
 */
export function stagePicks(
  outcomes: readonly StageOutcome[],
  picks: Readonly<Record<string, StagePick>>,
  primaryName: string,
  labelModel?: string,
): Record<string, StagePick> {
  const out: Record<string, StagePick> = {};
  for (const o of outcomes) {
    const provider = o.providerName ?? primaryName;
    const model = o.model;
    const own = picks[o.name];
    if (own !== undefined && own.provider === provider) {
      out[o.name] = { provider, ...(model !== undefined ? { model } : {}), pick: own.pick, ...(own.skipped !== undefined ? { skipped: own.skipped } : {}) };
      continue;
    }
    const tier = REVIEW_TIER.has(o.name) && picks.reviewer !== undefined && picks.reviewer.provider === provider ? picks.reviewer : undefined;
    const fell = picks.fallback !== undefined && provider === picks.fallback.provider && provider !== primaryName;
    const pick = fell
      ? picks.fallback!.pick
      : tier !== undefined
        ? tier.pick
        : provider === primaryName && picks.implementer !== undefined && (model === undefined || model === picks.implementer.model)
          ? picks.implementer.pick
          : labelModel !== undefined && model === labelModel
            ? 'label'
            : 'config';
    // A stage rescued in-run by the fallback names the primary that hit its limit; a re-routed run names the entries it passed over.
    const skipped = fell
      ? [{ entry: entryKey(picks.implementer ?? { provider: primaryName }), ...(o.primaryLimitResetAt !== undefined ? { until: o.primaryLimitResetAt } : {}) }]
      : (pick === 'skip-limit' || pick === 'fallback') && provider === primaryName ? picks.implementer?.skipped : undefined;
    out[o.name] = { provider, ...(model !== undefined ? { model } : {}), pick, ...(skipped !== undefined ? { skipped } : {}) };
  }
  return out;
}

/** What {@link executeIssueRun} runs against: the decided plan, an open agent session (sandbox included), the adapters. */
export interface IssueRunExecution {
  issueRef: string;
  plan: IssueRunPlan;
  /** Provider sidecars, sandbox and credential context; the caller closes it. */
  session: Pick<AgentSession, 'agents' | 'credentials' | 'prepare'>;
  /** The installed skill registry the sandbox is given. */
  skills: SkillRegistry;
  tracker: Tracker;
  host: ReviewHost;
  /** Pool entries that hit a limit during this run: filled here, read by the next attempt. */
  exhausted: Set<string>;
  /** An answered stage gate this run resumes from. */
  resume?: OpenGate;
  /** Why an earlier stage gate was dropped: this run starts from the first stage and says so. */
  gateRestart?: string;
  /** Told when this run drops the gate it was to resume from, so a retry can still say why. */
  onGateRestart?: (why: string) => void;
}

/**
 * Execute a decided plan: build the worktree, run the stages, gate, deliver, and link the result back
 * through the tracker and review host. Nothing here chooses a model, flow, skill or base branch.
 */
export async function executeIssueRun(run: IssueRunExecution): Promise<RunIssueResult> {
  const { issueRef, plan, session, skills, tracker, host, exhausted } = run;
  const { task, runTaskId, whiteLabel, labelModel, deps, routing, recordedPicks, flow, baseBranch } = plan;
  const { agents, credentials } = session;
  /** The provider a stage actually runs on: its pool pick, else its own pinned provider (reviewer, flow stage), else the implementer's. */
  const stageProvider = (stage: string): string =>
    tierPick(plan, stage, agents.agent.name)?.provider
    ?? (REVIEW_TIER.has(stage) ? agents.reviewAgent?.name : pinnedName(plan.flowPools.stages.find((s) => s.name === stage)?.provider))
    ?? agents.agent.name;
  const limits = limitPolicy({
    repoPath: deps.repoPath,
    picks: { stage: (stage) => tierPick(plan, stage, agents.agent.name), implementer: routing.picks.implementer, fallback: routing.picks.fallback },
    stageProvider,
    reroute: (out) => {
      const next = plan.reroute(out);
      return [next.routing.picks.implementer, next.routing.picks.reviewer, ...Object.values(next.flowPools.picks)];
    },
    ...(deps.credentialRotation !== undefined ? { rotation: deps.credentialRotation } : {}),
    ...(deps.onCredentialCooled !== undefined ? { onCredentialCooled: deps.onCredentialCooled } : {}),
    exhausted,
    persistStop: () => persistProviderStop?.() ?? Promise.resolve(),
  });
  const { notes: skillNotes, record: skillsRecord } = planIssueSkills(plan, {
    agent: agents.agent.name,
    ...(agents.reviewAgent !== undefined ? { reviewAgent: agents.reviewAgent.name } : {}),
    ...(agents.fallbackAgent !== undefined ? { fallbackAgent: agents.fallbackAgent.name } : {}),
  });
  for (const note of skillNotes) console.log(`taskcell: ${task.id} ${note}`);
  // A decision-model fork scorer needs credentials; resolve them BEFORE the sandbox is built so a
  // missing key fails in a second, not after a full implementer run.
  const forkScore =
    deps.forkN !== undefined && deps.forkScorer === 'decision' ? decisionDiffScorer(resolveForkScorerConfig(whiteLabel, credentials.env), deps.signal !== undefined ? { signal: deps.signal } : {}) : undefined;
  // Lessons are picked by the files the spec plans to change as well as the paths the issue names;
  // the ids actually injected (first delivery + gate repairs) land on the run record.
  const lessonIds = new Set<string>();
  const trust = { allowedAuthors: deps.feedbackAuthors, issueAuthor: task.author };
  const specText = trustedSpecText(task, trust);
  const manifest = parseSpecManifest(specText);
  const plannedFiles = manifest?.files?.map((x) => x.path);
  const retrospectiveMemory = await loadRetrospectiveMemory(deps.repoPath, {
    taskText: `${task.title}\n${task.description}`,
    ...(plannedFiles !== undefined ? { files: plannedFiles } : {}),
    onLessons: (ids) => ids.forEach((id) => lessonIds.add(id)),
  });
  // Log-only difficulty probe (decision model, opt-in via env): kicked off here so its round trip
  // hides under sandbox + worktree provisioning; awaited once the pipeline is assembled. Recorded
  // next to the run so stats can later tell whether it predicts repairs/escalation. Never routes.
  const probePromise = probeTaskDifficulty(task, labelModel ?? deps.providerModel, {
    config: decisionProbeConfig(credentials.env, { whiteLabel }),
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
  });
  let resume = run.resume;
  let gateRestart = run.gateRestart;
  let prior: ReturnType<typeof planResume>;
  let replayed: readonly StageOutcome[] = [];
  const stageAgentNames = plan.flowPools.stages.flatMap((s) => (s.provider !== undefined ? [s.provider.name] : []));
  const ctx = await session.prepare(
    {
      taskId: runTaskId,
      localRepoPath: deps.repoPath,
      ...(agents.reviewAgent !== undefined ? { reviewAgentName: agents.reviewAgent.name } : {}),
      ...(agents.fallbackAgent !== undefined ? { fallbackAgentName: agents.fallbackAgent.name } : {}),
      ...(stageAgentNames.length > 0 ? { stageAgentNames } : {}),
      // Cut from origin's copy of the base when it is ahead of the local one (on Actions the checkout is
      // the event SHA and main may already have moved), so the sandbox, verification and review see the
      // tree the PR will land on (#423). A reused branch keeps its own history.
      baseBranch,
      start: deps.reuse === true ? 'reuse' : 'base',
      ...(deps.keepLocalIfAhead !== undefined ? { keepLocalIfAhead: deps.keepLocalIfAhead } : {}),
      ...(whiteLabel ? { branchPrefix: 'feat/', branchId: branchIdFromTaskId(runTaskId) } : {}),
    },
    { skills },
  );
  ctx.gateConfig = await loadGateConfig(deps.repoPath, baseBranch);
  ctx.ruleFiles = ctx.gateConfig.ruleFiles;
  if (ctx.gateConfig.ruleFilesFallback !== undefined) ctx.ruleFilesFallback = ctx.gateConfig.ruleFilesFallback;
  let outcomes: StageOutcome[] = [];
  const skippedLimits: { name: string; primaryLimitResetAt: string }[] = [];
  // This run's refused egress destinations (its own proxy credential, see scopeToRun), masked for publishing.
  // Read fresh at every write; a list the proxy cannot complete is marked incomplete, never shown as a plain (empty) list.
  const egressRefusals = async (): Promise<{ egressRefused?: EgressRefusal[]; incomplete?: string }> => {
    const refusals = await runRefusals(deps.sandboxContext, credentials.secretValues());
    if (refusals.incomplete !== undefined) console.warn(`taskcell: ${task.id} egress: the refused-host list may be incomplete: ${refusals.incomplete}`);
    return refusals;
  };
  // The read the last record write used: the job summary reuses it, so the summary and the hub's record never disagree.
  let recordedRefusals: ReturnType<typeof egressRefusals> | undefined;
  const notes = [...skillNotes, ...(deps.credentialName !== undefined ? [`credential: ${deps.credentialName}`] : [])];
  // On Actions each run leaves one block in the job's Summary tab, built from the same outcomes as
  // the run record + metrics.jsonl so the two never disagree. No GITHUB_STEP_SUMMARY ⇒ no-op.
  const stepSummary = async (exit: StepSummaryExit, extra: Pick<StepSummary, 'prUrl' | 'error' | 'omitDiff'> = {}): Promise<void> => {
    const model = outcomes.find((o) => o.name === STAGE.IMPLEMENTER)?.result.model ?? labelModel ?? deps.providerModel;
    // Same snapshot as the record this exit wrote; read fresh only when no record was written (an early error exit).
    const { egressRefused, incomplete } = await (recordedRefusals ?? egressRefusals());
    if (egressRefused !== undefined) console.log(`egress: refused ${egressRefused.map((r) => `${r.target} (${r.count}x)`).join(', ')} — not on the allowlist`);
    return appendStepSummary(process.env.GITHUB_STEP_SUMMARY, {
      ...(egressRefused !== undefined ? { egressRefused } : {}),
      ...(incomplete !== undefined ? { egressRefusedIncomplete: incomplete } : {}),
      taskId: task.id,
      flow: flow ?? 'default',
      ...(deps.flowSource !== undefined ? { flowSource: deps.flowSource } : {}),
      provider: agents.agent.name,
      ...(model !== undefined ? { model } : {}),
      outcomes,
      exit,
      ...(notes.length > 0 ? { notes } : {}),
      secretValues: credentials.secretValues(),
      ...extra,
    });
  };
  let reviewTier: string | undefined;
  // What a failed choice's records were written with, for the error summary.
  let failedChoiceOmit: OmitDiff | undefined;
  let markerWrites = Promise.resolve();
  let activeStage = 'run';
  let persistProviderStop: (() => Promise<void>) | undefined;
  try {
    if (labelModel !== undefined) {
      console.log(`taskcell: ${task.id} pins the implementer model to ${labelModel} via label (overrides --provider-model)`);
    }
    // The host decides "is there a spec?": a trusted comment carrying the tag. Without one the
    // assembler leaves the conformance stage out (the agent session would only write "skipped").
    const hasSpec = hasSpecTag(specText);
    const probe = await probePromise;
    // Opt-in review tier from the probe score; a missing/low-confidence score keeps the default.
    const tierConfig = reviewTierConfig(credentials.env);
    const tierChoice = tierConfig !== undefined ? selectReviewTier(probe) : undefined;
    const tier = tierChoice?.tier;
    const flowHasConformance = plan.flowPools.stages.some((s) => s.name === STAGE.CONFORMANCE);
    const tierDeps = applyReviewTier(deps, tier, tierConfig, {
      hasReviewer: plan.flowPools.stages.some((s) => s.name === STAGE.REVIEWER),
      hasConformance: flowHasConformance,
    });
    const tiered = withTierReviewModel(planIssuePipeline({ ...plan, deps: tierDeps }, agents, hasSpec), tierReviewModel(tier, tierConfig), STAGE.REVIEWER);
    // An approve gate keeps its stage on the cheap tier: dropping it would deliver without the approval.
    let pipeline = tier === 'cheap' ? tiered.filter((s) => s.name !== STAGE.CONFORMANCE || (s.gate !== undefined && 'approve' in s.gate) || inTransition(s, tiered)) : tiered;
    const flowName = flow ?? 'default';
    if (pipeline.some((s) => s.gate !== undefined) && (tracker.gate === undefined || whiteLabel)) {
      throw new TaskcellError(`flow "${flowName}" has a stage gate, which needs a GitHub issue or a hub-board task and cannot be used with --commit-author`);
    }
    if (tiered.some((s) => s.loop !== undefined) && !pipeline.some((s) => s.loop !== undefined)) notes.push('loop: not run, the cheap review tier drops its only stage');
    if (tierChoice !== undefined) {
      reviewTier = tierChoice.tier;
      notes.push(`review tier: ${tierChoice.tier} (${tierChoice.reason})`);
      console.log(`taskcell: ${task.id} review tier ${tierChoice.tier}: ${tierChoice.reason}`);
    }
    if (probe !== undefined && deps.signal?.aborted !== true) {
      await persistDecisionProbe(deps.repoPath, runTaskId, probe).catch(() => undefined);
      console.log(
        `taskcell: ${task.id} difficulty probe (${probe.model}, ${probe.latencyMs}ms): first-try ${probe.completesFirstTry.toFixed(2)}, difficulty ${probe.difficulty.toFixed(2)}/4, spec clear ${probe.specClear.toFixed(2)}`,
      );
    }
    // A conformance stage's narrative rides on the reviewer verdict comment (publishReviewVerdict
    // appends it as a `## Conformance` section). `--conformance` appends the stage to any flow that does
    // not declare its own (a flow's own stays report-only only if its author sets `copyBack: false`), so on
    // a reviewer-less one (flow-b: adversary+repairer) it would run, cost money, and publish nothing.
    // Fail at assembly rather than surface nothing the user explicitly asked for. Giving conformance
    // its own standalone comment would need its own body format + dedupe marker; this error is that TODO.
    const conformanceWanted = tier !== 'cheap' && (tierDeps.conformance === true || flowHasConformance);
    if (conformanceWanted && !pipeline.some((s) => s.name === STAGE.REVIEWER)) {
      throw new Error(
        `--conformance needs a flow with a reviewer stage (its verdict rides on the review comment); flow "${flow ?? 'default'}" has none`,
      );
    }
    if (conformanceWanted && !hasSpec) {
      notes.push('conformance skipped: no spec');
      console.log(`taskcell: ${task.id} conformance skipped: no spec`);
    }
    const imageDigest = await ctx.sandbox.imageDigest?.();
    const runMeta = {
      flow: flow ?? 'default',
      provider: agents.agent.name,
      baseBranch,
      ...(imageDigest !== undefined ? { imageDigest } : {}),
      ...(deps.credentialSource !== undefined ? { credentialSource: deps.credentialSource } : {}),
      ...(deps.credentialName !== undefined ? { credentialName: deps.credentialName } : {}),
      ...(deps.paidFallback !== undefined ? { paidFallback: deps.paidFallback } : {}),
    };
    // Lessons are only all known once the gate repairs have run, so read them at write time.
    const stageMeta = async (): Promise<typeof runMeta & { reviewTier?: string; lessonIds: string[]; skills: RunSkills; maxRepairIterations: number; modelPicks?: Record<string, StagePick>; llmCredential?: ProxyCredential; egressRefused?: EgressRefusal[]; egressRefusedIncomplete?: true; replayed?: readonly StageOutcome[] }> => ({
      ...runMeta,
      ...await (recordedRefusals = egressRefusals()).then(({ egressRefused, incomplete }) => ({ ...(egressRefused !== undefined ? { egressRefused } : {}), ...(incomplete !== undefined ? { egressRefusedIncomplete: true as const } : {}) })),
      ...await proxyCredential(deps.sandboxContext?.llmProxy?.host).then((c) => (c !== undefined ? { llmCredential: c } : {})),
      ...(reviewTier !== undefined ? { reviewTier } : {}),
      ...(replayed.length > 0 ? { replayed } : {}),
      lessonIds: [...lessonIds],
      skills: skillsRecord,
      maxRepairIterations: deps.maxRepairIterations ?? MAX_REPAIR_ITERATIONS,
      ...(routing.pooled || labelModel !== undefined || Object.keys(recordedPicks).length > 0 ? { modelPicks: stagePicks(outcomes, recordedPicks, agents.agent.name, labelModel) } : {}),
    });
    // One RunWriter for the whole run: it owns the timestamp, so proof.json, visual-proof.json and
    // every stage record share one prefix and the hub/desktop readers can match a run's proof to
    // its stage records by name.
    const writer = beginRun(deps.repoPath, runTaskId, undefined, {
      secretEnvVars: credentials.keyEnvNames,
      ...(deps.startedBy !== undefined ? { startedBy: deps.startedBy } : {}),
    });
    const onEvent = (event: RunEvent): void => {
      if (event.type === 'stage-start') activeStage = event.name;
      markerWrites = markerWrites.then(async () => {
        if (event.type === 'stage-start') {
          await writeStageMarker(deps.repoPath, {
            taskId: runTaskId, stage: event.name, index: event.index, of: event.of,
            updatedAt: new Date().toISOString(),
          });
        } else if (event.type === 'run-end' || event.type === 'run-error' || event.type === 'run-cancelled') {
          await clearStageMarker(deps.repoPath, runTaskId);
        }
      }).catch(() => undefined);
      deps.onEvent?.(event);
    };
    persistProviderStop = async (): Promise<void> => {
      // A step after its stage returned (e.g. a repair): a record under that stage's name would overwrite the real one.
      // `after-<stage>` cannot collide with a flow stage name: `lowerFlow` reserves the `after-` prefix on the lowered name.
      const stopped: StageOutcome = {
        name: outcomes.some((outcome) => outcome.name === activeStage) ? `after-${activeStage}` : activeStage,
        result: {
          taskId: runTaskId,
          completed: false,
          exitReason: 'error',
          turns: 0,
          worktreePath: ctx.worktreePath,
          worktreePreserved: false,
          finalText: 'The provider stopped this stage because its usage or rate limit was reached.',
          stoppedBy: 'provider-limit',
        },
      };
      const recorded = outcomes.some((outcome) => outcome.name === activeStage && !outcome.result.completed)
        ? outcomes
        : [...outcomes, stopped];
      await writer.writeStages(recorded.length > 0 ? recorded : [stopped], await stageMeta());
    };
    onEvent({
      type: 'run-start',
      taskId: runTaskId,
      ...runMeta,
      stages: pipeline.map((s) => s.name),
    });
    for (const message of skillNotes) onEvent({ type: 'warning', message });
    // Before implementing: check the base tree's verify command against the base commit (cached by
    // SHA). A gate that is already red there is not this task's fault — starting a repair loop against
    // it would just burn turns on pre-existing failures, so stop here instead (#2024). Skipped on a
    // reused branch: its worktree holds the branch's own prior work, not the base commit, so neither
    // the command nor the verdict would be about the base.
    const verifyOpts = deps.verifyCmd !== undefined ? { cmd: deps.verifyCmd } : {};
    // Only a command that installs its own dependencies first: the base worktree is a fresh copy with
    // no node_modules, so an operator-supplied `pnpm typecheck && pnpm test` (or a bare `pytest`)
    // would fail there on a perfectly green base and stop every task.
    // `taskcell:base-red-ok` on the issue is the escape hatch for tasks whose job IS fixing the red base.
    const skipBaseline = deps.reuse === true || hasLabel(task.labels, BASE_RED_OK_LABEL);
    const resolvedBase = skipBaseline ? undefined : await resolveVerifyCommand(ctx.worktreePath, verifyOpts);
    const baselineCmd = resolvedBase !== undefined && SELF_INSTALLING_VERIFY_RE.test(resolvedBase) ? resolvedBase : undefined;
    // Green forge CI on the base SHA stands in for the baseline run (a fresh runner never hits the SHA cache).
    const forgeGreen = baselineCmd !== undefined ? await tracker.baseCi?.greenOn(ctx.startRef) : undefined;
    if (forgeGreen !== undefined) {
      console.log(`taskcell: ${task.id} baseline taken from ${forgeGreen}; skipping the baseline verify`);
      notes.push(`baseline: taken from ${forgeGreen}`);
    } else if (baselineCmd !== undefined) {
      const verifyCmd = baselineCmd;
      const baselineVerify = await resolveBaselineVerify(deps.repoPath, ctx.startRef, ctx.sandbox, verifyCmd, deps.signal, credentials.secretValues(), await gateChangedFilesEnv(ctx.worktreePath, ctx.baseBranch));
      if (!baselineVerify.passed) {
        console.log(
          `taskcell: ${task.id} base branch is red — \`${verifyCmd}\` already fails on ${ctx.baseBranch}@${ctx.startRef.slice(0, 7)} (exit ${baselineVerify.exitCode}); stopping before implementing instead of starting a repair loop.`,
        );
        console.log(redactForPublish(renderVerificationFeedback(baselineVerify)));
        if (!whiteLabel) await tracker.signalBaseRed(issueRef, task, baseRedBlock(ctx.baseBranch, ctx.startRef, baselineVerify));
        await writer.writeProof(baselineVerify, { baseRed: true });
        // No stage ran, so no record would carry the refusals the baseline verify hit: write one for the hub's run detail.
        // It only carries them: no metrics.jsonl line or trace, so stats do not count a synthetic stage.
        const meta = await stageMeta();
        if (meta.egressRefused !== undefined || meta.egressRefusedIncomplete === true) {
          const finalText = `The base branch is red: \`${verifyCmd}\` already fails on ${ctx.baseBranch}@${ctx.startRef.slice(0, 7)} (exit ${baselineVerify.exitCode}).`;
          await writer.writeStages([{ name: 'baseline', result: { taskId: runTaskId, completed: false, exitReason: 'error', turns: 0, worktreePath: ctx.worktreePath, worktreePreserved: false, finalText } }], { ...meta, withoutMetric: true });
        }
        await stepSummary('base-red', {});
        onEvent({ type: 'run-end' });
        return { task, baseRed: true };
      }
    }
    // The paused run's edits go on top of the clean base only here, once it is certain that the run resumes from them.
    if (resume !== undefined) {
      const planned = planResume(pipeline, flowName, resume, ctx);
      prior = planned !== undefined && await restoreChanges(ctx, resume.record.diff) ? planned : undefined;
      // A copy: the stage runner adds this run's own outcomes to `prior.outcomes`.
      replayed = [...(prior?.outcomes ?? [])];
      if (prior === undefined) {
        gateRestart = planned === undefined ? 'the flow changed since the gate' : 'the recorded changes no longer apply to the base branch';
        await tracker.gate!.restart(issueRef, gateRestart);
        run.onGateRestart?.(gateRestart);
        resume = undefined;
      }
    }
    if (gateRestart !== undefined) notes.push(`gate: not resumed, started from the first stage (${gateRestart})`);
    // One set of prompt variables for the whole run: the final-diff re-review below renders the same
    // reviewer prompt, so it must see the same task.
    const promptVerifyCmd = skipBaseline || resume !== undefined ? await resolveVerifyCommand(ctx.worktreePath, verifyOpts) : resolvedBase;
    // Mutable: the gate refreshes the verify variables, so the reviewer (and the final re-review) see the host gate's result.
    const variables: Record<string, string> = {
      ...taskToVariables(task, { allowedAuthors: deps.feedbackAuthors }),
      ...(tracker.variables?.(issueRef, task) ?? {}),
      RETROSPECTIVE_MEMORY: escapePromptTags(retrospectiveMemory),
      VERIFY_INSTRUCTION: verifyInstruction(promptVerifyCmd),
      NARROW_VERIFY_INSTRUCTION: reviseVerifyInstruction(promptVerifyCmd),
      GATE_RESULT: '',
      DEVIATION_TABLE: '',
      TEST_WEAKENING_JUSTIFICATION: '',
    };
    // Deterministic spec-manifest vs diff conformance gate, joined with the verify command into a
    // single shared-cap repair loop: either gate failing resumes the implementer's own session with a
    // combined gap report (bounded, budget/turn caps already apply to the resumed
    // stage) — "iterate the implement loop", not "open PR and hope". It runs on the implementer's
    // output BEFORE the reviewer, so the review is never spent on code a repair round would change
    // (runStages' `gateBeforeReview`). Exhausting the cap (or having no resumable session) skips the
    // reviewer and falls through to a declared-partial PR (reviewRequestBody below), never a silent
    // `Closes` with any gate red. The secret scan also runs before the reviewer but is never repaired:
    // a hit ends the run as secret-blocked, exactly like the delivery-time scan.
    // A *parseable* manifest only: prose that merely names the tag must not downgrade delivery.
    const untrustedManifestDropped = manifest === undefined && task.comments.some(
      (c) => !isTrustedComment(c, trust) && parseSpecManifest(c.body) !== undefined,
    );
    if (untrustedManifestDropped) console.log(`taskcell: ${task.id} ignoring <spec_manifest> from untrusted comment author(s) — declaring partial scope (Part of)`);

    pipeline = withGatePrompts(pipeline, variables, resume);

    const endSecretBlocked = async (block: SecretBlock): Promise<RunIssueResult> => {
      // The blocked diff holds the secret the scan caught: keep it (and the bundle) off disk.
      await writer.writeStages(outcomes, { ...await stageMeta(), omitDiff: true });
      await stepSummary('secret-blocked');
      // White-label runs keep the automation invisible in the client repo: no secret-blocked label,
      // no branded comment. The operator still gets the masked findings on stderr + run record.
      if (!whiteLabel) await tracker.signalSecretBlock(issueRef, task, block);
      onEvent({ type: 'run-end', secretBlocked: true });
      return { task, secretBlocked: true };
    };
    const scanStageDiff = async (): Promise<SecretBlock | undefined> =>
      scanOutgoingForSecrets(await ctx.wm.outgoingDiff(ctx.worktreePath), task.id, 'stage gate', credentials.keyEnvNames);
    const g = await runGatedStages(ctx, pipeline, {
      task,
      runTaskId,
      deps,
      ...(labelModel !== undefined ? { labelModel } : {}),
      agents,
      credentials,
      manifest,
      variables,
      verifyOpts,
      ...(forkScore !== undefined ? { forkScore } : {}),
      onEvent,
      lessonIds,
      onOutcomes: (next) => { outcomes = next; },
      onSkippedLimit: (limit) => { skippedLimits.push(limit); },
      ...(prior !== undefined ? { resume: prior } : {}),
    }).catch(async (error: unknown) => {
      // The failed choice keeps its stage records, and their diffs once the worktree passes the publish secret scan.
      if (error instanceof FlowTransitionError) {
        outcomes = error.outcomes as StageOutcome[];
        notes.push(...flowPathNotes(outcomes, credentials.secretValues()));
        failedChoiceOmit = 'not-scanned';
        if (outcomes.some((o) => (o.result.diff ?? '') !== '')) {
          try {
            const block = await scanStageDiff();
            failedChoiceOmit = block === undefined ? undefined : true;
          } catch (scanError) {
            console.warn(`taskcell: ${task.id} could not scan the diff, not stored: ${failureReason(scanError)}`);
          }
        }
        await writer.writeStages(outcomes, { ...await stageMeta(), ...(failedChoiceOmit !== undefined ? { omitDiff: failedChoiceOmit } : {}) });
      }
      throw error;
    });
    outcomes = g.outcomes;
    if (g.verifySkippedRounds > 0 || g.verifyReusedRounds > 0) notes.push(`verify rounds skipped: ${g.verifySkippedRounds}, reused: ${g.verifyReusedRounds}`);
    notes.push(...g.verifyStepNotes, ...g.skippedStageNotes);
    if (g.loop !== undefined) notes.push(loopNote(g.loop));
    const { implementerDone, verification, weakened, reviewRepairSkippedForBudget, budgetSpentBeforeReview } = g;
    if (pipeline.some((s) => s.next !== undefined)) {
      const path = flowPathNotes(outcomes, credentials.secretValues());
      notes.push(...path);
      for (const line of path) console.log(`taskcell: ${task.id} ${line}`);
    }
    if (g.secretBlock !== undefined) return await endSecretBlocked(g.secretBlock);
    if (g.ended !== undefined) {
      const reason = publicReason(g.ended.reason, credentials.secretValues());
      // White-label runs keep the automation invisible in the client repo.
      if (!whiteLabel) await tracker.signalFlowEnd(issueRef, task, `**Taskcell ended the run without a pull request** (after stage \`${g.ended.stage}\`): ${reason}`);
      await writer.writeStages(outcomes, { ...await stageMeta(), noChanges: true, omitDiff: 'not-scanned' });
      await discardChanges(ctx.worktreePath);
      await stepSummary('no-changes', { omitDiff: 'not-scanned' });
      onEvent({ type: 'run-end' });
      return { task, ended: reason };
    }
    if (g.pausedAt !== undefined) {
      const record = gateRecord({ flow: flowName, stage: g.pausedAt, pipeline, outcomes, task, diff: await captureDiff(ctx.worktreePath), answers: resume?.answers ?? [], secretValues: credentials.secretValues() });
      // The record leaves the machine (an issue comment): its diff meets the same secret gate as a delivery, its stage texts are masked by gateRecord.
      const block = await scanStageDiff();
      if (block !== undefined) return await endSecretBlocked(block);
      await tracker.gate!.pause(issueRef, record);
      await writer.writeStages(outcomes, { ...await stageMeta(), ...(tracker.gate!.asksOnRecord === true ? { asked: gateAsk(record, gateRestart) } : {}) });
      // Everything needed to resume is in the record: the worktree is left clean so it is removed with the sandbox.
      await discardChanges(ctx.worktreePath);
      notes.push(`gate: waiting for a human after ${g.pausedAt}`);
      await stepSummary('completed');
      onEvent({ type: 'run-end' });
      return { task, parked: true };
    }

    const visualProof = await resolveAndRunVisualProof(
      ctx.sandbox,
      ctx.worktreePath,
      deps.visualProofCmd !== undefined ? { cmd: deps.visualProofCmd } : {},
    );

    await Promise.all([
      verification !== undefined ? writer.writeProof(verification) : undefined,
      visualProof !== undefined ? writer.writeVisualProof(visualProof) : undefined,
    ]);

    // Verification participates in the Closes/Part-of decision alongside conformance: a red result
    // forces the declared-partial path even when conformance itself passed.
    const verificationFailed = verification !== undefined && !verification.passed;
    const visualProofFailed = visualProof !== undefined && !visualProof.passed;
    // `prBody` items name content the diff cannot carry (CI workflow YAML — copy-back drops it) and the
    // factory has no channel to write: no human-authored body text exists yet, so a required item is
    // a gap at delivery — partial scope (`Part of` + draft) — and only the composed body's delimited
    // block, never its generated text, is where a human supplies it. One verdict from the manifest,
    // the diff the gate already checked (`gateDiff`, the final one — the loop re-runs the gate after
    // every repair) and the real PR body — '' is accurate here, not a placeholder: no PR exists yet,
    // so there is genuinely no human-authored body text to check prBody items against.
    const { partial, draft, delivered } = deliveryDecision(g, manifest, { untrustedManifestDropped, visualProofFailed, blockedHandoff: !whiteLabel && host.prepareBlockedHandoff !== undefined && host.blockedHandoffReady?.() === true });
    const prBodyGapBlock = prBodyGapWarningBlock(delivered.missingPrBody);
    const deviationBlock = (manifest?.steps ?? []).length > 0 ? renderDeviationTable(implementerDeviationTable(outcomes)) : '';
    // The implementer's in-run justification lines ride along, so the reviewers see and judge them (and revise-pr carries them).
    const justified = g.weakenedJustification ? `Test removal reported by the implementer:\n\n${g.weakenedJustification.split('\n').map((l) => `> ${l}`).join('\n')}` : '';
    const weakenedBlock = [testWeakeningWarningBlock(weakened), justified].filter(Boolean).join('\n\n');
    const baseBody = reviewRequestBody(task.id, {
      closeIssueOnMerge: !!tracker.closeIssueOnMerge,
      ...(untrustedManifestDropped ? { untrustedManifest: true } : {}),
      ...(manifest !== undefined ? { conformance: delivered, manifest } : {}),
      ...(verificationFailed || weakened.length > 0 ? { verificationFailed: true } : {}),
      ...(reviewRepairSkippedForBudget ? { reviewFindingsOpen: true } : {}),
      ...(!implementerDone ? { implementerIncomplete: true } : {}),
      ...(whiteLabel ? { hideAttribution: true } : {}),
    });
    // deliverChange owns the order: secret scan → commit → closing-keyword scan → rebase/push → PR.
    // The body is built after the commit so a partial result can carry commit-level `Closes #N`
    // leaks as a blocking warning. Gate-config disclosure is included in white-label mode too.
    const extraGlobs = ctx.gateConfig?.extraGlobs ?? [];
    const scope = primaryModuleScope(manifest);
    const bugLabel = task.labels.includes('bug');
    // The LAST reviewer outcome: after a re-review the first review is kept for the cost table only —
    // its verdict describes a diff that no longer ships.
    // Not `findLast`: that needs lib ES2023, and apps/desktop compiles this file against ES2022.
    const reviewerOutcome = outcomes.filter((o) => o.name === STAGE.REVIEWER).at(-1);
    // A stage that ran on its fallback because the primary's credential was refused: the green run must say so.
    const authFallbackBlock = outcomes
      .filter((o) => o.primaryAuthRefused !== undefined)
      .map((o) => `> ⚠️ ${o.name} ${authFallbackNotice(o.primaryAuthRefused!, o.providerName)}`)
      .join('\n') || undefined;
    // The reviewer stage ran on its fallback: the posted review says which provider failed and why (the auth case is in the block above).
    const reviewFallbackNote = reviewerOutcome?.primaryFailed !== undefined
      ? fallbackReviewNote({ provider: reviewerOutcome.primaryFailed, kind: outcomeFailureKind(reviewerOutcome), until: reviewerOutcome.fallbackLimit?.resetAt }, reviewerOutcome.providerName)
      : undefined;
    if (reviewFallbackNote !== undefined) emitFallbackWarning(reviewFallbackNote);
    const budgetBlock = budgetSpentBeforeReview
      ? `> ⚠️ The run budget of $${deps.maxCostUsd} was spent before the review: the reviewer did not run, so this draft has no review verdict.`
      : reviewRepairSkippedForBudget
        ? `> ⚠️ The run budget of $${deps.maxCostUsd} was spent before the blocking review findings could be repaired: the gate passed, but the findings are still open.`
        : undefined;
    const implementerText = outcomes.filter((o) => o.name === STAGE.IMPLEMENTER).map((o) => o.result.finalText).join('\n');
    const prNotes = prNotesSection(implementerText);
    if (prNotes?.withheld) console.error(`taskcell: <pr_notes> for ${task.id} withheld from the PR body — it matched the secret scan`);
    const prSummary = prSummarySection(implementerText);
    const summaryText = prSummaryText(implementerText);
    const delivery = await deliverChange(ctx, {
      taskId: task.id,
      // Default and white-label share the same type/scope logic as the PR title (conventionalPrTitle):
      // no second prefix when the title already has one, `fix:` for a `bug` label, `feat:` otherwise.
      // White-label additionally lower-cases the subject and caps the header at 100 chars so a target
      // repo's commitlint passes.
      commitMessage: whiteLabel
        ? conventionalCommitMessage(task.title, runTaskId, { bugLabel })
        : `${conventionalPrTitle(task.title, { bugLabel, ...(scope !== undefined ? { scope } : {}) })} (${task.id})`,
      ...(deps.commitAuthor !== undefined ? { commitAuthor: deps.commitAuthor } : {}),
      ...(partial ? { closingKeywordScan: true } : {}),
      // A custom provider's key env var is repo-configured: the secret gate cannot know its name.
      secretEnvVars: credentials.keyEnvNames,
      gateConfigExtraGlobs: extraGlobs,
      // Before/after screenshots of changed UI screens (demo data only); best effort, no UI change = no cost.
      screens: (files, push) => screensSection(files, {
        headDir: SANDBOX_WORKDIR,
        baseCheckout: sandboxBaseCheckout(ctx.sandbox, ctx.worktreePath, ctx.startRef, SANDBOX_WORKDIR),
        capture: sandboxCapture(ctx.sandbox),
        host: gitHostScreens({ repoDir: ctx.worktreePath, runId: runTaskId, ...(push.tokenProvider !== undefined ? { tokenProvider: push.tokenProvider } : {}) }),
      }),
      target: host.newPrTarget({
        title: `${task.title} (${task.id})`,
        bugLabel,
        ...(scope !== undefined ? { scope } : {}),
        // Ready for review only after verification, every configured proof and the review verdict
        // landed: an unavailable re-review, or a budget spent (or a stage cap hit) before the review, ships as a draft too.
        guidedReview: (diff) => generateGuidedReview(sandboxComplete(ctx, agents.agent, deps.signal), diff),
        draft,
        body: ({ commitLeaks, facts: { configBlock }, screensBlock }) => {
          // The PR-body gap block carries no branding, so white-label keeps it like the gate-config block.
          return withPrSummary(whiteLabel
            ? [baseBody, configBlock, prBodyGapBlock, deviationBlock, weakenedBlock, authFallbackBlock, budgetBlock, prNotes?.block, screensBlock].filter(Boolean).join('\n\n')
            : [
              configBlock,
              baseBody,
              commitLeaks.length > 0 ? commitLeakWarningBlock(commitLeaks) : undefined,
              prBodyGapBlock,
              deviationBlock,
              weakenedBlock,
              authFallbackBlock,
              budgetBlock,
              prNotes?.block,
              screensBlock,
              verification !== undefined ? proofBlock(verification) : verifySkippedBlock(),
              visualProof !== undefined ? visualProofBlock(visualProof) : undefined,
              reviewerOutcome !== undefined ? reviewVerdictLine(reviewVerdictOf(reviewerOutcome.result.finalText)) : undefined,
            ].filter((s): s is string => s !== undefined && s !== '').join('\n\n'), prSummary);
        },
      }),
    });
    if (delivery.kind === 'secret-blocked') return await endSecretBlocked(delivery.block);
    if (delivery.kind === 'no-changes') {
      await writer.writeStages(outcomes, { ...await stageMeta(), noChanges: true });
      await stepSummary('no-changes');
      onEvent({ type: 'run-end' });
      return { task, ...(!implementerDone ? { implementerIncomplete: true } : {}) };
    }
    // Computed before the delivery-kind split: a local branch is flagged like a PR (which also gets the label).
    const configPaths = delivery.kind === 'delivered-local' || delivery.kind === 'delivered-pr'
      ? delivery.facts.configPaths
      : [];
    if (delivery.kind === 'delivered-local') {
      await writer.writeStages(outcomes, { ...await stageMeta(), ...(summaryText !== undefined ? { summary: summaryText } : {}), ...(configPaths.length > 0 ? { configPaths } : {}) });
      await stepSummary(verificationFailed ? 'verify-failed' : 'completed');
      onEvent({ type: 'run-end' });
      return { task, branch: delivery.branch, ...(verificationFailed ? { verificationFailed: true } : {}), ...(!implementerDone ? { implementerIncomplete: true } : {}) };
    }
    if (delivery.kind !== 'delivered-pr') throw new TaskcellError(`unexpected delivery outcome ${delivery.kind} for a new-pr target`);
    const pr = { prUrl: delivery.prUrl, headSha: delivery.headSha };
    // White-label mode delivers a plain PR: no Taskcell review comment and no issue link-back comment.
    // A flow without a `reviewer` stage (e.g. flow-b: adversary+repairer) has no verdict to surface,
    // so skip the verdict comment entirely. So does a red pre-review gate, which skipped the reviewer (the
    // partial draft PR carries the failed proof instead). Otherwise the no-silence guarantee still fires
    // for reviewer-bearing flows: publishReviewVerdict throws if the reviewer produced no outcome. (A
    // conformance stage can only reach here alongside a reviewer — the assembly check above rejects
    // conformance on a reviewer-less flow — so this skip can never swallow a conformance narrative.)
    const pipelineHasReviewer = pipeline.some((s) => s.name === STAGE.REVIEWER);
    if (!whiteLabel && pipelineHasReviewer && !g.reviewerSkipped) {
      const conformanceOutcome = outcomes.find((o) => o.name === STAGE.CONFORMANCE);
      const attribution = buildReviewerAttribution(reviewerOutcome, agents.agent.name);
      const handOff = draft && reviewerOutcome?.result.completed && hasBlockingFinding(reviewerOutcome.result.finalText)
        ? await host.prepareBlockedHandoff?.(pr.prUrl, buildMainLoopReviewComment(reviewerOutcome.result.finalText, { headRefOid: pr.headSha, attribution }))
        : undefined;
      await host.publishVerdict({
        prUrl: pr.prUrl,
        // The pre-push rebase may have rewritten the commit; the marker names the pushed head.
        headSha: pr.headSha,
        reviewerOutcome,
        conformanceOutcome,
        attribution,
        ...(reviewFallbackNote !== undefined ? { fallbackNote: reviewFallbackNote } : {}),
        ...(deps.reviewGate === true ? { gate: true } : {}),
      });
      await handOff?.();
    }
    await writer.writeStages(outcomes, { ...await stageMeta(), prUrl: pr.prUrl, ...(summaryText !== undefined ? { summary: summaryText } : {}), ...(configPaths.length > 0 ? { configPaths } : {}) });
    await stepSummary(verificationFailed ? 'verify-failed' : 'completed', { prUrl: pr.prUrl });
    if (verification !== undefined && !verification.passed) await host.addFailureLabel(pr.prUrl, 'verify');
    if (visualProofFailed) await host.addFailureLabel(pr.prUrl, 'visual-proof');
    // Unlike addFailureLabel (best-effort), this must not be swallowed: the label IS the gate a
    // human review relies on (GATE_CONFIG_REVIEW_INSTRUCTION keys off it), so a failed flip is
    // reported rather than handing back an unflagged PR for review.
    if (configPaths.length > 0) await host.addGateConfigLabel(pr.prUrl);
    if (!whiteLabel) await tracker.linkPr(issueRef, task, pr.prUrl);
    onEvent({ type: 'run-end', prUrl: pr.prUrl });
    return { task, prUrl: pr.prUrl, ...(verificationFailed ? { verificationFailed: true } : {}), ...(!implementerDone ? { implementerIncomplete: true } : {}) };
  } catch (error) {
    // Throws CredentialLimited or PoolEntryLimited when another credential or pool entry can take over; else the original error.
    await limits.onRunError(error, activeStage);
    await stepSummary('error', { error: String(error), ...(failedChoiceOmit !== undefined ? { omitDiff: failedChoiceOmit } : {}) });
    throw error;
  } finally {
    await limits.afterRun([...outcomes, ...skippedLimits]);
    await refreshRetrospectiveMemory(deps.repoPath).catch((err: unknown) => {
      console.error('retrospective memory refresh failed (non-fatal):', err);
    });
    await markerWrites;
    await clearStageMarker(deps.repoPath, runTaskId).catch(() => undefined);
  }
}