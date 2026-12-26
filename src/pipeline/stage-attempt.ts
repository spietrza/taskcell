import { delay } from '../core/delay.js';
import { AgentError, FallbackFailedError, isProviderAuthError, isProviderLimitError, ProviderLimitError, rateLimitResetDelayMs } from '../core/errors.js';
import { namedProviderRateLimitReset, parseProviderRateLimitReset } from '../core/rate-limit-marker.js';
import { runAgent } from '../core/taskcell.js';
import { enforceUsageCap, UsageCapError } from '../core/usage-cap.js';
import type { RunContext, StageInput } from '../core/taskcell.js';
import type { RunResult } from '../core/types.js';
import { agentCapabilities } from '../agents/provider.js';
import { escapePromptTags } from '../context/escape.js';
import { namedSkillsPrompt } from '../context/named-skills.js';
import { literalPrompt } from '../context/prompt-engine.js';
import type { AgentProvider } from '../agents/provider.js';
import type { PipelineStage } from './pipeline.js';
import { MAX_RATE_LIMIT_WAIT_MS, STAGE } from './pipeline.js';

/** Per-call values layered over what a PipelineStage declares. */
export interface StageInputOverrides {
  variables?: Record<string, string> | undefined;
  /** Present (even as undefined) replaces `stage.model`; absent keeps it. */
  model?: string | undefined;
  promptTemplate?: string;
  resumeSessionId?: string | undefined;
  forkSession?: boolean | undefined;
  signal?: AbortSignal | undefined;
  instructionRef?: string | undefined;
  maxBudgetUsd?: number | undefined;
  stageCapUsd?: number | undefined;
  remainingBudgetUsd?: number | undefined;
}

/**
 * Overrides for a follow-up turn (resume nudge, repair feedback) on a prior session. A provider that cannot
 * resume gets the stage's original prompt ahead of the follow-up instead, so it never sees a context-free nudge.
 * The follow-up text is taken literally (no template or `!cmd` expansion).
 */
export function followUpOverrides(agent: AgentProvider, priorPrompt: string | undefined, sessionId: string | undefined, followUp: string): StageInputOverrides & { promptTemplate: string } {
  const resumes = agentCapabilities(agent).resume;
  const { promptTemplate, variables } = literalPrompt(resumes || priorPrompt === undefined ? followUp : `${priorPrompt}\n\n${followUp}`);
  return { promptTemplate, variables, ...(resumes && sessionId !== undefined ? { resumeSessionId: sessionId } : {}) };
}

/**
 * `template` and `variables` plus the stage's own `skills` and `prompt`. The text goes in as a variable,
 * so it is never expanded (no `!cmd`, no `{{KEY}}`), and it is escaped so it cannot open or close a block.
 */
export function withStageExtras(
  stage: Pick<PipelineStage, 'prompt' | 'skills'>,
  template: string,
  variables?: Record<string, string>,
): { promptTemplate: string; variables?: Record<string, string> } {
  const parts = [
    namedSkillsPrompt(stage.skills ?? [], 'This stage'),
    stage.prompt !== undefined ? `<stage_instructions>\n${escapePromptTags(stage.prompt)}\n</stage_instructions>` : '',
  ].filter((part) => part !== '');
  if (parts.length === 0) return { promptTemplate: template, ...(variables !== undefined ? { variables } : {}) };
  return { promptTemplate: `${template}\n\n{{STAGE_EXTRAS}}`, variables: { ...variables, STAGE_EXTRAS: parts.join('\n\n') } };
}

/** The one PipelineStage → StageInput mapping. */
export function stageInput(stage: PipelineStage, agent: AgentProvider, o: StageInputOverrides): StageInput {
  const model = 'model' in o ? o.model : stage.model;
  // A replacement template is a follow-up turn: the session, or the prior prompt it carries, already has the extras.
  const extras = o.promptTemplate !== undefined ? {} : stage;
  return {
    ...withStageExtras(extras, o.promptTemplate ?? stage.promptTemplate, o.variables),
    agent,
    stageName: stage.name,
    ...(stage.effort !== undefined ? { effort: stage.effort } : {}),
    ...(stage.maxTurns !== undefined ? { maxTurns: stage.maxTurns } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(stage.systemPrompt !== undefined ? { systemPrompt: stage.systemPrompt } : {}),
    ...(stage.timeoutMs !== undefined ? { timeoutMs: stage.timeoutMs } : {}),
    // The simplifier is optional polish: a half-done pass is dropped, not shipped.
    ...(stage.name === STAGE.SIMPLIFIER ? { discardOnTimeout: true } : {}),
    ...(stage.copyBack !== undefined ? { copyBack: stage.copyBack } : {}),
    ...(o.resumeSessionId !== undefined ? { resumeSessionId: o.resumeSessionId } : {}),
    ...(o.forkSession !== undefined ? { forkSession: o.forkSession } : {}),
    ...(o.signal !== undefined ? { signal: o.signal } : {}),
    ...(o.instructionRef !== undefined ? { instructionRef: o.instructionRef } : {}),
    ...(o.maxBudgetUsd !== undefined ? { maxBudgetUsd: o.maxBudgetUsd } : {}),
    ...(o.stageCapUsd !== undefined ? { stageCapUsd: o.stageCapUsd } : {}),
    ...(o.remainingBudgetUsd !== undefined ? { remainingBudgetUsd: o.remainingBudgetUsd } : {}),
  };
}

export interface StageAttempt {
  result: RunResult;
  /** The provider that produced `result`. */
  agent: AgentProvider;
  /** The model it ran on (the fallback's when it took over). */
  model?: string;
  primaryLimitResetAt?: string;
  /** With the primary skipped, the fallback hit a limit and its retry ran; `resetAt` only when the refusal named one. Cools nothing. */
  fallbackLimit?: { resetAt?: string };
  primaryAuthRefused?: string;
  /** With the primary skipped, the fallback failed for its own reason (no limit, no auth refusal) and its retry ran. */
  fallbackErrored?: true;
  /** The stage's own provider failed (any cause) and the fallback ran it: that provider's name. */
  primaryFailed?: string;
  /** The stage ran on its fallback rather than the requested agent. */
  fellBack: boolean;
}

type AttemptFields = Pick<StageAttempt, 'model' | 'primaryLimitResetAt' | 'fallbackLimit' | 'primaryAuthRefused' | 'fallbackErrored' | 'primaryFailed'>;

/** The attempt's fields a stage outcome records, absent ones left out. */
export function attemptFields({ model, primaryLimitResetAt, fallbackLimit, primaryAuthRefused, fallbackErrored, primaryFailed }: {
  [K in keyof AttemptFields]: AttemptFields[K] | undefined;
}): AttemptFields {
  return {
    ...(model !== undefined ? { model } : {}),
    ...(primaryLimitResetAt !== undefined ? { primaryLimitResetAt } : {}),
    ...(fallbackLimit !== undefined ? { fallbackLimit } : {}),
    ...(primaryAuthRefused !== undefined ? { primaryAuthRefused } : {}),
    ...(fallbackErrored !== undefined ? { fallbackErrored } : {}),
    ...(primaryFailed !== undefined ? { primaryFailed } : {}),
  };
}

/** Throws UsageCapError when `agent`'s provider is at/over the user-set usage cap. */
export function assertUnderUsageCap(ctx: RunContext, agent: AgentProvider): void {
  enforceUsageCap(agent.name, ctx.log);
}

/**
 * `input` on the fallback's model. The primary's session is dropped unless `keepSession` (a fallback
 * entered before the first run on the very same provider still resumes the stage's session).
 */
function fallbackInput(input: StageInput, agent: AgentProvider, model: string | undefined, keepSession = false): StageInput {
  const { model: _model, resumeSessionId, ...rest } = input;
  return {
    ...rest,
    agent,
    ...(model !== undefined ? { model } : {}),
    ...(keepSession && resumeSessionId !== undefined ? { resumeSessionId } : {}),
  };
}

/**
 * One attempt at a stage: usage cap (with cap fallback), the run itself, and on a provider failure the
 * stage's fallback (rate-limit wait on the same account included). `req.input` is built for `req.agent`.
 */
export async function attemptStage(
  ctx: RunContext,
  stage: PipelineStage,
  req: {
    agent: AgentProvider;
    input: StageInput;
    primaryDown: boolean;
    holdLimitForRotation?: (p: string) => Promise<boolean>;
    /** Told the reset time of a limited primary as the fallback takes over: the caller keeps it if that fails too. */
    onPrimaryLimit?: (resetAt: string) => void;
    sleep?: typeof delay;
    signal?: AbortSignal;
  },
): Promise<StageAttempt> {
  const { agent, input } = req;
  const fallback = stage.fallback;
  // A primary known dead from an earlier stage is not retried: go straight to the fallback.
  const skipPrimary = req.primaryDown && stage.provider === undefined && fallback !== undefined;
  let effectiveAgent = skipPrimary && fallback !== undefined ? fallback.provider : agent;
  let effectiveModel: string | undefined = skipPrimary && fallback !== undefined ? fallback.model : input.model;
  // A cap fallback already moved to the fallback: a failure there is rethrown, not retried on the fallback again.
  let onCapFallback = false;
  // Set once the stage runs on the fallback; the primary's model is then dropped, and its session too
  // unless the fallback is the same provider and no run has failed yet.
  let usingFallback = skipPrimary;
  let primaryLimitResetAt: string | undefined;
  let fallbackLimit: { resetAt?: string } | undefined;
  let primaryAuthRefused: string | undefined;
  let fallbackErrored: true | undefined;
  let primaryFailed: string | undefined;

  // User-set usage cap: do not start the stage on a provider at/over it. A capped primary falls back
  // only when the fallback is under its own cap; otherwise the UsageCapError parks the task.
  try {
    assertUnderUsageCap(ctx, effectiveAgent);
  } catch (capErr) {
    if (!(capErr instanceof UsageCapError) || fallback === undefined || effectiveAgent === fallback.provider) throw capErr;
    assertUnderUsageCap(ctx, fallback.provider);
    ctx.log.warn(
      { stage: stage.name, from: effectiveAgent.name, to: fallback.provider.name },
      `${stage.name} provider at the usage cap — falling back to ${fallback.provider.name}`,
    );
    effectiveAgent = fallback.provider;
    effectiveModel = fallback.model;
    onCapFallback = true;
    usingFallback = true;
  }

  const done = (result: RunResult): StageAttempt => ({
    result,
    agent: effectiveAgent,
    ...attemptFields({ model: effectiveModel, primaryLimitResetAt, fallbackLimit, primaryAuthRefused, fallbackErrored, primaryFailed }),
    fellBack: usingFallback,
  });

  try {
    // A skipped or capped primary whose fallback is the same provider still resumes the session (e.g. one a
    // same-provider fallback returned on an earlier stage); the mid-run fallback below never does.
    const first = usingFallback ? fallbackInput(input, effectiveAgent, effectiveModel, effectiveAgent === agent) : input;
    return done(await runAgent(ctx, first));
  } catch (err) {
    const rateLimited = err instanceof AgentError && isProviderLimitError(err);
    if (err instanceof ProviderLimitError && fallback !== undefined && !onCapFallback && (await req.holdLimitForRotation?.(effectiveAgent.name)) === true) throw err;
    if (err instanceof AgentError && fallback !== undefined && !onCapFallback) {
      // No `reason` here: AgentError carries the CLI's raw stderr, and an auth failure may echo the
      // credential it was handed — the redactor knows common token shapes, not every vendor's.
      const authRefused = isProviderAuthError(err);
      ctx.log.warn(
        { stage: stage.name, from: agent.name, to: fallback.provider.name, rateLimited, authRefused },
        rateLimited
          ? `${stage.name} provider rate-limited or overloaded — falling back to ${fallback.provider.name}`
          : authRefused
            ? `${stage.name} provider credential refused — falling back to ${fallback.provider.name}`
            : `${stage.name} provider unavailable — falling back to ${fallback.provider.name}`,
      );
      if (authRefused) primaryAuthRefused = effectiveAgent.name;
      else if (skipPrimary && !isProviderLimitError(err)) fallbackErrored = true;
      // The stage's own provider, also when it was skipped and the fallback is what just failed.
      primaryFailed = agent.name;
      // A fallback on the SAME provider (the --review-model shape: a reviewer degrading to the
      // primary agent on the same transport) draws on the account that just refused, so an
      // immediate retry only fails again. When the refusal names its reset, wait for it first.
      // Decided before effectiveAgent moves, while it still names the provider that failed.
      // Same provider AND same model only: a fallback on another model draws on a different limit
      // (Anthropic's caps are partly per model), so it may well succeed right away.
      const sameAccountAndModel = fallback.provider.name === effectiveAgent.name && fallback.model === effectiveModel;
      const waitMs = rateLimited && sameAccountAndModel ? rateLimitResetDelayMs(err) : undefined;
      // With the primary skipped, the fallback hit this limit: its reset must not cool the primary.
      if (isProviderLimitError(err)) {
        if (skipPrimary) {
          const resetAt = namedProviderRateLimitReset(err.message)?.toISOString();
          fallbackLimit = resetAt !== undefined ? { resetAt } : {};
        } else {
          primaryLimitResetAt = parseProviderRateLimitReset(err.message).toISOString();
          req.onPrimaryLimit?.(primaryLimitResetAt);
        }
      }
      effectiveAgent = fallback.provider;
      effectiveModel = fallback.model;
      usingFallback = true;
      // A reset past the cap: retrying the same account now only fails again, so hand back instead.
      if (waitMs !== undefined && waitMs > MAX_RATE_LIMIT_WAIT_MS) throw err;
      if (waitMs !== undefined) {
        ctx.log.warn(
          { stage: stage.name, provider: effectiveAgent.name, waitMs },
          `${stage.name} retry waits ${Math.round(waitMs / 1000)}s for the provider limit to reset`,
        );
        await (req.sleep ?? delay)(waitMs, req.signal);
      }
      // Do not resume the failed primary session.
      try {
        return done(await runAgent(ctx, fallbackInput(input, effectiveAgent, effectiveModel)));
      } catch (fallbackErr) {
        // A fallback that fails for its own reason (not a limit) is named, not hidden behind the primary's error.
        if (fallbackErr instanceof AgentError && !isProviderLimitError(fallbackErr) && !(fallbackErr instanceof UsageCapError)) {
          throw new FallbackFailedError(agent.name, effectiveAgent.name, err.message, fallbackErr.message, rateLimited);
        }
        throw fallbackErr;
      }
    }
    // No fallback to catch this one: at least name a rate limit for what it is before it
    // propagates — the operator log line that follows (watch-prs / revise-pr) stays generic.
    if (rateLimited) {
      ctx.log.warn({ stage: stage.name, provider: agent.name }, `${stage.name} provider rate-limited or overloaded — no fallback configured`);
    }
    throw err;
  }
}
