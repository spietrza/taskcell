import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorktreeManager } from '../worktree/manager.js';
import { disposeContext, prepareContext, runAgent } from '../core/taskcell.js';
import { CodexProvider } from '../agents/codex.js';
import { CursorProvider } from '../agents/cursor.js';
import { CustomProvider } from '../agents/custom.js';
import { PROVIDER_NAMES, makeProvider } from '../agents/registry.js';
import { agentCapabilities } from '../agents/provider.js';
import { repairUntilGreen } from './repair-gate.js';
import { STAGE, adversarySystemPrompt, runStages } from './pipeline.js';
import type { RepairGateOptions } from './repair-gate.js';
import type { PipelineStage, StageOutcome } from './pipeline.js';
import type { AgentProvider } from '../agents/provider.js';
import type { ExecOptions, ExecResult, IsolatedSandboxProvider } from '../sandbox/provider.js';
import type { RunResult } from '../core/types.js';

let repo: string;
beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'vg-caps-'));
  await execa('git', ['init', '-b', 'main'], { cwd: repo });
  await writeFile(join(repo, 'README.md'), '# r');
  await execa('git', ['add', '.'], { cwd: repo });
  await execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init'], { cwd: repo });
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

const CODEX_OUT = [
  JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }),
  JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'hi' } }),
  JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
].join('\n');
const CURSOR_OUT = [
  JSON.stringify({ type: 'assistant', session_id: 's1', message: { content: [{ type: 'text', text: 'hi' }] } }),
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'hi', session_id: 's1' }),
].join('\n');

/** Sandbox that records every stdin the CLI receives and answers with canned CLI output. */
function recordingSandbox(cliOut: string, stdins: string[]): IsolatedSandboxProvider {
  return {
    id: 'fake',
    start: async (): Promise<void> => {},
    exec: async (command: string, opts: ExecOptions = {}): Promise<ExecResult> => {
      if (command.includes('$HOME') && !command.startsWith('codex') && !command.startsWith('agent')) return { stdout: '/root', stderr: '', exitCode: 0 };
      if (opts.input !== undefined) {
        stdins.push(opts.input);
        return { stdout: cliOut, stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
    execStream: () => ({ stdout: (async function* () {})(), result: Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }) }),
    copyIn: async (): Promise<void> => {},
    copyFileOut: async (): Promise<void> => {},
    exists: async (): Promise<boolean> => true,
    destroy: async (): Promise<void> => {},
  } as unknown as IsolatedSandboxProvider;
}

describe('agent capabilities', () => {
  it('every built-in provider and custom provider declares them', () => {
    for (const name of PROVIDER_NAMES) expect(makeProvider(name).capabilities, name).toBeDefined();
    expect(new CustomProvider({ name: 'p', baseUrl: 'https://x.example.com' }).capabilities).toBeDefined();
  });

  it('a Codex run carries the system prompt at the head of the stdin prompt', async () => {
    const stdins: string[] = [];
    const ctx = await prepareContext({ taskId: 'c1', localRepoPath: repo, baseBranch: 'main', start: 'base', sandbox: recordingSandbox(CODEX_OUT, stdins) }, { worktrees: new WorktreeManager(repo) });
    await runAgent(ctx, { promptTemplate: 'the task', agent: new CodexProvider(), systemPrompt: 'SYS' });
    expect(stdins).toEqual(['SYS\n\nthe task']);
    await disposeContext(ctx);
  });

  it("the Codex reviewer's prompt contains the adversary system prompt", async () => {
    const stdins: string[] = [];
    const ctx = await prepareContext({ taskId: 'c2', localRepoPath: repo, baseBranch: 'main', start: 'base', sandbox: recordingSandbox(CODEX_OUT, stdins) }, { worktrees: new WorktreeManager(repo) });
    await runAgent(ctx, { promptTemplate: 'review', agent: new CodexProvider(), systemPrompt: adversarySystemPrompt(), toolPolicy: 'read-only' });
    expect(stdins[0]).toContain(adversarySystemPrompt());
    await disposeContext(ctx);
  });

  it('Cursor gets the system prompt prepended exactly once', async () => {
    const stdins: string[] = [];
    const ctx = await prepareContext({ taskId: 'c3', localRepoPath: repo, baseBranch: 'main', start: 'base', sandbox: recordingSandbox(CURSOR_OUT, stdins) }, { worktrees: new WorktreeManager(repo) });
    await runAgent(ctx, { promptTemplate: 'the task', agent: new CursorProvider(), systemPrompt: 'SYS' });
    expect(stdins).toEqual(['SYS\n\nthe task']);
    await disposeContext(ctx);
  });

  it('an incomplete Codex stage is resumed with the original task prompt, not a bare nudge', async () => {
    const stdins: string[] = [];
    const ctx = await prepareContext({ taskId: 'c4', localRepoPath: repo, baseBranch: 'main', start: 'base', sandbox: recordingSandbox(CODEX_OUT, stdins) }, { worktrees: new WorktreeManager(repo) });
    const stages: PipelineStage[] = [{ name: STAGE.IMPLEMENTER, promptTemplate: 'implement {{TITLE}}', systemPrompt: 'SYS', resumeUntilComplete: 1 }];
    await runStages(ctx, stages, { agent: new CodexProvider(), variables: { TITLE: 'the issue' } });
    expect(stdins).toHaveLength(2);
    expect(stdins[1]).toContain('implement the issue');
    expect(stdins[1]).toContain('You stopped before signaling completion');
    expect(stdins[1]?.startsWith('SYS\n\n')).toBe(true);
    await disposeContext(ctx);
  });

  it('a repair-gate iteration on a non-resuming provider re-sends the original prompt', async () => {
    const noResume = { name: 'codex', capabilities: { systemPrompt: 'prepend', resume: false }, run: vi.fn() } as unknown as AgentProvider;
    const outcomes: StageOutcome[] = [{ name: STAGE.IMPLEMENTER, result: { completed: true, exitReason: 'completed', turns: 1, finalText: '', sessionId: 't', prompt: 'ORIGINAL TASK' } as RunResult }];
    const run = vi.fn<NonNullable<RepairGateOptions<{ pass: boolean; feedback: string }>['run']>>(() => Promise.resolve(outcomes[0]!.result));
    let calls = 0;
    await repairUntilGreen({} as never, {
      label: 't',
      gate: async () => ({ pass: ++calls > 1, feedback: 'FAILING TESTS' }),
      agents: { agent: noResume },
      outcomes,
      pipeline: [{ name: STAGE.IMPLEMENTER, promptTemplate: 'p' }],
      maxIterations: 1,
      run,
      log: () => {},
    });
    const input = run.mock.calls[0]![1];
    expect(input.resumeSessionId).toBeUndefined();
    expect(input.variables?.['PROMPT'] ?? JSON.stringify(input)).toContain('ORIGINAL TASK');
    expect(JSON.stringify(input)).toContain('FAILING TESTS');
  });

  it('defaults to native/resume for providers that predate the declaration', () => {
    expect(agentCapabilities({})).toEqual({ systemPrompt: 'native', resume: true });
  });
});

