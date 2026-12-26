// `next {}`: the stage transitions the agent picks from a declared list. Pure: no parser import (lazy WASM).
import { escapePromptTags, neutralizeMentions, neutralizePromptTags } from '../context/escape.js';
import { extractTag } from '../structured/extract.js';
import type { StageDecl, StageTransition } from './types.js';

/** The reserved target that finishes the run without a PR. */
export const FLOW_END = 'end';

const MAX_REASON_LENGTH = 300;

/** A target a stage picked, and why. */
export interface FlowChoice {
  to: string;
  reason: string;
}

/** Stages a jump may not pass over: every path to a PR runs them. */
const UNSKIPPABLE: ReadonlySet<string> = new Set(['reviewer', 'conformance']);

/**
 * Why the runner cannot follow these transitions, or undefined when it can. Targets are declared after their stage, so
 * the graph has no cycle: repeating stages is a `loop` block's job, which keeps its `max`.
 */
export function nextError(stages: readonly Pick<StageDecl, 'name' | 'gate' | 'next'>[], looped: readonly string[]): string | undefined {
  if (!stages.some((s) => s.next !== undefined)) return undefined;
  const names = stages.map((s) => s.name);
  const repeated = names.find((name, i) => names.indexOf(name) !== i);
  if (repeated !== undefined) return `next: a flow with transitions cannot declare stage "${repeated}" twice`;
  if (names.includes(FLOW_END)) return `next: stage name "${FLOW_END}" is reserved`;
  const reached = new Set([0]);
  for (const [i, stage] of stages.entries()) {
    if (stage.next === undefined) {
      if (reached.has(i)) reached.add(i + 1);
      continue;
    }
    if (looped.includes(stage.name)) return `next: stage "${stage.name}" cannot have transitions and be part of a loop`;
    const targets = stage.next.map((n) => n.to);
    if (targets.length === 0) return `next: stage "${stage.name}" needs at least one target`;
    for (const [at, to] of targets.entries()) {
      if (targets.indexOf(to) !== at) return `next: stage "${stage.name}" lists "${to}" twice`;
      if (to === FLOW_END) continue;
      const target = names.indexOf(to);
      if (target === -1) return `next: stage "${stage.name}" names undeclared stage "${to}"`;
      if (target <= i) return `next: stage "${stage.name}" cannot go back to "${to}": repeat stages with a loop block`;
      const skipped = stages.slice(i + 1, target)
        .find((s) => UNSKIPPABLE.has(s.name) || looped.includes(s.name) || (s.gate !== undefined && 'approve' in s.gate));
      if (skipped !== undefined) return `next: stage "${stage.name}" cannot go to "${to}": it would skip "${skipped.name}"`;
      if (reached.has(i)) reached.add(target);
    }
  }
  const unreachable = names.find((_, i) => !reached.has(i));
  return unreachable === undefined ? undefined : `next: stage "${unreachable}" cannot be reached`;
}

/** A transition needs both its stage and its target: neither may be dropped from the pipeline. */
export function inTransition(stage: Pick<StageDecl, 'name' | 'next'>, stages: readonly Pick<StageDecl, 'next'>[]): boolean {
  return stage.next !== undefined || stages.some((s) => s.next?.some((n) => n.to === stage.name));
}

/** What a stage with transitions is told. `when` texts are repository-written: escaped, and passed as a variable. */
export function nextPrompt(next: readonly StageTransition[]): string {
  return [
    'This flow branches after your stage. Finish your work, then pick exactly one of these targets:',
    ...next.map((n) => `- ${escapePromptTags(n.to)}: ${escapePromptTags(n.when)}`),
    `("${FLOW_END}" finishes the run without a pull request; your reason is posted on the task.)`,
    'Write the target name inside <next_stage></next_stage> and a one-line reason inside <next_reason></next_reason>.',
  ].join('\n');
}

/** The choice in a stage's closing text, or why it is not one (a string): the stage then failed. */
export function readChoice(finalText: string, next: readonly StageTransition[]): FlowChoice | string {
  const to = extractTag(finalText, 'next_stage');
  const reason = extractTag(finalText, 'next_reason')?.split('\n')[0]?.trim().slice(0, MAX_REASON_LENGTH);
  const allowed = next.map((n) => n.to);
  if (to === undefined || to === '') return `named no next stage (allowed: ${allowed.join(', ')})`;
  if (!allowed.includes(to)) return `chose "${neutralizeMentions(neutralizePromptTags(to.slice(0, 80)))}", which is not an allowed next stage (allowed: ${allowed.join(', ')})`;
  if (reason === undefined || reason === '') return `gave no reason for choosing "${to}"`;
  return { to, reason };
}
