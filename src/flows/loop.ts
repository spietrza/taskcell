import { nextError } from './next.js';
import type { LoopDecl, StageDecl } from './types.js';

/** The `until` conditions the runner can check without a model. */
export const LOOP_UNTIL = ['verify_pass', 'review_clean'] as const;
export type LoopUntil = (typeof LOOP_UNTIL)[number];

/** A flow file refused for its loop. Carries the flow name, so a run of that flow can report why. */
export class FlowLoopError extends Error {
  constructor(readonly flowName: string, message: string) {
    super(message);
  }
}

/**
 * Why the runner cannot run these loops, or undefined when it can. Shared by parse, repo/hub save and
 * lowering, so a loop is run or refused, never ignored. Pure: no parser import (lazy WASM).
 */
export function loopError(stages: readonly StageDecl[], loops: readonly LoopDecl[]): string | undefined {
  const next = nextError(stages, loops.flatMap((l) => l.stages));
  if (next !== undefined) return next;
  const names = stages.map((s) => s.name);
  for (const { name } of stages.filter((s) => s.gate !== undefined)) {
    // A paused run is resumed by stage name, and a loop's rounds cannot wait for a person.
    if (names.indexOf(name) !== names.lastIndexOf(name)) return `gated stage "${name}" is declared more than once in the flow`;
    if (loops.some((l) => l.stages.includes(name))) return `stage "${name}" cannot have a gate and be part of a loop`;
  }
  if (loops.length === 0) return undefined;
  if (loops.length > 1) return 'only one loop block per flow is supported';
  const loop = loops[0]!;
  if (loop.until === 'user_accept') return 'interactive gate not yet supported (needs pause/resume — future subsystem)';
  if (!(LOOP_UNTIL as readonly string[]).includes(loop.until)) {
    return `unknown loop until "${loop.until}" — allowed values: ${LOOP_UNTIL.join(', ')}`;
  }
  if (loop.stages.length === 0) return 'a loop needs at least one stage';
  let from = 0;
  for (const name of loop.stages) {
    if (!names.includes(name)) return `loop names stage "${name}", which the flow does not declare`;
    // The runner tracks stages by name, so a repeated one could not be told apart from its twin.
    if (names.indexOf(name) !== names.lastIndexOf(name)) return `loop stage "${name}" is declared more than once in the flow`;
    const at = names.indexOf(name, from);
    if (at === -1) return `loop stage "${name}" is out of order: list loop stages in their declared order`;
    from = at + 1;
  }
  // Later rounds change the code without running the other stages again, so an approval given there would go stale.
  const first = names.indexOf(loop.stages[0]!);
  const late = stages.find((s, i) => i > first && s.gate !== undefined && 'approve' in s.gate);
  if (late !== undefined) return `stage "${late.name}" cannot have an approve gate after a loop starts: a later round could change the approved code`;
  // A `ref` stage is recorded under its export's name, which is not known here.
  if (loop.until === 'review_clean' && !stages.some((s) => loop.stages.includes(s.name) && (s.name === 'reviewer' || s.ref !== undefined))) {
    return 'a loop with until = "review_clean" must list the reviewer stage';
  }
  return undefined;
}
