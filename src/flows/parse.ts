import { parse as hcl2json } from '@cdktf/hcl2json';
import { FlowLoopError, loopError } from './loop.js';
import { stagePromptProblem, stageSkillsProblem } from './stage-extras.js';
import type { FlowDoc, LoopDecl, StageDecl, StageGate, StageOverrides, StageTransition } from './types.js';

/**
 * Parse an HCL flow file into a typed FlowDoc. Uses HashiCorp's real HCL parser (@cdktf/hcl2json,
 * WASM) so quoting/heredocs/comments are handled correctly. Scalars arrive unwrapped; repeated
 * blocks (`stage`, `loop`, `meta`) arrive as arrays — stage source order is preserved because
 * stages are label-less blocks (a labeled `stage "x" {}` would deserialize to an order-losing
 * name-keyed object). Unknown keys throw (typo protection); a loop the runner cannot run throws
 * (see loopError; `until = "user_accept"` is deferred — see spec).
 */
export async function parseFlowHcl(src: string): Promise<FlowDoc> {
  const json = (await hcl2json('flow.hcl', src)) as Record<string, unknown>;
  const flow = json['flow'];
  if (flow === undefined) throw new Error('expected exactly one flow block, found none');
  // A label-less `flow {}` deserializes to an array; a labeled block to a name-keyed object.
  if (Array.isArray(flow) || typeof flow !== 'object') {
    throw new Error('flow block is missing its "<name>" label');
  }
  const names = Object.keys(flow as Record<string, unknown>);
  if (names.length !== 1) throw new Error(`expected exactly one flow block, found ${names.length}`);
  const name = names[0]!;
  const bodies = (flow as Record<string, unknown>)[name];
  // A second label (`flow "a" "b" {}`) leaves `bodies` a nested object, not the block array.
  if (!Array.isArray(bodies)) throw new Error(`flow "${name}" has an invalid or extra label`);
  if (bodies.length !== 1) throw new Error(`expected exactly one flow block named "${name}", found ${bodies.length}`);
  const body = bodies[0] as Record<string, unknown>;

  const label = body['label'];
  if (typeof label !== 'string') throw new Error(`flow "${name}" is missing a string label`);
  rejectUnknownKeys(body, FLOW_KEYS, `flow "${name}"`);

  const meta = parseMeta(body['meta']);
  const stages = parseStages(body['stage'], name);
  let loops: LoopDecl[];
  try {
    loops = parseLoops(body['loop']);
    const problem = loopError(stages, loops);
    if (problem !== undefined) throw new Error(problem);
  } catch (err) {
    throw new FlowLoopError(name, (err as Error).message);
  }
  return {
    name,
    label,
    stages,
    loops,
    ...(meta !== undefined ? { meta } : {}),
  };
}

const OVERRIDE_KEYS = new Set(['model', 'effort', 'max_turns', 'provider', 'resume_previous', 'prompt', 'skills']);
const FLOW_KEYS = new Set(['label', 'meta', 'stage', 'loop']);
const LOOP_KEYS = new Set(['stages', 'until', 'max']);

/** Throw on any key outside the allowed set — typo protection (spec §"HCL flow format v1"). */
function rejectUnknownKeys(block: Record<string, unknown>, allowed: Set<string>, where: string): void {
  for (const key of Object.keys(block)) {
    if (!allowed.has(key)) throw new Error(`unknown key "${key}" in ${where}`);
  }
}

function parseStages(raw: unknown, flowName: string): StageDecl[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`flow "${flowName}" stages must be label-less \`stage {}\` blocks`);
  return raw.map((s) => parseStage(s as Record<string, unknown>));
}

function parseStage(block: Record<string, unknown>): StageDecl {
  const name = block['name'];
  if (typeof name !== 'string' || name.trim() === '') throw new Error('a stage block is missing a string `name`');

  const overrides: StageOverrides = {};
  for (const [key, value] of Object.entries(block)) {
    if (key === 'name' || key === 'ref' || key === 'meta' || key === 'gate' || key === 'next') continue;
    if (!OVERRIDE_KEYS.has(key)) throw new Error(`unknown key "${key}" in stage "${name}"`);
    applyOverride(overrides, key, value, name);
  }

  const ref = block['ref'];
  if (ref !== undefined && typeof ref !== 'string') throw new Error(`stage "${name}" ref must be a string`);

  const meta = parseMeta(block['meta']);
  const gate = parseGate(block['gate'], name);
  const next = parseNext(block['next'], name);
  return {
    name,
    ...(typeof ref === 'string' ? { ref } : {}),
    overrides,
    ...(gate !== undefined ? { gate } : {}),
    ...(next !== undefined ? { next } : {}),
    ...(meta !== undefined ? { meta } : {}),
  };
}

function parseGate(raw: unknown, stage: string): StageGate | undefined {
  if (raw === undefined) return undefined;
  const blocks = Array.isArray(raw) ? raw : [raw];
  const block = blocks[0] as unknown;
  if (blocks.length !== 1 || block === null || typeof block !== 'object') throw new Error(`stage "${stage}" takes one gate block`);
  const { approve, ask_when: askWhen, ...rest } = block as Record<string, unknown>;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) throw new Error(`unknown key "${unknown}" in stage "${stage}" gate`);
  if (approve === true && askWhen === undefined) return { approve: true };
  if (approve === undefined && typeof askWhen === 'string' && askWhen.trim() !== '') return { askWhen };
  throw new Error(`stage "${stage}" gate needs either approve = true or ask_when = "<condition>"`);
}

function parseNext(raw: unknown, stage: string): StageTransition[] | undefined {
  if (raw === undefined) return undefined;
  const bad = (): Error => new Error(`stage "${stage}" next needs to = "<stage or end>" and when = "<condition>"`);
  if (!Array.isArray(raw)) throw bad();
  return raw.map((entry: unknown) => {
    if (entry === null || typeof entry !== 'object') throw bad();
    const { to, when, ...rest } = entry as Record<string, unknown>;
    const unknown = Object.keys(rest)[0];
    if (unknown !== undefined) throw new Error(`unknown key "${unknown}" in stage "${stage}" next`);
    if (typeof to !== 'string' || to === '' || typeof when !== 'string' || when.trim() === '') throw bad();
    return { to, when };
  });
}

function applyOverride(o: StageOverrides, key: string, value: unknown, stage: string): void {
  switch (key) {
    case 'model':
      if (typeof value !== 'string') throw new Error(`stage "${stage}" model must be a string`);
      o.model = value;
      return;
    case 'provider':
      if (typeof value !== 'string') throw new Error(`stage "${stage}" provider must be a string`);
      o.provider = value;
      return;
    case 'effort':
      if (value !== 'low' && value !== 'medium' && value !== 'high' && value !== 'xhigh' && value !== 'max') {
        throw new Error(`stage "${stage}" effort must be low|medium|high|xhigh|max`);
      }
      o.effort = value;
      return;
    case 'max_turns':
      if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
        throw new Error(`stage "${stage}" max_turns must be a positive integer`);
      }
      o.maxTurns = value;
      return;
    case 'resume_previous':
      if (typeof value !== 'boolean') throw new Error(`stage "${stage}" resume_previous must be a boolean`);
      o.resumePrevious = value;
      return;
    case 'prompt': {
      const problem = stagePromptProblem(value);
      if (problem !== undefined) throw new Error(`stage "${stage}" ${problem}`);
      o.prompt = value as string;
      return;
    }
    case 'skills': {
      const problem = stageSkillsProblem(value);
      if (problem !== undefined) throw new Error(`stage "${stage}" ${problem}`);
      o.skills = value as string[];
      return;
    }
    default:
      throw new Error(`unknown key "${key}" in stage "${stage}"`);
  }
}

function parseLoops(raw: unknown): LoopDecl[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('loop must be a block');
  return raw.map((l) => {
    const block = l as Record<string, unknown>;
    rejectUnknownKeys(block, LOOP_KEYS, 'loop');
    const stages = block['stages'];
    const until = block['until'];
    const max = block['max'];
    if (!Array.isArray(stages) || !stages.every((s) => typeof s === 'string')) {
      throw new Error('loop stages must be a list of strings');
    }
    if (typeof until !== 'string') throw new Error('loop until must be a string');
    if (typeof max !== 'number' || !Number.isInteger(max) || max <= 0) throw new Error('loop max must be a positive integer');
    return { stages: stages as string[], until, max };
  });
}

/** A `meta {}` block deserializes to a single-element array; return its object verbatim. */
function parseMeta(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) {
    if (raw.length !== 1) throw new Error(`expected at most one meta block, found ${raw.length}`);
    raw = raw[0];
  }
  if (raw === null || typeof raw !== 'object') throw new Error('meta must be a block, not a scalar');
  return raw as Record<string, unknown>;
}
