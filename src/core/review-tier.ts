import { DIFFICULTY_LEVELS, type DecisionProbeResult } from './decision-probe.js';
import { readEnv } from './env.js';

/**
 * Review intensity picked from the difficulty probe (opt-in: TASKCELL_REVIEW_TIERS=1, which also
 * needs the probe itself enabled). `cheap`: one review on TASKCELL_REVIEW_MODEL_CHEAP, no conformance
 * pass. `default`: the run as configured. `strong`: default plus the conformance pass and
 * TASKCELL_REVIEW_MODEL_STRONG on the reviewer. A missing or low-confidence probe is `default`, never `cheap`.
 */
export type ReviewTier = 'cheap' | 'default' | 'strong';

/** Below this probe confidence the score is not trusted to change the review. */
export const MIN_TIER_CONFIDENCE = 0.5;

export interface ReviewTierConfig {
  cheapModel?: string;
  strongModel?: string;
}

export interface ReviewTierChoice {
  tier: ReviewTier;
  /** One line for the run summary. */
  reason: string;
}

/** The tier setting from the host environment; undefined = tier selection off. */
export function reviewTierConfig(env: NodeJS.ProcessEnv = process.env): ReviewTierConfig | undefined {
  if (readEnv('TASKCELL_REVIEW_TIERS', env) !== '1') return undefined;
  const cheapModel = readEnv('TASKCELL_REVIEW_MODEL_CHEAP', env);
  const strongModel = readEnv('TASKCELL_REVIEW_MODEL_STRONG', env);
  return { ...(cheapModel !== undefined ? { cheapModel } : {}), ...(strongModel !== undefined ? { strongModel } : {}) };
}

/** Pick the tier from the probe result (x.5 rounds up, like the stats PROBE table). */
export function selectReviewTier(probe: DecisionProbeResult | undefined): ReviewTierChoice {
  if (probe === undefined) return { tier: 'default', reason: 'no difficulty score (probe off or failed)' };
  if (probe.difficultyConfidence < MIN_TIER_CONFIDENCE) {
    return { tier: 'default', reason: `low-confidence difficulty score (${probe.difficultyConfidence.toFixed(2)} < ${MIN_TIER_CONFIDENCE})` };
  }
  const level = Math.min(DIFFICULTY_LEVELS.length - 1, Math.max(0, Math.round(probe.difficulty)));
  const label = `${DIFFICULTY_LEVELS[level]} (${probe.difficulty.toFixed(2)}/4)`;
  if (level <= 1) return { tier: 'cheap', reason: `difficulty ${label}` };
  if (level === 2) return { tier: 'default', reason: `difficulty ${label}` };
  return { tier: 'strong', reason: `difficulty ${label}` };
}

/**
 * The pipeline options a tier runs with. `strong` adds the conformance pass only where it can publish
 * (a flow with a reviewer stage) and is not already there (a flow that carries its own), so a tier never
 * fails a run or doubles the pass; `cheap` turns it off. Each tier's model (if set) replaces the reviewer's.
 */
export function applyReviewTier<D extends { conformance?: boolean; reviewModel?: string }>(
  deps: D,
  tier: ReviewTier | undefined,
  config: ReviewTierConfig | undefined,
  flow: { hasReviewer: boolean; hasConformance: boolean },
): D {
  if (tier !== 'cheap' && tier !== 'strong') return deps;
  const model = tierReviewModel(tier, config);
  const withModel = model !== undefined ? { reviewModel: model } : {};
  if (tier === 'cheap') return { ...deps, conformance: false, ...withModel };
  const addConformance = flow.hasReviewer && !flow.hasConformance;
  return { ...deps, ...(addConformance ? { conformance: true } : {}), ...withModel };
}

/** The review model a tier sets (undefined: the tier keeps the configured one). */
export function tierReviewModel(tier: ReviewTier | undefined, config: ReviewTierConfig | undefined): string | undefined {
  if (tier === 'cheap') return config?.cheapModel;
  if (tier === 'strong') return config?.strongModel;
  return undefined;
}

/**
 * Put the tier's model on the reviewer stage after assembly. The assembler leaves a reviewer whose
 * model the flow pins (`modelFromFlow`) alone for `--review-model`; the tier is chosen per run from
 * the probe, so it must win there too, or the run would record a tier it never ran.
 */
export function withTierReviewModel<S extends { name: string; model?: string }>(stages: S[], model: string | undefined, reviewer: string): S[] {
  if (model === undefined) return stages;
  return stages.map((stage) => (stage.name === reviewer ? { ...stage, model } : stage));
}
