import { describe, expect, it, vi } from 'vitest';
import { runReviewAgent } from './review-agent.js';
import { AgentError } from '../core/errors.js';
import type { AgentSession } from '../runners/agent-session.js';

function session(name: string, secrets: Record<string, string>): { session: AgentSession; prepare: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } {
  const prepare = vi.fn(async () => ({}));
  const close = vi.fn(async () => undefined);
  return { session: { agents: { agent: { name }, secrets }, prepare, close } as never, prepare, close };
}

const input = { stageName: 'pr-review' as const, taskId: 't', repoPath: '/repo', target: async () => ({ baseBranch: 'main', instructionRef: 'main' }), isRetry: false, prompt: () => 'p' };

describe('runReviewAgent', () => {
  it.each([['CODEX_AUTH_JSON', '{"auth_mode":"chatgpt"}'], ['OPENAI_API_KEY', 'sk-real']])(
    'refuses a codex review with %s in the sandbox, before anything runs, and closes the session',
    async (name, value) => {
      const s = session('codex', { [name]: value });
      await expect(runReviewAgent(s.session, input)).rejects.toThrow(AgentError);
      await expect(runReviewAgent(s.session, input)).rejects.toThrow(new RegExp(`${name}.*LLM proxy`));
      expect(s.prepare).not.toHaveBeenCalled();
      expect(s.close).toHaveBeenCalled();
    },
  );
});
