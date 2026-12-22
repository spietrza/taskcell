import { describe, expect, it } from 'vitest';
import { activeHumanMs, publishableMinutes } from './active-time.js';

describe('activeHumanMs', () => {
  it('is 0 without events and floors a single event', () => {
    expect(activeHumanMs([])).toBe(0);
    expect(activeHumanMs([1000])).toBe(30_000);
  });
  it('merges close events and splits on idle gaps', () => {
    expect(activeHumanMs([0, 60_000, 120_000])).toBe(150_000);
    expect(activeHumanMs([0, 3_600_000])).toBe(60_000);
  });
  it('ignores order', () => {
    expect(activeHumanMs([60_000, 0])).toBe(90_000);
  });
});

describe('publishableMinutes', () => {
  it('withholds minutes until validated on 20 PRs', () => {
    expect(publishableMinutes(600_000, 19)).toBeNull();
    expect(publishableMinutes(600_000, 20)).toBe(10);
  });
});
