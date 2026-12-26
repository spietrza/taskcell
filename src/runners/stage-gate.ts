// Human gates between flow stages (`gate {}`): what a paused run records, and how the next run resumes from it.
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { escapePromptTags } from '../context/escape.js';
import { SandboxError } from '../core/errors.js';
import { redactForPublish } from '../core/secret-scan.js';
import { workflowPaths, type RunContext } from '../core/taskcell.js';
import { hostGitArgs } from '../worktree/host-git.js';
import { GATE_QUESTION_TAG } from '../pipeline/gate-question.js';
import { extractTag } from '../structured/extract.js';
import type { PipelineStage, RunStagesOptions, StageOutcome } from '../pipeline/pipeline.js';
import type { Task } from '../tasks/fetcher.js';
import { SANDBOX_WORKDIR } from './ui-screens.js';

/** A recorded stage's closing text is cut to its end: the deviation table, notes and questions are there. */
const MAX_OUTPUT_LENGTH = 8000;

export interface RecordedStage {
  name: string;
  finalText: string;
  completed: boolean;
  providerName?: string;
  choice?: StageOutcome['choice'];
}

export interface GateRecord {
  flow: string;
  /** The stage the run stopped after. */
  stage: string;
  kind: 'approve' | 'ask';
  /** {@link taskHash} of the task as the paused run read it. */
  hash: string;
  /** Every stage that ran, the gated one included. */
  outcomes: RecordedStage[];
  /** The paused run's changes against the base, as a binary git diff: one character per byte (latin1), so no file encoding is lost. */
  diff: string;
  /** Answers given to earlier gates of this run. */
  answers: GateAnswer[];
}

export interface GateAnswer {
  stage: string;
  text: string;
}

/** A gate with its answer: what the next run resumes from. */
export interface OpenGate {
  record: GateRecord;
  /** Every earlier answer plus this gate's. */
  answers: GateAnswer[];
  /** An approve gate answered with a plain approval; anything else re-runs the gated stage. */
  approved: boolean;
}

/** A stored gate that cannot be read. It is not "no gate": that would restart the flow and drop its answers. */
export class DamagedGateError extends Error {
  constructor(file: string) {
    super(`the gate file ${file} is damaged; a restored copy resumes the run only if the card has not changed since the gate and no run has started on it since; otherwise delete it to start from the first stage`);
    this.name = 'DamagedGateError';
  }
}

/** Where a task source keeps a gate. `replies` are only those of people with write access, oldest first. */
export interface GateStore {
  read(issueRef: string): Promise<{ record: GateRecord; replies: string[] } | undefined>;
  pause(issueRef: string, record: GateRecord): Promise<void>;
  /** The gate is answered and about to be resumed, or still unanswered: move the task's waiting state. */
  mark(issueRef: string, waiting: boolean): Promise<void>;
  /** The gate cannot be resumed: say why, and forget it. */
  restart(issueRef: string, why: string): Promise<void>;
  /** The resumed run finished. */
  close(issueRef: string): Promise<void>;
  /** The question is also recorded on the run (the hub's needs-you list reads it there). */
  asksOnRecord?: true;
}

const APPROVAL_RE = /^\s*(?:approved?|lgtm|ok(?:ay)?|yes|ship it|go ahead|looks good(?: to me)?|👍)\s*[.!]*\s*$/iu;

export const taskHash = (task: Pick<Task, 'title' | 'description'>): string =>
  createHash('sha256').update(`${task.title}\0${task.description}`).digest('hex');

/** Why a gate is stale: the reason its restart notice and the run give. */
export const TASK_CHANGED = 'the task changed since the gate';

export const GATE_MARKER = '<!-- taskcell:gate';
export const GATE_HEADER = '**Taskcell is waiting for you**';
/** Anchored at both ends: a comment that merely quotes a marker is not one. */
export const GATE_STATE_RE = /^\*\*Taskcell is waiting for you\*\*[\s\S]*\n<!-- taskcell:gate ([A-Za-z0-9+/=]+) -->\s*$/;
export const isGateComment = (body: string): boolean => GATE_STATE_RE.test(body) || body.startsWith(`${GATE_MARKER}-closed -->`);

/** The open gate of a task, `'waiting'` while nobody with write access answered it, `'stale'` when the task changed since, undefined when there is none. */
export async function openGate(store: GateStore, issueRef: string, task: Task): Promise<OpenGate | 'waiting' | 'stale' | undefined> {
  const found = await store.read(issueRef);
  if (found === undefined) return undefined;
  const { record, replies } = found;
  if (record.hash !== taskHash(task)) {
    await store.restart(issueRef, TASK_CHANGED);
    return 'stale';
  }
  const last = replies.at(-1);
  await store.mark(issueRef, last === undefined);
  if (last === undefined) return 'waiting';
  return {
    record,
    answers: [...record.answers, { stage: record.stage, text: replies.join('\n\n') }],
    approved: record.kind === 'approve' && APPROVAL_RE.test(last),
  };
}

export function gateRecord(input: {
  flow: string;
  stage: string;
  pipeline: readonly PipelineStage[];
  outcomes: readonly StageOutcome[];
  task: Task;
  diff: string;
  answers: GateAnswer[];
  secretValues: readonly string[];
}): GateRecord {
  const gate = input.pipeline.find((s) => s.name === input.stage)?.gate;
  const mask = (text: string): string => redactForPublish(text, input.secretValues);
  return {
    flow: input.flow,
    stage: input.stage,
    kind: gate !== undefined && 'approve' in gate ? 'approve' : 'ask',
    hash: taskHash(input.task),
    outcomes: input.outcomes.map((o) => ({
      name: o.name,
      finalText: mask(o.result.finalText).slice(-MAX_OUTPUT_LENGTH),
      completed: o.result.completed,
      ...(o.providerName !== undefined ? { providerName: o.providerName } : {}),
      ...(o.choice !== undefined ? { choice: { to: o.choice.to, reason: mask(o.choice.reason) } } : {}),
    })),
    diff: input.diff,
    answers: input.answers,
  };
}

export const gatedOutput = (record: GateRecord): string => record.outcomes.find((o) => o.name === record.stage)?.finalText ?? '';

/** The question a paused run puts to the human. */
export function gateQuestion(record: GateRecord): string {
  if (record.kind === 'approve' && !record.outcomes.some((o) => o.name === record.stage)) {
    return `The run stopped before stage "${record.stage}", which needs approval (a failed check or a spent budget). Reply to continue from here.`;
  }
  return record.kind === 'approve'
    ? `Approve the output of stage "${record.stage}"? Reply "approve" to continue; any other reply is treated as feedback and runs the stage again.`
    : (extractTag(gatedOutput(record), GATE_QUESTION_TAG) ?? '').trim();
}

/** The stage's output followed by the question: the end of it is what the hub shows. `restarted`: why an earlier gate was not resumed. */
export function gateAsk(record: GateRecord, restarted?: string): string {
  const note = restarted !== undefined ? `Started again from the first stage: ${restarted}.\n\n` : '';
  return `${gatedOutput(record).slice(-1200)}\n\n${note}${gateQuestion(record).slice(-700)}`.trim();
}

/**
 * The stage runner's `prior` for a resumed run: the stages before the resume point keep their recorded output. An
 * approval resumes after the gated stage; an answered question or a rejection runs that stage again. Undefined when the
 * record does not fit the pipeline. The replayed outcomes are recorded under this run (`ctx`), like its own stages.
 */
export function planResume(pipeline: readonly PipelineStage[], flow: string, gate: OpenGate, ctx: Pick<RunContext, 'taskId' | 'worktreePath'>): RunStagesOptions['prior'] {
  const { record } = gate;
  const at = pipeline.findIndex((s) => s.name === record.stage && s.gate !== undefined);
  if (record.flow !== flow || at === -1) return undefined;
  // A run can stop short of the gated stage: then it starts at the first stage that never ran. On a branching flow
  // a stage without a record may have been jumped over, so it starts after the last recorded one instead.
  const ran = new Set(record.outcomes.map((o) => o.name));
  const unreached = (): number => pipeline.some((s) => s.next !== undefined)
    ? Math.min(at, pipeline.reduce((last, s, i) => (ran.has(s.name) ? i : last), -1) + 1)
    : pipeline.findIndex((s, i) => i === at || !ran.has(s.name));
  const from = ran.has(record.stage) ? (gate.approved ? at + 1 : at) : unreached();
  const done = new Set(pipeline.slice(0, from).map((s) => s.name));
  // A replayed stage must still have made a choice the flow allows.
  const unchosen = record.outcomes.some((o) => {
    const next = done.has(o.name) ? pipeline.find((s) => s.name === o.name)?.next : undefined;
    return next !== undefined && !next.some((n) => n.to === o.choice?.to);
  });
  if (unchosen) return undefined;
  return {
    outcomes: record.outcomes.filter((o) => done.has(o.name)).map((o) => ({
      name: o.name,
      ...(o.providerName !== undefined ? { providerName: o.providerName } : {}),
      ...(o.choice !== undefined ? { choice: o.choice } : {}),
      result: { taskId: ctx.taskId, completed: o.completed, exitReason: o.completed ? 'completed' as const : 'incomplete' as const, turns: 0, worktreePath: ctx.worktreePath, worktreePreserved: false, finalText: o.finalText },
    })),
    spentUsd: 0,
    previousDiff: Buffer.from(record.diff, 'latin1').toString('utf8'),
    baseDiff: Buffer.from(record.diff, 'latin1'),
    rerun: new Set(pipeline.slice(from).map((s) => s.name)),
    from,
  };
}

/** Tell each ask_when stage when it may ask, and a resumed run's stages what the human answered. */
export function withGatePrompts(pipeline: readonly PipelineStage[], variables: Record<string, string>, resume?: OpenGate): PipelineStage[] {
  if (resume !== undefined) {
    const answers = resume.answers.map((a) => `<human_answer stage="${a.stage}">\n${escapePromptTags(a.text)}\n</human_answer>`).join('\n');
    variables.GATE_ANSWER = `This run paused for a human with write access to the repository, who answered:\n${answers}`;
    variables.GATE_PREVIOUS = `Your earlier output for this stage (its file changes are already in the tree). Act on the answer above:\n<previous_output>\n${escapePromptTags(gatedOutput(resume.record))}\n</previous_output>`;
  }
  return pipeline.map((stage, i) => {
    const parts = [stage.promptTemplate];
    if (resume !== undefined) {
      parts.push('{{GATE_ANSWER}}');
      if (!resume.approved && resume.record.stage === stage.name && gatedOutput(resume.record) !== '') parts.push('{{GATE_PREVIOUS}}');
    }
    if (stage.gate !== undefined && 'askWhen' in stage.gate) {
      variables[`GATE_CONDITION_${i}`] = escapePromptTags(stage.gate.askWhen);
      parts.push(`You may stop and ask a human, only when this condition holds: {{GATE_CONDITION_${i}}}\nIf it holds, do not guess and do not edit files: write your question inside <${GATE_QUESTION_TAG}></${GATE_QUESTION_TAG}>, then <promise>COMPLETE</promise>. If it does not hold, continue and do not write that tag.`);
    }
    return parts.length === 1 ? stage : { ...stage, promptTemplate: parts.join('\n\n') };
  });
}

/** Make new files visible to `git diff` and `git reset`. */
const intentToAdd = async (worktreePath: string): Promise<void> => {
  await execa('git', hostGitArgs(['add', '-A', '-N']), { cwd: worktreePath });
};

/** The worktree's uncommitted changes, new and binary files included, in {@link GateRecord.diff}'s encoding. */
export async function captureDiff(worktreePath: string): Promise<string> {
  await intentToAdd(worktreePath);
  // Explicit prefixes, no textconv, no color: the user's git config would make a diff `git apply` cannot read.
  return (await execa('git', hostGitArgs(['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', 'HEAD']), { cwd: worktreePath, stripFinalNewline: false, encoding: 'latin1' })).stdout;
}

export async function discardChanges(worktreePath: string): Promise<void> {
  await intentToAdd(worktreePath);
  await execa('git', hostGitArgs(['reset', '-q', '--hard']), { cwd: worktreePath });
  await execa('git', hostGitArgs(['clean', '-qfd']), { cwd: worktreePath });
}

/**
 * Apply a recorded diff to a fresh worktree. False (tree left clean) when it no longer applies, or when it touches CI
 * config: the record comes from outside the run, so it gets no more reach than a stage's copy-back.
 */
export async function restoreDiff(worktreePath: string, diff: string): Promise<boolean> {
  if (diff === '') return true;
  const applied = await execa('git', hostGitArgs(['apply', '--3way', '--whitespace=nowarn']), { cwd: worktreePath, input: Buffer.from(diff, 'latin1'), reject: false });
  const changed = (await execa('git', hostGitArgs(['diff', '--name-only', '--no-renames', '-z', 'HEAD']), { cwd: worktreePath })).stdout.split('\0').filter(Boolean);
  if (applied.exitCode === 0 && workflowPaths(changed).length === 0) return true;
  await discardChanges(worktreePath);
  return false;
}

const SANDBOX_PATCH_DIR = '/tmp/taskcell-gate';

/**
 * Put a recorded diff back on the worktree and in the sandbox, there as uncommitted edits on the clean baseline, so a
 * stage's `git diff HEAD` shows them. False (both left clean) when {@link restoreDiff} refuses it.
 */
export async function restoreChanges(ctx: Pick<RunContext, 'worktreePath' | 'sandbox'>, diff: string): Promise<boolean> {
  if (diff === '') return true;
  if (!(await restoreDiff(ctx.worktreePath, diff))) return false;
  const dir = await mkdtemp(join(tmpdir(), 'taskcell-gate-'));
  try {
    // Read back from the worktree: after a 3-way merge the recorded diff no longer matches the sandbox's base.
    const patch = await captureDiff(ctx.worktreePath);
    if (patch === '') return true;
    await writeFile(join(dir, 'changes.patch'), patch, 'latin1');
    await ctx.sandbox.copyIn(dir, SANDBOX_PATCH_DIR);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const applied = await ctx.sandbox.exec(`cd ${SANDBOX_WORKDIR} && git apply --whitespace=nowarn ${SANDBOX_PATCH_DIR}/changes.patch`);
  if (applied.exitCode !== 0) throw new SandboxError(`Could not restore the changes made before the gate in the sandbox: ${applied.stderr}`);
  return true;
}
