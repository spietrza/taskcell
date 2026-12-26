import { describe, it, expect, vi } from 'vitest';
import { runClaudeCli, IDLE_STOP_REASON, setClaudeBilling } from './claude-stream.js';
import type { IsolatedSandboxProvider, ExecResult } from '../sandbox/provider.js';
import type { AgentRunInput, AgentRunOutput } from './provider.js';
import { AgentError, ProviderLimitError } from '../core/errors.js';
import { buildClaudeArgs } from './claude-code.js';

function fakeSandbox(stdout: string, exitCode: number = 0): IsolatedSandboxProvider {
  return {
    exec: async (): Promise<ExecResult> => ({ stdout, stderr: '', exitCode }),
  } as unknown as IsolatedSandboxProvider;
}

function capturingSandbox(
  stdout: string,
  exitCode: number = 0,
): { sandbox: IsolatedSandboxProvider; captured: { command: string; opts: Record<string, unknown> | undefined } } {
  const captured: { command: string; opts: Record<string, unknown> | undefined } = { command: '', opts: undefined };
  return {
    captured,
    sandbox: {
      exec: async (command: string, opts?: Record<string, unknown>): Promise<ExecResult> => {
        captured.command = command;
        captured.opts = opts;
        return { stdout, stderr: '', exitCode };
      },
    } as unknown as IsolatedSandboxProvider,
  };
}

const noArgs = (): string[] => [];

const streamJson = [
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' }),
  JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'working' }, { type: 'tool_use' }, { type: 'text', text: '' }] },
  }),
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    session_id: 'sess-1',
    result: 'done',
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 80 },
    total_cost_usd: 0.01,
  }),
].join('\n');

function input(sandbox: IsolatedSandboxProvider, overrides: Partial<AgentRunInput> = {}): AgentRunInput {
  return { prompt: 'do it', sandbox, workdir: '/workspace', home: '/root', ...overrides };
}

async function drain(
  sandbox: IsolatedSandboxProvider,
  overrides: Partial<AgentRunInput> = {},
): Promise<{ turns: Array<{ text: string; sessionId?: string }>; out: AgentRunOutput }> {
  const gen = runClaudeCli(input(sandbox, overrides), noArgs);
  const turns: Array<{ text: string; sessionId?: string }> = [];
  for (;;) {
    const n = await gen.next();
    if (n.done) return { turns, out: n.value };
    turns.push(n.value);
  }
}

async function expectRunRejects(
  sandbox: IsolatedSandboxProvider,
  pattern: RegExp,
  overrides: Partial<AgentRunInput> = {},
): Promise<void> {
  const gen = runClaudeCli(input(sandbox, overrides), noArgs);
  await expect(
    (async () => {
      for await (const turn of gen) void turn;
    })(),
  ).rejects.toThrow(pattern);
}

describe('runClaudeCli', () => {
  it('yields assistant turns in order, filtering non-text and empty-text blocks', async () => {
    const { turns, out } = await drain(fakeSandbox(streamJson));
    expect(turns.map((t) => t.text)).toEqual(['working']);
    expect(out.turns).toBe(1);
  });

  it('collects usage, cost, and result overrides finalText', async () => {
    const { out } = await drain(fakeSandbox(streamJson));
    expect(out.finalText).toBe('done');
    expect(out.usage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 80 });
    expect(out.costUsd).toBe(0.01);
  });

  it('reports the billing mode recorded for the sandbox on Claude runs only, keeping the CLI cost', async () => {
    const sandbox = fakeSandbox(streamJson);
    setClaudeBilling(sandbox, 'subscription');
    const run = async (provider?: string): Promise<AgentRunOutput> => {
      const gen = runClaudeCli(input(sandbox), noArgs, provider);
      for (;;) {
        const n = await gen.next();
        if (n.done) return n.value;
      }
    };
    const claude = await run('claude-code');
    expect(claude.billing).toBe('subscription');
    expect(claude.costUsd).toBe(0.01);
    expect((await run()).billing).toBeUndefined();
  });

  // Observed on data-controls-engine#2489: the CLI ended on a thinking-only message and reported
  // result:"" after real text had streamed. Overwriting finalText there discards the run's output.
  it('keeps the streamed assistant text when the result event carries an empty string', async () => {
    const emptyResult = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '<tech_spec>S</tech_spec>' }] } }),
      JSON.stringify({ type: 'result', result: '', total_cost_usd: 1.67 }),
    ].join('\n');
    const { out } = await drain(fakeSandbox(emptyResult, 0));
    expect(out.finalText).toBe('<tech_spec>S</tech_spec>');
    expect(out.costUsd).toBe(1.67); // the rest of the result event is still honoured
  });

  it('counts only this invocation on a resumed session with a cumulative total_cost_usd', async () => {
    const resumed = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } }),
      JSON.stringify({
        type: 'result',
        result: 'ok',
        total_cost_usd: 1.6936318,
        modelUsage: { m: { costUSD: 1.6936318 } },
        model_usage_since_last_result: { m: { costUSD: 0.501074 } },
      }),
    ].join('\n');
    const { out } = await drain(fakeSandbox(resumed, 0));
    expect(out.costUsd).toBeCloseTo(0.501074, 6);
  });

  it('falls back to total_cost_usd when the since-last-result breakdown is invalid', async () => {
    const withSince = (since: Record<string, unknown>): string =>
      JSON.stringify({ type: 'result', result: 'ok', total_cost_usd: 0.42, model_usage_since_last_result: since });
    for (const since of [
      { m: { costUSD: -0.1 } },
      { m: { costUSD: Number.NaN } },
      { a: { costUSD: Number.MAX_VALUE }, b: { costUSD: Number.MAX_VALUE } },
      { m: { costUSD: '0.1' } },
    ]) {
      const { out } = await drain(fakeSandbox(withSince(since), 0));
      expect(out.costUsd).toBe(0.42);
    }
  });

  it('a resumed run passes --resume and returns only this invocation\'s cost', async () => {
    const resumed = JSON.stringify({
      type: 'result',
      result: 'ok',
      total_cost_usd: 1.69,
      model_usage_since_last_result: { m: { costUSD: 0.5 } },
    });
    const { sandbox, captured } = capturingSandbox(resumed, 0);
    const gen = runClaudeCli(input(sandbox, { resumeSessionId: 'sess-prev' }), buildClaudeArgs);
    let n = await gen.next();
    while (!n.done) n = await gen.next();
    expect(captured.command).toMatch(/'--resume' 'sess-prev'/);
    expect(n.value.costUsd).toBe(0.5);
  });

  it('does not throw on a non-zero exit when a result was produced (graceful stop e.g. max_turns)', async () => {
    const { out } = await drain(fakeSandbox(streamJson, 1));
    expect(out.finalText).toBe('done');
  });

  it('throws "without a result" on a non-zero exit with parsed output but no result event', async () => {
    const partial = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await expectRunRejects(fakeSandbox(partial, 1), /without a result/);
    await expectRunRejects(fakeSandbox(partial, 1), /exit 1/);
  });

  it('names the signal and keeps both streams when the CLI is killed mid-run (exit 134)', async () => {
    const partial = JSON.stringify({ type: 'assistant', session_id: 'sess-1', message: { content: [{ type: 'text', text: 'working' }] } });
    const sandbox = {
      exec: async (): Promise<ExecResult> => ({ stdout: partial, stderr: 'Aborted (core dumped)', exitCode: 134 }),
    } as unknown as IsolatedSandboxProvider;
    await expectRunRejects(sandbox, /\(exit 134, SIGABRT\): stderr: Aborted \(core dumped\) \| stdout: .*working/);
  });

  it('salvages a cut stream (exit 0 + assistant turns + session, no result) as an incomplete resumable run', async () => {
    const cut = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'writing tests' }] } }),
    ].join('\n');
    const { out } = await drain(fakeSandbox(cut, 0));
    expect(out.finalText).toBe('writing tests'); // last streamed turn kept
    expect(out.sessionId).toBe('sess-1'); // session preserved → resume loop can continue
    expect(out.usage).toBeUndefined(); // no result event → no usage/cost
    expect(out.costUsd).toBeUndefined();
  });

  it('still throws on a cut stream with turns but no session id (nothing to resume)', async () => {
    const cut = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } });
    await expectRunRejects(fakeSandbox(cut, 0), /without a result/);
  });

  it('still throws on a clean exit with a session but zero assistant turns (no work to salvage)', async () => {
    const initOnly = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    await expectRunRejects(fakeSandbox(initOnly, 0), /without a result/);
  });

  it('throws "no parseable output" when every line is non-JSON', async () => {
    await expectRunRejects(fakeSandbox('fatal crash output', 1), /no parseable output/);
    await expectRunRejects(fakeSandbox('fatal crash output', 1), /exit 1/);
  });

  it('throws "no parseable output" on empty stdout', async () => {
    await expectRunRejects(fakeSandbox('', 1), /no parseable output/);
  });

  it('throws with the CLI error text when every assistant turn is synthetic (gateway never answered)', async () => {
    // Shape of a real Meridian failure: init reports the requested model, the only assistant message is
    // one the CLI fabricated itself, and the result event carries zero tokens and zero cost.
    const syntheticOnly = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-fable-5-1' }),
      JSON.stringify({
        type: 'assistant',
        session_id: 'sess-1',
        message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 500 upstream stream closed' }] },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        session_id: 'sess-1',
        result: '',
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 },
        total_cost_usd: 0,
      }),
    ].join('\n');
    await expectRunRejects(fakeSandbox(syntheticOnly, 0), /Provider returned no completion/);
    await expectRunRejects(fakeSandbox(syntheticOnly, 0), /API Error: 500 upstream stream closed/);
  });

  it('types only a structured synthetic refusal as a provider limit, never a crash diagnostic tail', async () => {
    const limited = [
      JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 429 rate_limit_error' }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', result: '' }),
    ].join('\n');
    const drainError = async (stdout: string, exitCode: number): Promise<unknown> => {
      const gen = runClaudeCli(input(fakeSandbox(stdout, exitCode)), noArgs);
      return (async () => {
        for await (const turn of gen) void turn;
      })().catch((error: unknown) => error);
    };
    expect(await drainError(limited, 0)).toBeInstanceOf(ProviderLimitError);
    const crash = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    const sandbox = {
      exec: async (): Promise<ExecResult> => ({ stdout: crash, stderr: 'process crashed after logging rate_limit_error status code 429', exitCode: 1 }),
    } as unknown as IsolatedSandboxProvider;
    const error = await (async () => {
      const gen = runClaudeCli(input(sandbox), noArgs);
      return (async () => {
        for await (const turn of gen) void turn;
      })().catch((caught: unknown) => caught);
    })();
    expect(error).toBeInstanceOf(AgentError);
    expect(error).not.toBeInstanceOf(ProviderLimitError);
  });

  it.each(['session limit reached', 'usage limit reached'])('types the short refusal "%s" as a provider limit', async (text) => {
    const stdout = [
      JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', result: '' }),
    ].join('\n');
    await expect(drain(fakeSandbox(stdout))).rejects.toBeInstanceOf(ProviderLimitError);
  });

  it('does not fire the synthetic guard when a real assistant turn also streamed', async () => {
    const mixed = [
      JSON.stringify({
        type: 'assistant',
        session_id: 'sess-1',
        message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: overloaded' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        session_id: 'sess-1',
        message: { model: 'claude-fable-5-1', content: [{ type: 'text', text: 'real output' }] },
      }),
      JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sess-1', result: 'real output' }),
    ].join('\n');
    const { out } = await drain(fakeSandbox(mixed));
    expect(out.finalText).toBe('real output');
  });

  it('skips interleaved non-JSON diagnostic lines without failing the parse', async () => {
    const withDiagnostics = `WARN: something noisy\n${streamJson}\nWARN: trailer`;
    const { out } = await drain(fakeSandbox(withDiagnostics));
    expect(out.sessionId).toBe('sess-1');
    expect(out.finalText).toBe('done');
  });

  it('captures session_id from the stream and seeds it from resumeSessionId when absent', async () => {
    const { out } = await drain(fakeSandbox(streamJson));
    expect(out.sessionId).toBe('sess-1');

    const noSessionStream = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'hi' }),
    ].join('\n');
    const { turns, out: out2 } = await drain(fakeSandbox(noSessionStream), { resumeSessionId: 'resumed-1' });
    expect(out2.sessionId).toBe('resumed-1');
    expect(turns[0]?.sessionId).toBe('resumed-1');
  });

  it('captures model from a top-level field, or from nested message.model', async () => {
    const topLevelModelStream = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' }),
      JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sess-1', model: 'claude-x', result: 'done' }),
    ].join('\n');
    const { out } = await drain(fakeSandbox(topLevelModelStream));
    expect(out.model).toBe('claude-x');

    const nestedModelStream = [
      JSON.stringify({
        type: 'assistant',
        message: { model: 'claude-y', content: [{ type: 'text', text: 'hi' }] },
      }),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'done' }),
    ].join('\n');
    const { out: out2 } = await drain(fakeSandbox(nestedModelStream));
    expect(out2.model).toBe('claude-y');
  });

  it('omits usage/cost/model/sessionId keys entirely when absent from the stream', async () => {
    const minimal = JSON.stringify({ type: 'result', subtype: 'success', result: 'done' });
    const { out } = await drain(fakeSandbox(minimal));
    expect('usage' in out).toBe(false);
    expect('costUsd' in out).toBe(false);
    expect('model' in out).toBe(false);
    expect('sessionId' in out).toBe(false);
  });

  it('omits usage when the result event carries no usage field, even though result is present', async () => {
    const noUsage = JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sess-1', result: 'done' });
    const { out } = await drain(fakeSandbox(noUsage));
    expect(out.finalText).toBe('done');
    expect('usage' in out).toBe(false);
  });

  it('feeds the prompt as exec input and runs a claude command', async () => {
    const { sandbox, captured } = capturingSandbox(streamJson);
    const { out } = await drain(sandbox);
    expect(out.finalText).toBe('done');
    expect(captured.command.startsWith('claude')).toBe(true);
    expect(captured.opts?.input).toBe('do it');
  });

  it('drops a forged session_id that is not a plain id token', async () => {
    const forged = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', session_id: '../../runs/metrics', result: 'done' }),
    ].join('\n');
    const { out } = await drain(fakeSandbox(forged));
    expect(out.sessionId).toBe('sess-1');

    const onlyForged = JSON.stringify({ type: 'result', subtype: 'success', session_id: '/etc/passwd', result: 'done' });
    expect((await drain(fakeSandbox(onlyForged))).out.sessionId).toBeUndefined();
  });
});

describe('runClaudeCli idle watchdog', () => {
  const streamSandbox = (gen: (signal: AbortSignal) => AsyncIterable<string>): IsolatedSandboxProvider =>
    ({
      execStream: (_c: string, o: { signal: AbortSignal }) => {
        const stdout = gen(o.signal);
        return { stdout, result: Promise.resolve({ stdout: '', stderr: '', exitCode: o.signal.aborted ? 143 : 0 }) };
      },
    }) as unknown as IsolatedSandboxProvider;
  const drain = async (g: AsyncGenerator<unknown, AgentRunOutput, void>): Promise<AgentRunOutput> => {
    for (;;) {
      const n = await g.next();
      if (n.done) return n.value;
    }
  };
  const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); });
    });
  const lines = streamJson.split('\n');

  it('ends a silent session as idle, resumable', async () => {
    process.env.TASKCELL_IDLE_TIMEOUT_MIN = String(0.02 / 60); // 20 ms
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const sandbox = streamSandbox(async function* (signal) {
        yield lines[0]!;
        yield lines[1]!;
        await sleep(5000, signal);
      });
      const out = await drain(runClaudeCli(input(sandbox), noArgs));
      expect(out.stopReason).toBe(IDLE_STOP_REASON);
      expect(out.sessionId).toBe('sess-1');
      expect(warn.mock.calls.some((c) => String(c[0]).includes('idle for'))).toBe(true);
    } finally {
      warn.mockRestore();
      delete process.env.TASKCELL_IDLE_TIMEOUT_MIN;
    }
  });

  it('names the tool call still open when the session goes idle', async () => {
    process.env.TASKCELL_IDLE_TIMEOUT_MIN = String(0.02 / 60); // 20 ms
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const sandbox = streamSandbox(async function* (signal) {
        yield lines[0]!;
        yield JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }] } });
        await sleep(5000, signal);
      });
      const out = await drain(runClaudeCli(input(sandbox), noArgs));
      expect(out.stopReason).toBe(IDLE_STOP_REASON);
      expect(warn.mock.calls.some((c) => String(c[0]).includes('while a Bash call was running'))).toBe(true);
      expect(out.trace?.timing.stalledTool?.tool).toBe('Bash');
      expect(out.trace?.timing.stalledTool?.ms).toBeGreaterThanOrEqual(39);
      expect(out.trace?.timing.slowest[0]?.tool).toBe('Bash');
    } finally {
      warn.mockRestore();
      delete process.env.TASKCELL_IDLE_TIMEOUT_MIN;
    }
  });

  it('keeps parallel tool grace across a large result and drains buffered output without changing the cut', async () => {
    vi.useFakeTimers();
    process.env.TASKCELL_IDLE_TIMEOUT_MIN = String(0.04 / 60);
    try {
      const sandbox = streamSandbox(async function* (signal) {
        yield JSON.stringify({ type: 'assistant', message: { content: [
          { type: 'tool_use', id: 'a', name: 'Read' },
          { type: 'tool_use', id: 'b', name: 'Bash' },
        ] } });
        yield JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'x'.repeat(2_000_001) }] } });
        await sleep(5000, signal);
        yield JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b' }] } });
        yield lines[0]!;
        yield JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'buffered' }] } });
      });
      const pending = drain(runClaudeCli(input(sandbox), noArgs));
      await vi.advanceTimersByTimeAsync(80);
      const out = await pending;
      expect(out.stopReason).toBe(IDLE_STOP_REASON);
      expect(out.trace?.timing.stalledTool).toMatchObject({ tool: 'Bash', ms: 80 });
      expect(out.sessionId).toBe('sess-1');
      expect(out.finalText).toBe('buffered');
    } finally {
      vi.useRealTimers();
      delete process.env.TASKCELL_IDLE_TIMEOUT_MIN;
    }
  });

  it('gives an oversized tool start the tool grace and names it on the idle cut', async () => {
    vi.useFakeTimers();
    process.env.TASKCELL_IDLE_TIMEOUT_MIN = String(0.04 / 60); // 40 ms, 80 ms with a tool open
    try {
      let aborted = false;
      const sandbox = streamSandbox(async function* (signal) {
        signal.addEventListener('abort', () => { aborted = true; });
        yield lines[0]!;
        yield JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: 'big.txt', content: 'x'.repeat(2_000_001) } }] } });
        await sleep(5000, signal);
      });
      const pending = drain(runClaudeCli(input(sandbox), noArgs));
      await vi.advanceTimersByTimeAsync(79);
      expect(aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const out = await pending;
      expect(out.stopReason).toBe(IDLE_STOP_REASON);
      expect(out.trace?.timing.stalledTool).toMatchObject({ tool: 'Write', ms: 80 });
    } finally {
      vi.useRealTimers();
      delete process.env.TASKCELL_IDLE_TIMEOUT_MIN;
    }
  });

  it('keeps the tool grace and the stalled call across an oversized progress event followed by silence', async () => {
    vi.useFakeTimers();
    process.env.TASKCELL_IDLE_TIMEOUT_MIN = String(0.04 / 60); // 40 ms, 80 ms with a tool open
    try {
      let aborted = false;
      const sandbox = streamSandbox(async function* (signal) {
        signal.addEventListener('abort', () => { aborted = true; });
        yield lines[0]!;
        yield JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }] } });
        yield JSON.stringify({ type: 'system', subtype: 'progress', data: { tool_use_id: 't1', output: 'x'.repeat(2_000_001) } });
        await sleep(5000, signal);
      });
      const pending = drain(runClaudeCli(input(sandbox), noArgs));
      await vi.advanceTimersByTimeAsync(79);
      expect(aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const out = await pending;
      expect(out.stopReason).toBe(IDLE_STOP_REASON);
      expect(out.trace?.timing.stalledTool).toMatchObject({ tool: 'Bash', ms: 80 });
    } finally {
      vi.useRealTimers();
      delete process.env.TASKCELL_IDLE_TIMEOUT_MIN;
    }
  });

  it('does not blame a long call that already finished when the model then goes silent', async () => {
    process.env.TASKCELL_IDLE_TIMEOUT_MIN = String(0.04 / 60); // 40 ms
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let aborted = false;
      const sandbox = streamSandbox(async function* (signal) {
        signal.addEventListener('abort', () => { aborted = true; });
        yield lines[0]!;
        yield JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }] } });
        // Other stream lines keep the watchdog fed while the call runs past the idle window.
        for (let i = 0; i < 8; i++) {
          await sleep(10, signal);
          yield JSON.stringify({ type: 'system', subtype: 'progress' });
        }
        yield JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
        await sleep(5000, signal);
      });
      const pending = drain(runClaudeCli(input(sandbox), noArgs));
      await vi.advanceTimersByTimeAsync(80 + 39);
      expect(aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(aborted).toBe(true);
      const out = await pending;
      expect(out.stopReason).toBe(IDLE_STOP_REASON);
      expect(out.trace?.timing.slowest[0]?.tool).toBe('Bash');
      expect(out.trace?.timing.slowest[0]?.ms).toBeGreaterThanOrEqual(40);
      expect(warn.mock.calls.some((c) => String(c[0]).includes('idle for'))).toBe(true);
      expect(warn.mock.calls.some((c) => String(c[0]).includes('call was running'))).toBe(false);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
      delete process.env.TASKCELL_IDLE_TIMEOUT_MIN;
    }
  });

  it('caps each Bash call below the idle window, so one hung call cannot stall the session', async () => {
    process.env.TASKCELL_IDLE_TIMEOUT_MIN = '8';
    try {
      let env: Record<string, string> | undefined;
      const sandbox = {
        execStream: (_c: string, o: { env?: Record<string, string> }) => {
          env = o.env;
          return { stdout: (async function* () { yield lines[0]!; yield lines[2]!; })(), result: Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }) };
        },
      } as unknown as IsolatedSandboxProvider;
      await drain(runClaudeCli(input(sandbox), noArgs));
      expect(env).toEqual({ BASH_MAX_TIMEOUT_MS: '600000', BASH_DEFAULT_TIMEOUT_MS: '120000', MCP_TOOL_TIMEOUT: '600000' });
    } finally {
      delete process.env.TASKCELL_IDLE_TIMEOUT_MIN;
    }
  });

  it('continuous output never trips it', async () => {
    process.env.TASKCELL_IDLE_TIMEOUT_MIN = String(0.1 / 60); // 100 ms
    try {
      const sandbox = streamSandbox(async function* () {
        yield lines[0]!;
        for (let i = 0; i < 6; i++) {
          await sleep(40);
          yield JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result' }] } });
        }
        yield lines[2]!;
      });
      const out = await drain(runClaudeCli(input(sandbox), noArgs));
      expect(out.stopReason).toBe('success');
      expect(out.finalText).toBe('done');
    } finally {
      delete process.env.TASKCELL_IDLE_TIMEOUT_MIN;
    }
  });
});

describe('runClaudeCli trace', () => {
  const use = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }] } });
  const res = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } });
  const done = JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sess-1', result: 'ok' });
  const drain = async (g: AsyncGenerator<unknown, AgentRunOutput, void>): Promise<AgentRunOutput> => {
    for (;;) {
      const n = await g.next();
      if (n.done) return n.value;
    }
  };

  it('records the model/tool split on the streamed path and none on the buffered one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const sandbox = {
        execStream: () => ({
          stdout: (async function* () {
            vi.advanceTimersByTime(1000);
            yield use;
            vi.advanceTimersByTime(4000);
            yield res;
            vi.advanceTimersByTime(500);
            yield done;
          })(),
          result: Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }),
        }),
      } as unknown as IsolatedSandboxProvider;
      const out = await drain(runClaudeCli(input(sandbox), noArgs));
      expect(out.trace?.timing).toMatchObject({ modelMs: 1500, toolMs: 4000, toolCalls: 1, toolErrors: 0 });
      expect(out.trace?.timing.slowest).toEqual([{ tool: 'Bash', label: 'pnpm', ms: 4000 }]);

      process.env.TASKCELL_IDLE_TIMEOUT_MIN = '0';
      const buffered = await drain(runClaudeCli(input(fakeSandbox([use, res, done].join('\n'))), noArgs));
      expect(buffered.trace).toBeUndefined();
    } finally {
      delete process.env.TASKCELL_IDLE_TIMEOUT_MIN;
      vi.useRealTimers();
    }
  });
});
