import { AgentError } from '../core/errors.js';
import type { IsolatedSandboxProvider } from '../sandbox/provider.js';
import type { ReasoningEffort } from '../core/types.js';
import type { TraceResult } from '../core/run-trace.js';

/**
 * What the agent may do in the sandbox. `full` (default) is the implement/revise access; `read-only` is
 * Read/Grep/Glob only (the reviewer); `none` is no tools. An adapter that cannot enforce a policy must
 * throw AgentError before `sandbox.exec`, never run wide open.
 */
export type ToolPolicy = 'full' | 'read-only' | 'none';

/** Throw unless the adapter can express `policy`; call before the first `sandbox.exec`. */
export function assertToolPolicy(adapter: string, policy: ToolPolicy | undefined, supported: readonly ToolPolicy[]): void {
  const p = policy ?? 'full';
  if (p !== 'full' && !supported.includes(p)) throw new AgentError(`Agent "${adapter}" cannot enforce toolPolicy "${p}"`);
}

export interface AgentRunInput {
  prompt: string;
  sandbox: IsolatedSandboxProvider;
  workdir: string;
  home: string;
  effort?: ReasoningEffort;
  maxTurns?: number;
  maxBudgetUsd?: number;
  resumeSessionId?: string;
  forkSession?: boolean;
  systemPrompt?: string;
  mcpConfig?: string;
  allowedTools?: string[];
  /** Enforced tool restriction (default `full`); unlike `allowedTools`, which only pre-approves. */
  toolPolicy?: ToolPolicy;
  model?: string;
  signal?: AbortSignal;
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
}

/** Fraction of input tokens served from cache (0..1); a proxy for prompt-cache effectiveness. */
export function cacheEfficiency(usage: AgentUsage): number {
  const total = usage.inputTokens + usage.cacheReadInputTokens;
  return total === 0 ? 0 : usage.cacheReadInputTokens / total;
}

export interface AgentTurn {
  text: string;
  sessionId?: string;
}

export interface AgentRunOutput {
  finalText: string;
  sessionId?: string;
  turns: number;
  usage?: AgentUsage;
  costUsd?: number;
  /** Raw agent output (e.g. the stream-json), persisted as the run transcript. */
  transcript?: string;
  /** Host-stamped per-line timing of a streamed Claude run; absent on the buffered path and for other agents. */
  trace?: TraceResult;
  /** Model the provider actually ran, parsed from its output stream when available. */
  model?: string;
  /** Set by a provider whose `usage.inputTokens` already includes cache reads (Codex). */
  cachedInInput?: true;
  /** Set by a provider that knows how the run was billed (Codex: API key vs ChatGPT subscription; Claude: API key vs subscription token). */
  billing?: 'api' | 'subscription';
  /** The CLI's own classification of why the turn ended (e.g. 'success', 'error_max_turns'); the terminal_reason/stop-reason diagnostic for a run that ended with no final text. */
  stopReason?: string;
  /** Truncated summary of the last assistant message's content blocks; set only when finalText ended up empty, so there is still evidence of what the spent tokens went to (thinking/tool_use instead of a reply). */
  lastBlock?: string;
}

/** Which CLI an adapter drives — the trait callers need instead of matching provider names. */
export type AgentFamily = 'claude-cli' | 'codex' | 'cursor' | 'pi';

/**
 * The one table mapping an adapter name to its family. Every adapter that runs `runClaudeCli`
 * (claude-code, zai, openrouter, meridian, and every repo-configured custom provider) is
 * `claude-cli`: it writes a resumable session jsonl, reads skills from ~/.claude, and so on. Callers
 * read the trait here instead of keeping their own name lists, which drifted (openrouter, meridian
 * and customs silently lost session capture).
 */
const AGENT_FAMILIES: Readonly<Record<string, AgentFamily>> = {
  'claude-code': 'claude-cli',
  zai: 'claude-cli',
  openrouter: 'claude-cli',
  meridian: 'claude-cli',
  codex: 'codex',
  cursor: 'cursor',
  pi: 'pi',
};

/**
 * Family of an adapter by its `AgentProvider.name` (`'claude-code'`, `'zai'`, … or `custom:<name>`) —
 * NOT the registry key a user types (`'claude'`); see providerUpstream in registry.ts for that namespace.
 * An unknown name is a custom provider, which always drives the Claude CLI.
 */
export function agentFamily(adapterName: string | undefined): AgentFamily {
  return adapterName !== undefined && Object.hasOwn(AGENT_FAMILIES, adapterName) ? (AGENT_FAMILIES[adapterName] ?? 'claude-cli') : 'claude-cli';
}

/** True when the table names this adapter explicitly (built-ins must; customs fall through by design). */
export function agentFamilyIsExplicit(adapterName: string): boolean {
  return Object.hasOwn(AGENT_FAMILIES, adapterName);
}

/**
 * What an adapter honours of `AgentRunInput`; runAgent applies the fallbacks once, so no adapter silently drops a field.
 * `systemPrompt`: `native` = the CLI has a channel for it; `prepend` = runAgent leads the prompt with it.
 * `resume`: false = `resumeSessionId` is ignored, so callers re-send the full stage prompt instead of a bare nudge.
 */
export interface AgentCapabilities {
  systemPrompt: 'native' | 'prepend';
  resume: boolean;
}

/** Providers that predate the declaration (test doubles) are taken to honour both. */
export function agentCapabilities(agent: { capabilities?: AgentCapabilities }): AgentCapabilities {
  return agent.capabilities ?? { systemPrompt: 'native', resume: true };
}

export interface AgentProvider {
  readonly name: string;
  readonly capabilities?: AgentCapabilities;
  /** Run one agent invocation inside the sandbox; yields assistant turns, returns a summary. */
  run: (input: AgentRunInput) => AsyncGenerator<AgentTurn, AgentRunOutput, void>;
}
