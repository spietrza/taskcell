import { constants } from 'node:os';
import { AgentError, ProviderLimitError, isRateLimitError } from '../core/errors.js';
import { readEnv } from '../core/env.js';
import { injectedSecretValues, redactForPublish } from '../core/secret-scan.js';
import type { ExecResult } from '../sandbox/provider.js';
import type { AgentRunInput, AgentTurn, AgentRunOutput, AgentUsage } from './provider.js';
import { shellQuote, assistantText } from './shell.js';
import { isSafeSessionId } from './session-store.js';
import { createTrace, type TraceResult } from '../core/run-trace.js';
import { parseClaudeUtilization, recordUtilization } from '../core/usage-cap.js';

/** How the Anthropic credential of a sandbox's `claude` runs is billed, recorded host-side when the session opens (the sandbox may hold only a proxy nonce). */
const claudeBilling = new WeakMap<object, 'api' | 'subscription'>();
export const setClaudeBilling = (sandbox: object, billing: 'api' | 'subscription'): void => void claudeBilling.set(sandbox, billing);

interface StreamContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  input?: unknown;
}

interface StreamMessage {
  type?: string;
  subtype?: string;
  session_id?: string;
  model?: string;
  message?: { content?: StreamContentBlock[]; model?: string };
  result?: string;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number };
  total_cost_usd?: number;
  model_usage_since_last_result?: Record<string, { costUSD?: number }>;
}

/**
 * Minutes of total stream silence after which the session is ended as idle (`TASKCELL_IDLE_TIMEOUT_MIN`, 0 = off).
 * Any stream line counts as activity. Open tools get a longer, bounded silence window.
 */
const DEFAULT_IDLE_TIMEOUT_MIN = 8;
const BASH_MAX_TIMEOUT_MS = 600_000;

/** `stopReason` an idle-ended session reports; core maps it to exitReason `idle`. */
export const IDLE_STOP_REASON = 'idle_timeout';

/**
 * Headroom between the per-call Bash cap and the idle watchdog. The CLI prints nothing while one tool
 * call runs, so a call that outlives the watchdog (a hung test run, a server that never exits) ended the
 * whole session as idle (#1767). Capping each Bash call below the idle window makes the CLI kill that
 * call and hand the agent a timeout it can act on, instead of stalling the session.
 */
const BASH_CAP_HEADROOM_MS = 60_000;

function idleTimeoutMs(): number {
  const raw = Number(readEnv('TASKCELL_IDLE_TIMEOUT_MIN') ?? DEFAULT_IDLE_TIMEOUT_MIN);
  return Number.isFinite(raw) && raw >= 0 ? raw * 60_000 : DEFAULT_IDLE_TIMEOUT_MIN * 60_000;
}

/** Model id the CLI stamps on messages it fabricates locally (API errors), never on real output. */
const SYNTHETIC_MODEL = '<synthetic>';

/** One assistant content block, rendered for the diagnostic log — never the full tool input, just enough to see what it was. */
function summarizeBlock(block: StreamContentBlock): string {
  if (block.type === 'text') return block.text ?? '';
  if (block.type === 'thinking') return `[thinking] ${(block.thinking ?? '').slice(0, 200)}`;
  if (block.type === 'tool_use') return `[tool_use:${block.name ?? '?'}] ${JSON.stringify(block.input ?? {}).slice(0, 200)}`;
  return `[${block.type ?? 'unknown'}]`;
}

/** The last assistant message's content, whatever shape it took — the only evidence left when no text reached finalText. */
function summarizeAssistantMessage(msg: StreamMessage): string {
  return (msg.message?.content ?? []).map(summarizeBlock).join(' ').trim();
}

/** `exit 134` → `exit 134, SIGABRT`: a shell reports a child killed by signal N as 128+N. */
export function describeExit(exitCode: number): string {
  const signal = Object.entries(constants.signals).find(([, n]) => n === exitCode - 128)?.[0];
  return signal !== undefined ? `exit ${exitCode}, ${signal}` : `exit ${exitCode}`;
}

function toUsage(raw: StreamMessage['usage']): AgentUsage | undefined {
  if (raw === undefined) return undefined;
  return {
    inputTokens: raw.input_tokens ?? 0,
    outputTokens: raw.output_tokens ?? 0,
    cacheReadInputTokens: raw.cache_read_input_tokens ?? 0,
  };
}

/** Last cumulative `total_cost_usd` seen per session id, so a resume without a cost breakdown records only its delta. */
const sessionTotals = new Map<string, number>();
/** Bound on `sessionTotals` so a long-lived worker does not retain one entry per session it ever ran. */
const MAX_SESSION_TOTALS = 1000;

/**
 * Run the in-sandbox `claude` CLI (stream-json) with the given arg list and parse its NDJSON event
 * stream into assistant turns + a run summary. Shared by ClaudeCodeProvider (Anthropic) and ZaiProvider
 * (z.ai GLM, which reuses the same Claude Code CLI pointed at z.ai's Anthropic-compatible endpoint).
 *
 * The caller owns arg construction (effort, model, mcp, etc.); this function owns the prompt-feeding,
 * stream parsing, and the graceful-exit invariant (only a genuine crash with no `result` event is an
 * error — the CLI returns non-zero for graceful stops like max_turns/max_budget too).
 */
export async function* runClaudeCli(
  input: AgentRunInput,
  buildArgs: (input: AgentRunInput) => string[],
  /** Provider whose plan window the stream's rate_limit_event reports on (usage cap); none = not recorded. */
  usageProvider?: string,
): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
  const command = `claude ${buildArgs(input).map(shellQuote).join(' ')}`;
  const idleMs = idleTimeoutMs();
  let idleAt: number | undefined;
  let windowMs = idleMs;
  let res: ExecResult;
  let traced: TraceResult | undefined;
  if (idleMs > 0 && typeof input.sandbox.execStream === 'function') {
    const abort = new AbortController();
    // Allow Bash's ten minutes plus headroom. Scale down for short configured watchdogs.
    const toolIdleMs = Math.max(idleMs, Math.min(2 * idleMs, BASH_MAX_TIMEOUT_MS + BASH_CAP_HEADROOM_MS));
    const bashCapMs = Math.min(BASH_MAX_TIMEOUT_MS, toolIdleMs - BASH_CAP_HEADROOM_MS);
    const stream = input.sandbox.execStream(command, {
      cwd: input.workdir,
      input: input.prompt,
      // MCP tool calls are just as silent while they run, so they get the same cap.
      ...(bashCapMs > 0
        ? { env: { BASH_MAX_TIMEOUT_MS: String(bashCapMs), BASH_DEFAULT_TIMEOUT_MS: String(Math.min(bashCapMs, 120_000)), MCP_TOOL_TIMEOUT: String(bashCapMs) } }
        : {}),
      signal: input.signal !== undefined ? AbortSignal.any([input.signal, abort.signal]) : abort.signal,
    });
    const lines: string[] = [];
    const trace = createTrace(Date.now(), injectedSecretValues());
    let timer: NodeJS.Timeout | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        idleAt = Date.now();
        abort.abort();
      }, windowMs);
    };
    arm();
    try {
      for await (const line of stream.stdout) {
        lines.push(line);
        if (idleAt !== undefined) continue;
        windowMs = trace.add(Date.now(), line) ? toolIdleMs : idleMs;
        arm();
      }
    } catch (cause) {
      if (idleAt === undefined) throw cause;
    } finally {
      clearTimeout(timer);
    }
    traced = trace.finish(idleAt);
    const done = await stream.result;
    res = { ...done, stdout: lines.join('\n') };
  } else {
    res = await input.sandbox.exec(command, {
      cwd: input.workdir,
      input: input.prompt,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
  }

  let sessionId: string | undefined = input.resumeSessionId;
  let finalText = '';
  let turns = 0;
  let usage: AgentUsage | undefined;
  let costUsd: number | undefined;
  let totalCostUsd: number | undefined;
  let totalIsCost = false;
  let model: string | undefined;
  let sawResult = false;
  let parsedAny = false;
  let realTurns = 0;
  let droppedSessionId = false;
  let lastBlock: string | undefined;
  let stopReason: string | undefined;

  for (const line of res.stdout.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let msg: StreamMessage;
    try {
      msg = JSON.parse(trimmed) as StreamMessage;
    } catch {
      continue; // skip non-JSON diagnostic lines
    }
    parsedAny = true;
    if (usageProvider !== undefined) {
      const utilization = parseClaudeUtilization(msg);
      if (utilization !== undefined) recordUtilization(usageProvider, utilization);
    }
    // The id names host files on capture/restore and the agent controls this stream: keep only a
    // plain id token, so a forged `session_id` cannot smuggle a path (it is treated as no session).
    if (msg.session_id !== undefined) {
      if (typeof msg.session_id === 'string' && isSafeSessionId(msg.session_id)) sessionId = msg.session_id;
      else droppedSessionId = true;
    }
    if (typeof msg.model === 'string') model = msg.model;
    else if (typeof msg.message?.model === 'string') model = msg.message.model;
    if (msg.type === 'assistant') {
      // Captured for every assistant message, not just ones with text: when the run ends without any
      // text block (all thinking/tool_use), this is the only evidence of what the tokens actually went to.
      const summary = summarizeAssistantMessage(msg);
      if (summary !== '') lastBlock = summary;
      const text = assistantText(msg);
      if (text !== '') {
        turns += 1;
        if (msg.message?.model !== SYNTHETIC_MODEL) realTurns += 1;
        finalText = text;
        yield sessionId !== undefined ? { text, sessionId } : { text };
      }
    } else if (msg.type === 'result') {
      sawResult = true;
      // Keep the accumulated assistant text when the terminal event carries an empty result: the CLI
      // can end a run on a thinking-only message and report result:"" even though real text already
      // streamed. Overwriting here would silently discard it (and any <tech_spec> it contained).
      if (typeof msg.result === 'string' && msg.result !== '') finalText = msg.result;
      usage = toUsage(msg.usage);
      // On `--resume`, total_cost_usd is the whole session's running total; the since-last-result
      // breakdown is this invocation only, so prefer it to avoid recounting earlier attempts.
      // An invalid breakdown (negative, non-finite, or summing to non-finite) falls back to the total: it feeds the budget.
      const valid = (c: unknown): c is number => typeof c === 'number' && Number.isFinite(c) && c >= 0;
      const sinceCosts = Object.values(msg.model_usage_since_last_result ?? {}).map((m) => m?.costUSD);
      const sinceSum = sinceCosts.length > 0 && sinceCosts.every(valid) ? sinceCosts.reduce((a, b) => a + b, 0) : undefined;
      if (sinceSum !== undefined && Number.isFinite(sinceSum)) costUsd = sinceSum;
      else if (typeof msg.total_cost_usd === 'number') {
        costUsd = msg.total_cost_usd;
        totalIsCost = true;
      }
      // Only a finite, non-negative total may be subtracted from or cached: an Infinity would zero every later delta.
      totalCostUsd = valid(msg.total_cost_usd) ? msg.total_cost_usd : undefined;
      // The CLI's own classification of why the turn ended (e.g. 'success', 'error_max_turns',
      // 'error_during_execution') — the terminal_reason/stop-reason callers need when finalText is empty.
      if (typeof msg.subtype === 'string') stopReason = msg.subtype;
    }
  }

  // Without a usable breakdown the fallback total is the whole session's on `--resume`: count only what is new
  // since the last total seen for that session (never negative).
  if (totalCostUsd !== undefined) {
    if (totalIsCost && input.resumeSessionId !== undefined) {
      costUsd = Math.max(0, totalCostUsd - (sessionTotals.get(input.resumeSessionId) ?? 0));
    }
    if (sessionId !== undefined) {
      // Re-insert so Map order is least-recently-updated first, then drop the oldest past the cap.
      sessionTotals.delete(sessionId);
      sessionTotals.set(sessionId, totalCostUsd);
      if (sessionTotals.size > MAX_SESSION_TOTALS) sessionTotals.delete(sessionTotals.keys().next().value as string);
    }
  }

  if (droppedSessionId) console.warn('taskcell: ignored a malformed session_id in the claude stream (no resume from it)');

  // Only a genuine crash (no result produced) is an error. The CLI returns a non-zero exit code
  // for graceful stops too (max_turns, max_budget), so do not treat exit code alone as failure.
  // Both streams, as in codex.ts: a CLI killed by a signal leaves only the shell's one-line "Aborted" on
  // stderr, which used to hide the stdout tail showing what it was doing. Redacted: this text is posted
  // as an issue comment.
  const detail = (): string => {
    const err = redactForPublish(res.stderr.trim()).slice(-1500);
    const out = redactForPublish(res.stdout.trim()).slice(-600);
    return [err !== '' ? `stderr: ${err}` : '', out !== '' ? `stdout: ${out}` : ''].filter(Boolean).join(' | ') || '(no output)';
  };
  const exit = describeExit(res.exitCode);
  if (idleAt !== undefined) {
    // Name the call still open at the cut (tool name only: its label may hold secrets), so the run log says which call hung.
    const stalled = traced?.timing.stalledTool?.tool;
    console.warn(
      `taskcell: idle for ${windowMs / 60_000} min, no stream output${stalled !== undefined ? ` while a ${stalled} call was running` : ''} — ending the session as incomplete and resumable`,
    );
    stopReason = IDLE_STOP_REASON;
  } else if (!parsedAny) {
    throw new AgentError(`Agent produced no parseable output (${exit}): ${detail()}`);
  }
  if (!sawResult && idleAt === undefined) {
    // A missing terminal `result` event after real work already streamed (assistant turns + a session id)
    // and a clean exit is a truncated/cut stream — a long SSE severed by a corp MITM proxy, or the CLI
    // stopping without its summary — NOT a crash. Salvage the turns so the stage lands as `incomplete` and
    // the resume loop can continue the SAME session, instead of throwing away an expensive run. A non-zero
    // exit, zero turns, or no session id (nothing to resume) stays a genuine crash.
    if (res.exitCode !== 0 || turns === 0 || sessionId === undefined) {
      // The run record is only written for a stage that returns, so the partial transcript of a crashed
      // one would be lost: keep its tail in the run log.
      // shortcut: tail only (a full stream-json transcript is megabytes), persist it in the run store if a crash needs more.
      console.error(
        `taskcell: claude exited without a result (${exit}, ${turns} turns${sessionId !== undefined ? `, session ${sessionId}` : ''})\n` +
          `--- claude stdout (tail) ---\n${redactForPublish(res.stdout.slice(-20_000))}\n--- claude stderr ---\n${redactForPublish(res.stderr.slice(-5000))}`,
      );
      throw new AgentError(`Agent exited without a result (${exit}): ${detail()}`);
    }
    console.warn(
      `taskcell: claude stream ended without a result event (exit 0, ${turns} turns) — treating the stage as incomplete and resumable`,
    );
  }

  // Every assistant message came back stamped `<synthetic>`: the CLI never reached the model and
  // fabricated the text itself (an API/gateway error), which is why such runs report zero tokens and
  // zero cost. Resuming replays the same failing request, so fail loudly with the CLI's own message
  // instead of surfacing it as an `incomplete` stage and spending the resume budget on it.
  if (turns > 0 && realTurns === 0) {
    const message = `Provider returned no completion (exit ${res.exitCode}): ${finalText.trim().slice(0, 600)}`;
    // Synthetic assistant messages are the Claude CLI's structured provider-error channel. Only
    // this payload may become a typed limit; crash diagnostics and stdout/stderr tails never do.
    throw isRateLimitError(new AgentError(finalText)) ? new ProviderLimitError(message) : new AgentError(message);
  }

  const output: AgentRunOutput = { finalText, turns, transcript: res.stdout };
  if (sessionId !== undefined) output.sessionId = sessionId;
  if (usage !== undefined) output.usage = usage;
  if (costUsd !== undefined) output.costUsd = costUsd;
  // Only the Claude provider runs on the Anthropic credential; on a subscription its CLI cost is a list price, not a charge.
  const billing = usageProvider === 'claude-code' ? claudeBilling.get(input.sandbox) : undefined;
  if (billing !== undefined) output.billing = billing;
  if (stopReason !== undefined) output.stopReason = stopReason;
  // Only worth keeping when the run ended with nothing in finalText: otherwise finalText already is the evidence.
  if (finalText === '' && lastBlock !== undefined) output.lastBlock = lastBlock;
  if (model !== undefined) output.model = model;
  if (traced !== undefined) output.trace = traced;
  return output;
}
