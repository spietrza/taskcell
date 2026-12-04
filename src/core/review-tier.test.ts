import { describe, expect, it } from 'vitest';
import { reviewTierConfig, selectReviewTier } from './review-tier.js';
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
