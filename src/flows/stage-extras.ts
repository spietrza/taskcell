import { isSkillId, MAX_NAMED_SKILLS } from '../context/named-skills.js';

/** Size cap on a stage's `prompt`: the same 4 KiB as retrospective memory, the other repo-supplied prompt block. */
export const MAX_STAGE_PROMPT_BYTES = 4096;

/** What is wrong with a stage's `prompt` value, or undefined. Shared by the HCL parser and the editor's doc check. */
export function stagePromptProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return 'prompt must be a non-blank string';
  return Buffer.byteLength(value, 'utf8') > MAX_STAGE_PROMPT_BYTES ? `prompt is longer than ${MAX_STAGE_PROMPT_BYTES} bytes` : undefined;
}

/** What is wrong with a stage's `skills` value, or undefined. Whether the ids are installed is checked separately. */
export function stageSkillsProblem(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0 || !value.every((v) => typeof v === 'string' && isSkillId(v))) {
    return 'skills must be a non-empty list of skill ids';
  }
  return value.length > MAX_NAMED_SKILLS ? `skills takes at most ${MAX_NAMED_SKILLS} skills` : undefined;
}
