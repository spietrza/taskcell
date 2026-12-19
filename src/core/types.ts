import type { IsolatedSandboxProvider } from '../sandbox/provider.js';
import type { AgentProvider, AgentUsage, ToolPolicy } from '../agents/provider.js';
import type { TaskcellLogger } from './logger.js';
import type { RunTrace, StageTiming } from './run-trace.js';

export type { ReasoningEffort } from '../wire.js';
import type { ReasoningEffort } from '../wire.js';

export type ExitReason = 'completed' | 'incomplete' | 'maxTurns' | 'timeout' | 'idle' | 'error' | 'needs_human' | 'budget_exceeded';

export interface RunOptions {
  taskId: string;
  localRepoPath: string;
  baseBranch?: string;
  reuse?: boolean;
  /** Keep a local base that is ahead of/diverged from origin (default: outside CI only). See resolveRemoteBaseRef. */
  keepLocalIfAhead?: boolean;
  promptTemplate: string;
  variables?: Record<string, string>;
  skills?: string[];
  effort?: ReasoningEffort;
  maxTurns?: number;
  maxBudgetUsd?: number;
  timeoutMs?: number;
  resumeSessionId?: string;
  systemPrompt?: string;
  mcpConfig?: string;
  allowedTools?: string[];
  toolPolicy?: ToolPolicy;
  model?: string;
  sandbox: IsolatedSandboxProvider;
  agent: AgentProvider;
  logger?: TaskcellLogger;
  signal?: AbortSignal;
}

export interface RunResult extends StageTiming {
  taskId: string;
  completed: boolean;
  exitReason: ExitReason;
  turns: number;
  sessionId?: string;
  worktreePath: string;
  worktreePreserved: boolean;
  diff?: string;
  finalText: string;
  usage?: AgentUsage;
  costUsd?: number;
  /** In-memory only (never persisted): API-price estimate carried across merged attempts that ran on different models; null = not priceable. */
  mergedEstCostUsd?: number | null;
  /** In-memory only (never persisted): API-equivalent cost carried across merged attempts on different models, whatever was billed; null = not priceable. */
  mergedApiEquivUsd?: number | null;
  /** In-memory only: per-model amounts of attempts folded across models, so each model keeps its own cost; `apiEquivalentUsd` null = not priceable, absent = no usage. */
  modelCosts?: Array<{ model?: string; costUsd: number; apiEquivalentUsd?: number | null }>;
  /** In-memory only: how the provider billed the run (Codex: `api` with an API key, `subscription` with a ChatGPT login); absent = unknown. */
  billing?: 'api' | 'subscription';
  cacheEfficiency?: number;
  /** Wall-clock duration of the agent run, in milliseconds. */
  durationMs?: number;
  /** Raw agent output (stream-json), persisted as the run transcript; omitted from run.json. */
  transcript?: string;
  /** Per-event timing of a streamed Claude run, written to `<ts>.trace.json`; omitted from run.json. */
  trace?: RunTrace;
  /** Host-parsed skill ids carried across folded attempts; persisted only to the stage metric. */
  skillsUsed?: string[];
  /** In-memory only: the provider counts cached tokens inside `usage.inputTokens` (Codex); drives the estimate's cache split. */
  cachedInInput?: true;
  /** Model actually used for the run: the provider-reported model, falling back to the configured one. */
  model?: string;
  /** The CLI's own classification of why the turn ended (e.g. 'success', 'error_max_turns'). See AgentRunOutput.stopReason. */
  stopReason?: string;
  /** Truncated summary of the last assistant message's content when finalText ended up empty. See AgentRunOutput.lastBlock. */
  lastBlock?: string;
  /** In-memory only: the rendered stage prompt of the first attempt, re-sent where a provider cannot resume. */
  prompt?: string;
  /** Number of agent calls folded into this result (resumes, repairs, fork variants); absent = 1. */
  attempts?: number;
  /** Exit reason of the FIRST attempt when more than one was folded in — keeps a truncation visible after a repair. */
  firstExitReason?: ExitReason;
  /** Exit reason of every folded attempt, in order; present only when attempts > 1. */
  exitReasons?: ExitReason[];
  /** Set from a typed provider/usage-cap signal when this stage ended on a limit; never inferred from text. */
  stoppedBy?: 'provider-limit';
}
