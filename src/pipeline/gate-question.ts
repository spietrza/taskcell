import type { StageGate } from '../flows/types.js';
import { extractTag } from '../structured/extract.js';

/** The tag an `ask_when` stage writes its question in. */
export const GATE_QUESTION_TAG = 'gate_question';

/** Whether a stage that just ran stops the run: an approve gate always, an ask_when gate only when the agent asked. */
export function gateFired(gate: StageGate | undefined, finalText: string): boolean {
  if (gate === undefined) return false;
  return 'approve' in gate || (extractTag(finalText, GATE_QUESTION_TAG)?.trim() ?? '') !== '';
}
