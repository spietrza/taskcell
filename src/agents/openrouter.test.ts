import { describe, it, expect } from 'vitest';
import { OpenRouterProvider, OPENROUTER_DEFAULT_MODEL, OPENROUTER_BASE_URL, toOpenRouterModel } from './openrouter.js';
import type { IsolatedSandboxProvider, ExecResult } from '../sandbox/provider.js';
import type { AgentRunInput, AgentRunOutput } from './provider.js';
import { CODEX_PRICED_MODELS, OPENROUTER_PRICING } from '../core/openrouter-pricing.js';

function fakeSandbox(stdout: string, exitCode: number = 0): IsolatedSandboxProvider {
  return {
    exec: async (): Promise<ExecResult> => ({ stdout, stderr: '', exitCode }),
  } as unknown as IsolatedSandboxProvider;
}

const streamJson = [
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 'or-sess-1' }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'answering via openrouter' }] } }),
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    session_id: 'or-sess-1',
    result: 'final',
    usage: { input_tokens: 50, output_tokens: 12, cache_read_input_tokens: 30 },
  }),
].join('\n');

function input(sandbox: IsolatedSandboxProvider): AgentRunInput {
  return { prompt: 'do it', sandbox, workdir: '/workspace', home: '/root', effort: 'medium' };
}

async function drain(sandbox: IsolatedSandboxProvider): Promise<{ turns: string[]; out: AgentRunOutput }> {
  const gen = new OpenRouterProvider().run(input(sandbox));
  const turns: string[] = [];
  for (;;) {
    const n = await gen.next();
    if (n.done) return { turns, out: n.value };
    turns.push(n.value.text);
  }
}

async function captureCommand(extra: Partial<AgentRunInput> = {}): Promise<string> {
  let captured = '';
  const sandbox = {
    exec: async (command: string): Promise<ExecResult> => {
      captured = command;
      return { stdout: streamJson, stderr: '', exitCode: 0 };
    },
  } as unknown as IsolatedSandboxProvider;
  const gen = new OpenRouterProvider().run({ prompt: 'p', sandbox, workdir: '/workspace', home: '/root', ...extra });
  for await (const turn of gen) void turn;
  return captured;
}

describe('OpenRouterProvider', () => {
  it('parses the stream-json identically to the claude provider (shared runClaudeCli)', async () => {
    const { turns, out } = await drain(fakeSandbox(streamJson));
    expect(turns).toContain('answering via openrouter');
    expect(out.sessionId).toBe('or-sess-1');
    expect(out.finalText).toBe('final');
    expect(out.usage?.outputTokens).toBe(12);
    expect(out.usage?.cacheReadInputTokens).toBe(30);
  });

  it('always passes --model, defaulting to the OpenRouter Anthropic-slug model when none is given', async () => {
    const cmd = await captureCommand();
    expect(cmd).toContain('--model');
    expect(cmd).toContain(OPENROUTER_DEFAULT_MODEL);
  });

  it('maps Claude aliases/ids to OpenRouter slugs and rejects unknown bare names', async () => {
    expect(toOpenRouterModel('haiku')).toBe('anthropic/claude-haiku-5.5');
    expect(toOpenRouterModel('claude-sonnet-5')).toBe('anthropic/claude-sonnet-5');
    expect(toOpenRouterModel('z-ai/glm-5.2')).toBe('z-ai/glm-5.2');
    expect(() => toOpenRouterModel('opus-9')).toThrow(/not an OpenRouter slug/);
    const cmd = await captureCommand({ model: 'haiku' });
    expect(cmd).toContain('anthropic/claude-haiku-5.5');
    expect(cmd).not.toMatch(/--model haiku\b/);
  });

  it('maps exactly the bare names it mapped before the Codex price rows were added', () => {
    // toOpenRouterModel's behaviour on main, written out: the Codex (gpt-*) rows price estimates only.
    const mapped: Record<string, string> = {
      opus: 'anthropic/claude-opus-5.5',
      sonnet: 'anthropic/claude-sonnet-5.5',
      haiku: 'anthropic/claude-haiku-5.5',
      'claude-sonnet-5-5': 'anthropic/claude-sonnet-5.5',
      'claude-opus-5-5': 'anthropic/claude-opus-5.5',
      'claude-haiku-5-5': 'anthropic/claude-haiku-5.5',
      'claude-sonnet-5-6': 'anthropic/claude-sonnet-5.6',
      'claude-opus-5-6': 'anthropic/claude-opus-5.6',
      'claude-fable-5-2': 'anthropic/claude-fable-5.2',
      'claude-fable-5-1': 'anthropic/claude-fable-5.1',
      'claude-fable-5': 'anthropic/claude-fable-5',
      'claude-opus-4-8': 'anthropic/claude-opus-4.8',
      'claude-sonnet-4-6': 'anthropic/claude-sonnet-4.6',
      'claude-sonnet-5': 'anthropic/claude-sonnet-5',
      'claude-haiku-4-5-20251001': 'anthropic/claude-haiku-4.5',
      'glm-5.2': 'z-ai/glm-5.2',
      // A slug passes through untouched, priced or not.
      'openai/gpt-5': 'openai/gpt-5',
      'anthropic/claude-sonnet-4.6': 'anthropic/claude-sonnet-4.6',
    };
    for (const [name, slug] of Object.entries(mapped)) expect(toOpenRouterModel(name), name).toBe(slug);
    expect(Object.keys(OPENROUTER_PRICING).filter((k) => !k.includes('/')).sort()).toEqual(Object.keys(mapped).filter((k) => !k.includes('/')).sort());
    for (const name of [...Object.keys(CODEX_PRICED_MODELS), 'gpt-4o-mini', 'o4-mini']) {
      expect(() => toOpenRouterModel(name), name).toThrow(/not an OpenRouter slug/);
    }
    expect(() => toOpenRouterModel('gpt-5')).toThrow(/one of: (?!.*gpt-)/);
  });

  it('respects an explicit --provider-model override', async () => {
    const cmd = await captureCommand({ model: 'anthropic/claude-opus-4.8' });
    expect(cmd).toContain('--model');
    expect(cmd).toContain('anthropic/claude-opus-4.8');
    expect(cmd).not.toContain(`'${OPENROUTER_DEFAULT_MODEL}'`);
  });

  it('uses the same claude CLI + capability flags as the claude provider', async () => {
    const cmd = await captureCommand({ systemPrompt: 'SYS', mcpConfig: '/workspace/mcp.json', allowedTools: ['Read'] });
    expect(cmd.startsWith('claude ')).toBe(true);
    expect(cmd).toContain('--print');
    expect(cmd).toContain('--output-format');
    expect(cmd).toContain('stream-json');
    expect(cmd).toContain('--append-system-prompt');
    expect(cmd).toContain('--mcp-config');
    expect(cmd).toContain('--strict-mcp-config');
    expect(cmd).toContain('--allowed-tools');
  });

  it('does not throw on a non-zero exit when a result was produced (graceful stop)', async () => {
    const { out } = await drain(fakeSandbox(streamJson, 1));
    expect(out.finalText).toBe('final');
  });

  it('throws AgentError on a crash with no result', async () => {
    const gen = new OpenRouterProvider().run(input(fakeSandbox('fatal openrouter error', 1)));
    await expect(
      (async () => {
        for await (const turn of gen) void turn;
      })(),
    ).rejects.toThrow(/exit 1/);
  });

  it('exposes the OpenRouter Anthropic-skin base URL constant', () => {
    expect(OPENROUTER_BASE_URL).toBe('https://openrouter.ai/api');
  });
});
