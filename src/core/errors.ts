import type { RunResult } from './types.js';
import { redactForPublish } from './secret-scan.js';

export class TaskcellError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}
export class SandboxError extends TaskcellError {}
/** A flow stage did not name an allowed next stage. `outcomes`: the stage records so far, the failed one included. */
export class FlowTransitionError extends TaskcellError {
  constructor(message: string, readonly outcomes: readonly unknown[]) {
    super(message);
  }
}
/** A misconfigured command: the CLI prints the one-line message, without a stack trace. */
export class CliUsageError extends SandboxError {}
export class WorktreeError extends TaskcellError {}
/** The PR head fetched from origin is not the SHA the run read from the API: the branch moved mid-run. */
export class HeadMovedError extends WorktreeError {}
export class AgentError extends TaskcellError {}
/** A provider refusal identified from the provider CLI's structured error event, not diagnostic text. */
export class ProviderLimitError extends AgentError {}
/**
 * The primary provider failed and the fallback provider failed too, for its own (non-limit) reason.
 * The message carries both, so a primary rate limit still parks the run while the comment says the
 * fallback broke.
 */
export class FallbackFailedError extends AgentError {
  constructor(
    readonly primary: string,
    readonly fallback: string,
    primaryMessage: string,
    fallbackMessage: string,
    /** The first failure was a limit, typed or by wording: the run still parks (the message alone loses the type). */
    readonly primaryLimited = false,
  ) {
    super(`fallback provider ${fallback} failed (${fallbackMessage}) after primary provider ${primary} failed: ${primaryMessage}`);
  }
}
/** A run's skills registry could not load. The message names host paths: hub clients get publicSkillsError instead. */
export class SkillsLoadError extends TaskcellError {}
/** A stage hit its own wall-clock limit. Not an AgentError: the provider did not fail, so no fallback and no rate-limit hold. */
export class StageTimeoutError extends TaskcellError {
  /** What the dropped attempt reported before it was cut, so its cost still counts. */
  result?: RunResult;
}
/** A call refused before any request was made: retrying cannot help. */
export class NoRetryError extends TaskcellError {}
export class NotImplementedError extends TaskcellError {}
export class StructuredOutputError extends TaskcellError {}
export class WorkflowGuardError extends TaskcellError {}
/** A host write/delete under `.taskcell` refused because a path component is a symlink (or not a directory). */
export class StatePathError extends TaskcellError {}

/** Cap on stack lines carried into an issue comment: enough to name the failing site, short enough to skim. */
const FAILURE_STACK_LINES = 25;

/**
 * Failure text for an issue comment. `String(error)` alone drops the stack, so a bare
 * `TypeError: Cannot read properties of undefined` reaches the reader with no throwing site — the
 * diagnosis then costs a manual hunt through the engine. Carry a trimmed stack in a collapsed
 * block instead. Non-Error throws (strings, rejected non-errors) keep the old one-line shape.
 * Both parts are masked: agent errors embed raw provider stdout/stderr, where a credential can ride along.
 */
export function formatFailureComment(prefix: string, error: unknown): string {
  // A provider rate/session limit is not a gate failure or a bug in the change — say so plainly
  // instead of leaving the reader to parse it out of the raw CLI error text.
  const effectivePrefix = error instanceof FallbackFailedError
    ? `${prefix} — fallback provider ${error.fallback} failed (not a rate limit), so ${error.primary}'s failure was not covered`
    : isProviderLimitError(error)
      ? `${prefix} — the AI provider hit a usage/rate limit (not a gate failure); re-apply the trigger label to retry once it clears`
    : isProviderAuthError(error)
      ? `${prefix} — ${authRefusalHeadline(error)}`
      : prefix;
  const headline = redactForPublish(`${effectivePrefix}: ${String(error)}`);
  const stack = error instanceof Error ? error.stack : undefined;
  if (stack === undefined || stack.trim() === '') return headline;
  const trimmed = redactForPublish(stack.split('\n').slice(0, FAILURE_STACK_LINES).join('\n'));
  return `${headline}\n\n<details><summary>stack</summary>\n\n\`\`\`\n${trimmed}\n\`\`\`\n\n</details>`;
}

/** Cap on the error excerpt carried in a one-line operator log entry. */
const FAILURE_REASON_MAX_CHARS = 200;

/**
 * One-line, redacted excerpt of an error for operator logs — those land in CI job output, which is
 * world-readable on a public repo, and agent errors embed raw provider stdout/stderr (codex, cursor)
 * where a key could ride along. Injected credentials and token shapes masked, then whitespace collapsed and capped.
 */
export function failureReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const line = redactForPublish(raw).replace(/\s+/g, ' ').trim();
  return line.length > FAILURE_REASON_MAX_CHARS ? `${line.slice(0, FAILURE_REASON_MAX_CHARS)}…` : line;
}

/**
 * Normalise a raw thrown value into a user-visible TaskcellError: an existing TaskcellError passes
 * through untouched; anything else is wrapped with the first non-empty line of its message — where
 * CLIs like gh/glab/git put the actionable text. Shared by the board and repo-file read paths.
 */
export function visibleError(error: unknown): TaskcellError {
  if (error instanceof TaskcellError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new TaskcellError(message.split('\n').find((l) => l.trim() !== '') ?? message);
}

/**
 * Provider rate-limit refusals as the providers themselves word them. Deliberately NOT a bare `429`
 * or a bare "rate limit": an AgentError's message embeds the provider CLI's raw stderr, the tail of
 * its stdout transcript, or its final assistant text (see claude-stream.ts / cursor.ts), so
 * agent-authored prose — a diff that discusses rate limiting, a stack frame holding the number 429 —
 * would otherwise classify a hard failure (crash, bad auth, malformed output) as transient.
 */
const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  // HTTP 429 in a status/error position: `HTTP 429`, `status code 429`, `API Error: 429`, `"code":429`.
  /\b(?:http|status(?:[ _-]?code)?|code|error)\b["'\s:=,]{0,4}429\b/i,
  // The status line with no label in front of it: `429 Too Many Requests`.
  /\b429\b[\s:-]{0,3}too many requests/i,
  // Claude CLI can report the rejection status or the account-specific refusal.
  /\brequest rejected \(429\)/i,
  /\bwould exceed your account['’]s rate limit\b/i,
  // The vendors' own refusal strings: Anthropic's `rate_limit_error`, OpenAI's `rate_limit_exceeded`
  // and "Rate limit reached for <model>".
  /\b(?:rate_limit_(?:error|exceeded)|rate limit reached for)\b/i,
  // Claude subscription stalls (the case #615 was about), both wordings the CLI prints: `Claude usage
  // limit reached. Your limit will reset at 9pm (UTC).` for a plan cap and `You've hit your session
  // limit · resets 9pm (UTC)` for a session cap. Both keep the vendor's framing — a bare "usage limit
  // reached" is prose an agent can write about its own work, and would classify a hard failure as transient.
  /\bclaude(?: ai)? usage limit reached(?:\|\d+|\.?\s+your limit will reset)/i,
  /\byou(?:'ve|’ve| have) hit your (?:session|usage|weekly|5-hour) limit\b/i,
  // Per-model allowance: `You've reached your Fable limit. Switch to another model to continue.`
  /\byou(?:'ve|’ve| have) reached your [\w.-]+(?: [\w.-]+)? limit\b/i,
  // Anthropic's overload refusal: the CLI's short form (`API Error: overloaded`) and the raw envelope
  // it relays, `API Error: 529 {"type":"error","error":{"type":"overloaded_error",...}}`.
  /\bapi error:\s*(?:overloaded\b|529\b[^\n]*"type"\s*:\s*"overloaded_error")/i,
];

/** The text the rate-limit matchers read: an Error's message, or a non-Error throw rendered as one. */
const rawMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** True when `error` is a provider rate-limit refusal, not some other agent failure. */
export function isRateLimitError(error: unknown): boolean {
  const message = rawMessage(error);
  return RATE_LIMIT_PATTERNS.some((re) => re.test(message));
}

/**
 * The reset clause the subscription wordings carry after the refusal itself: `· resets 9pm (UTC)`,
 * `Your limit will reset at 10:30pm (UTC)`, `resets 21:00`. The zone marker is optional and only
 * `UTC` is honoured (see rateLimitResetDelayMs).
 */
const RATE_LIMIT_RESET_CLAUSE = /\breset(?:s)?(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]{1,12})\))?/i;

const DAY_MS = 24 * 60 * 60 * 1000;
/** How far past the named reset still counts as "just reset, retry now" rather than tomorrow. */
const RESET_ALREADY_PAST_MS = 6 * 60 * 60 * 1000;

/**
 * The line of `message` that carries the limit refusal itself. A recognised rate-limit line wins; the short
 * session wordings are read only to time a hold the caller has already established.
 */
export function limitRefusalLine(message: string): string | undefined {
  const lines = message.split(/\r?\n/);
  return lines.find((line) => isRateLimitError(line)) ?? lines.find((line) => isProviderLimitRefusal(line));
}

/**
 * Milliseconds from `now` until the reset instant a provider rate-limit refusal names, or undefined
 * when it names none, the clause is unparseable, or it carries no explicit UTC marker — guessing the
 * zone would mean waiting for the wrong hour, which is worse than not waiting at all. A time already
 * past returns 0 (retry now) for up to six hours, and only then rolls to the next day.
 */
export function rateLimitResetDelayMs(error: unknown, now: number = Date.now()): number | undefined {
  // Only the line that carries the refusal itself: agent-authored text elsewhere in the message
  // ("the cache resets at 3am") must not set how long the run waits.
  const refusal = limitRefusalLine(rawMessage(error));
  if (refusal === undefined) return undefined;
  // The plan-cap form carries the reset as an epoch: `Claude AI usage limit reached|1762722000`.
  const epoch = /usage limit reached\|(\d{10})\b/i.exec(refusal);
  if (epoch !== null) return Math.max(0, Number(epoch[1]) * 1000 - now);
  const match = RATE_LIMIT_RESET_CLAUSE.exec(refusal);
  if (match === null) return undefined;
  const [, rawHour, rawMinute, rawMeridiem, zone] = match;
  // Only an explicit UTC: the CLI prints inside the sandbox, whose zone need not be the host's, so a
  // zone-less time could be off by hours.
  if (zone === undefined || zone.trim().toLowerCase() !== 'utc') return undefined;
  const meridiem = rawMeridiem?.toLowerCase();
  const clockHour = Number(rawHour);
  const minute = rawMinute !== undefined ? Number(rawMinute) : 0;
  if (minute > 59 || clockHour > (meridiem !== undefined ? 12 : 23) || (meridiem !== undefined && clockHour < 1)) return undefined;
  const hour = meridiem === undefined ? clockHour : (clockHour % 12) + (meridiem === 'pm' ? 12 : 0);
  const base = new Date(now);
  const target = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hour, minute);
  if (target > now) return target - now;
  // Named time already behind us: the window most likely just reset (the message was written at
  // refusal time, the catch can run much later), so retry now. Only a time far in the past is read
  // as tomorrow's boundary.
  return now - target <= RESET_ALREADY_PAST_MS ? 0 : target + DAY_MS - now;
}

/**
 * Short session-limit wordings an agent can just as well write about its own work, so they count only
 * on the provider CLI's own error channel (see claude-stream.ts), never anywhere in an error's text.
 */
const SESSION_LIMIT_PATTERNS: readonly RegExp[] = [
  /\byou'?ve hit your (?:session|usage) limit\b/i,
  /\busage limit reached\b/i,
  /\bsession limit reached\b/i,
];

/** True when the text of the CLI's own provider-error message is a rate, usage or session limit. */
export function isProviderLimitRefusal(refusal: string): boolean {
  return isRateLimitError(refusal) || SESSION_LIMIT_PATTERNS.some((re) => re.test(refusal));
}

/**
 * True when `error` is a provider rate, usage or session-limit refusal — never a gate/code failure:
 * typed at the provider boundary, or carrying the CLI's own refusal line.
 */
export function isProviderLimitError(error: unknown): boolean {
  return error instanceof ProviderLimitError || (error instanceof FallbackFailedError && error.primaryLimited) || isRateLimitError(error);
}

/**
 * Provider auth refusals in the vendors' own fixed wording (Claude/Anthropic, Codex/OpenAI, Cursor, and
 * the LLM proxy's classified errors). Deliberately NOT a generic `401`/`403`/"unauthorized"/"not logged in",
 * even in an HTTP-status frame: the message embeds raw CLI output, where a test assertion, a `gh` call or
 * agent prose may carry those. Only the provider's own refusal line counts. Never relay the matched text.
 */
const AUTH_ERROR_PATTERNS: readonly RegExp[] = [
  /\bauthentication_error\b/i,
  /\binvalid x-api-key\b/i,
  /\bOAuth token has expired\b/i,
  /\binvalid_api_key\b/i,
  /\brefresh_token_(?:reused|expired|invalidated|refused)\b/i,
  /\bcredential was refused\b/i,
  /\baccess token could not be refreshed\b/i,
  /\brefresh token was already used\b/i,
  /\blog out and sign in again\b/i,
  /\brefresh[ _]token\b.{0,40}\b(?:expired|reused|revoked|invalid(?:ated)?|already used)\b/i,
  /\bHTTP(?:\/[\d.]+)?\s+401\s+Unauthorized\b/i,
  /\bsign-in was refused\b/i,
  /\bnot logged in\b.{0,40}\b(?:cursor-agent|codex) login\b/i,
  /\bplease run \/login\b/i,
  /\bunexpected status 40[13]\b/i,
  /\bPOST \/v1\/\S+ -> 40[13]\b/,
];

/**
 * True when `error` is a provider credential refusal (expired/revoked/invalid), not a limit or outage.
 * A limit wins: a limit message whose embedded CLI output also carries a 401 is still a limit.
 */
export function isProviderAuthError(error: unknown): boolean {
  if (isProviderLimitError(error)) return false;
  const message = error instanceof Error ? error.message : String(error);
  return AUTH_ERROR_PATTERNS.some((re) => re.test(message));
}

/** Provider and credential secret a refused credential belongs to, guessed from fixed vendor wording. */
function authRefusalTarget(error: unknown): { provider: string; secret: string } | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (/\bclaude\b|x-api-key|authentication_error|OAuth token has expired|\/v1\/messages/i.test(message)) {
    return { provider: 'Claude', secret: 'CLAUDE_CODE_OAUTH_TOKEN' };
  }
  if (/\bcodex\b|chatgpt|refresh_token_|invalid_api_key/i.test(message)) return { provider: 'Codex', secret: 'CODEX_AUTH_JSON' };
  if (/\bcursor\b/i.test(message)) return { provider: 'Cursor', secret: 'CURSOR_API_KEY' };
  return undefined;
}

/** Fixed-wording headline for an auth refusal; names the provider and secret when they can be told. */
function authRefusalHeadline(error: unknown): string {
  const target = authRefusalTarget(error);
  const what = target !== undefined ? `the ${target.provider} credential (${target.secret})` : 'the AI provider credential';
  return `${what} was refused — expired or revoked; refresh the secret and re-apply the trigger label`;
}
