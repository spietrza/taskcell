/** Per-step wall times of one `pnpm verify:gate` round (scripts/verify-gate.ts prints them, the host parses them). */
export type VerifyStepMs = Record<string, number>;

/** Prefix of the one machine-readable line `verify:gate` prints at the end of a round (pass or fail). */
export const VERIFY_STEPS_MARKER = 'taskcell-verify-steps ';

export function formatVerifyStepsLine(steps: VerifyStepMs): string {
  return `${VERIFY_STEPS_MARKER}${JSON.stringify(steps)}`;
}

const STEP_NAME = /^[a-z][a-z0-9:_-]{0,31}$/;
const MAX_STEPS = 16;

/** The valid entries of an untrusted `{step: ms}` value (plain step names only, at most 16; non-finite or negative values dropped), or undefined when none remain. */
export function sanitizeVerifySteps(value: unknown): VerifyStepMs | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  // Keys come from agent-controlled stdout and land unredacted in metrics, proof and logs: short plain names only, capped.
  const steps = Object.fromEntries(
    Object.entries(value)
      .filter((e): e is [string, number] => STEP_NAME.test(e[0]) && typeof e[1] === 'number' && Number.isFinite(e[1]) && e[1] >= 0)
      .slice(0, MAX_STEPS),
  );
  return Object.keys(steps).length > 0 ? steps : undefined;
}

/** The last marker line in `output`, or undefined when absent/malformed. Non-finite or negative values are dropped. */
export function parseVerifySteps(output: string): VerifyStepMs | undefined {
  const line = output.split('\n').reverse().find((l) => l.startsWith(VERIFY_STEPS_MARKER));
  if (line === undefined) return undefined;
  try {
    return sanitizeVerifySteps(JSON.parse(line.slice(VERIFY_STEPS_MARKER.length)));
  } catch {
    return undefined;
  }
}

/** `install 12.3s · typecheck 40.1s`, in recorded order. */
export function formatVerifySteps(steps: VerifyStepMs): string {
  return Object.entries(steps).map(([name, ms]) => `${name} ${(ms / 1000).toFixed(1)}s`).join(' · ');
}

/** One run-summary / log line for a verify round. */
export function verifyStepsNote(round: number, steps: VerifyStepMs): string {
  return `verify round ${round} steps: ${formatVerifySteps(steps)}`;
}

/** Median per step over several rounds, in first-seen step order. */
export function medianVerifySteps(rounds: ReadonlyArray<VerifyStepMs>): Array<{ step: string; medianMs: number; rounds: number }> {
  const byStep = new Map<string, number[]>();
  for (const round of rounds) for (const [step, ms] of Object.entries(round)) byStep.set(step, [...(byStep.get(step) ?? []), ms]);
  return [...byStep.entries()].map(([step, values]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const medianMs = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    return { step, medianMs, rounds: sorted.length };
  });
}
