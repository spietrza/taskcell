import { describe, expect, it } from 'vitest';
import { applyReviewTier, reviewTierConfig, selectReviewTier, tierReviewModel, withTierReviewModel } from './review-tier.js';
import type { DecisionProbeResult } from './decision-probe.js';

const probe = (difficulty: number, difficultyConfidence = 0.9): DecisionProbeResult => ({
  model: 'clef',
  completesFirstTry: 0.5,
  difficulty,
  difficultyConfidence,
  specClear: 0.5,
  latencyMs: 1,
});

describe('selectReviewTier', () => {
  it.each([
    [0, 'cheap'],
    [1.4, 'cheap'],
    [1.5, 'default'],
    [2.4, 'default'],
    [2.5, 'strong'],
    [4, 'strong'],
  ])('difficulty %s -> %s', (difficulty, tier) => {
    expect(selectReviewTier(probe(difficulty)).tier).toBe(tier);
  });

  it('falls back to default (never cheap) without a probe result', () => {
    expect(selectReviewTier(undefined)).toMatchObject({ tier: 'default' });
  });

  it('falls back to default on low confidence, even for a trivial score', () => {
    const choice = selectReviewTier(probe(0, 0.2));
    expect(choice.tier).toBe('default');
    expect(choice.reason).toContain('low-confidence');
  });
});

describe('reviewTierConfig', () => {
  it('is off by default and when the switch is not 1', () => {
    expect(reviewTierConfig({})).toBeUndefined();
    expect(reviewTierConfig({ TASKCELL_REVIEW_TIERS: '0' })).toBeUndefined();
  });

  it('reads the tier models when enabled', () => {
    expect(reviewTierConfig({ TASKCELL_REVIEW_TIERS: '1', TASKCELL_REVIEW_MODEL_CHEAP: 'haiku', TASKCELL_REVIEW_MODEL_STRONG: 'opus' })).toEqual({ cheapModel: 'haiku', strongModel: 'opus' });
    expect(reviewTierConfig({ TASKCELL_REVIEW_TIERS: '1' })).toEqual({});
  });
});

describe('applyReviewTier', () => {
  const withReviewer = { hasReviewer: true, hasConformance: false };
  const config = { cheapModel: 'haiku', strongModel: 'opus' };

  it('leaves the default tier and tiers-off runs as configured', () => {
    const deps = { conformance: true, reviewModel: 'sonnet' };
    expect(applyReviewTier(deps, 'default', config, withReviewer)).toBe(deps);
    expect(applyReviewTier(deps, undefined, undefined, withReviewer)).toBe(deps);
  });

  it('cheap drops conformance and uses the cheap review model', () => {
    expect(applyReviewTier({ conformance: true }, 'cheap', config, withReviewer)).toEqual({ conformance: false, reviewModel: 'haiku' });
  });

  it('strong adds conformance and the strong review model on a flow with a reviewer', () => {
    expect(applyReviewTier({}, 'strong', config, withReviewer)).toEqual({ conformance: true, reviewModel: 'opus' });
  });

  it('strong never adds conformance to a reviewer-less flow (it would fail the run)', () => {
    expect(applyReviewTier({}, 'strong', config, { hasReviewer: false, hasConformance: false })).toEqual({ reviewModel: 'opus' });
  });

  it('strong does not add a second conformance stage to a flow that carries one', () => {
    expect(applyReviewTier({}, 'strong', {}, { hasReviewer: true, hasConformance: true })).toEqual({});
  });
});

describe('withTierReviewModel', () => {
  const stages = [
    { name: 'implementer', model: 'opus', modelFromFlow: true },
    { name: 'reviewer', model: 'sonnet', modelFromFlow: true },
  ];

  it('puts the tier model on a flow-pinned reviewer and nowhere else', () => {
    expect(withTierReviewModel(stages, tierReviewModel('strong', { strongModel: 'opus-x' }), 'reviewer')).toEqual([
      stages[0],
      { name: 'reviewer', model: 'opus-x', modelFromFlow: true },
    ]);
    expect(withTierReviewModel(stages, tierReviewModel('cheap', { cheapModel: 'haiku' }), 'reviewer')[1]?.model).toBe('haiku');
  });

  it('leaves the stages alone when the tier sets no model', () => {
    expect(withTierReviewModel(stages, tierReviewModel('default', { cheapModel: 'haiku', strongModel: 'opus-x' }), 'reviewer')).toBe(stages);
    expect(withTierReviewModel(stages, tierReviewModel('strong', {}), 'reviewer')).toBe(stages);
  });
});
