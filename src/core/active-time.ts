// Prototype: estimate active human minutes on one PR from event timestamps (hub/desktop interactions, review events).
// Sessionization: events closer than `idleGapMs` belong to one session; each session counts its span plus a per-event floor.
// Method and biases: docs/research/human-active-time.md. Not validated; never publish the result as minutes before 20 PRs are checked.

export const DEFAULT_IDLE_GAP_MS = 5 * 60_000;
export const DEFAULT_EVENT_FLOOR_MS = 30_000;
/** Minimum PRs the method must be validated on before any figure is published as minutes. */
export const MIN_VALIDATION_PRS = 20;

export interface ActiveTimeOptions {
  idleGapMs?: number;
  eventFloorMs?: number;
}

export function activeHumanMs(timestampsMs: readonly number[], opts: ActiveTimeOptions = {}): number {
  const idleGapMs = opts.idleGapMs ?? DEFAULT_IDLE_GAP_MS;
  const floorMs = opts.eventFloorMs ?? DEFAULT_EVENT_FLOOR_MS;
  const sorted = [...timestampsMs].filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  let total = 0;
  let start = sorted[0]!;
  let prev = start;
  for (const t of sorted) {
    if (t - prev > idleGapMs) {
      total += prev - start + floorMs;
      start = t;
    }
    prev = t;
  }
  return total + prev - start + floorMs;
}

/** Returns minutes only once validated on enough PRs; otherwise null (unpublishable). */
export function publishableMinutes(ms: number, validatedPrCount: number): number | null {
  return validatedPrCount >= MIN_VALIDATION_PRS ? Math.round(ms / 60_000) : null;
}
