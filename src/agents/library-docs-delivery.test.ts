import { describe, it, expect } from 'vitest';
import { ClaudeCodeProvider } from './claude-code.js';
import { CodexProvider } from './codex.js';
import { CursorProvider } from './cursor.js';
import { LIBRARY_DOCS_CLAUSE } from '../context/library-docs.js';
import { implementReviewSimplifyStages, STAGE } from '../pipeline/pipeline.js';
import { linearTracker } from '../runners/linear.js';
import type { AgentProvider } from './provider.js';
import type { ExecResult, IsolatedSandboxProvider } from '../sandbox/provider.js';

/** Runs the real adapter against a sandbox that records every exec's command and stdin. */
async function delivered(agent: AgentProvider, prompt: string): Promise<string> {
  const seen: string[] = [];
  const sandbox = {
    exec: async (command: string, opts?: { input?: string }): Promise<ExecResult> => {
      seen.push(command, opts?.input ?? '');
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  } as unknown as IsolatedSandboxProvider;
  try {
    for await (const turn of agent.run({ prompt, sandbox, workdir: '/workspace', home: '/root' })) void turn;
  } catch { /* empty canned output; only the delivered text matters */ }
  return seen.join('\n');
}

const implementerPrompts = (): string[] => {
  const linear = linearTracker({ linearKey: 'k' } as never).stages();
  return [implementReviewSimplifyStages(), linear].map((s) => s.find((x) => x.name === STAGE.IMPLEMENTER)!.promptTemplate!);
};

describe('library docs instruction reaches each real provider adapter', () => {
  const providers: [string, () => AgentProvider][] = [
    ['claude', () => new ClaudeCodeProvider()],
    ['codex', () => new CodexProvider()],
    ['cursor', () => new CursorProvider()],
  ];
  it.each(providers)('%s', async (_name, make) => {
    for (const template of implementerPrompts()) {
      expect(await delivered(make(), template)).toContain(LIBRARY_DOCS_CLAUSE);
    }
  });
});
