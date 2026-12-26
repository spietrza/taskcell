import { isProviderAuthError, isProviderLimitError } from './errors.js';
import { UsageCapError } from './usage-cap.js';

/** Why a review's primary provider failed: a refused credential, a usage/rate limit, or anything else (outage, bad model). */
export type PrimaryFailureKind = 'auth' | 'limit' | 'error';

/** A primary reviewer that failed before its fallback posted the review. Never carries the raw error text. */
export interface PrimaryFailure {
  provider: string;
  kind: PrimaryFailureKind;
  /** A limit's reset (ISO), when the note should name it. */
  until?: string | undefined;
  /** The provider the reason is about, when not the primary: after a skipped primary it is the fallback's. */
  cause?: string | undefined;
}

/** The secret that holds each built-in provider's credential. */
const CREDENTIAL_SECRET: Readonly<Record<string, string>> = {
  claude: 'CLAUDE_CODE_OAUTH_TOKEN',
  codex: 'CODEX_AUTH_JSON',
  cursor: 'CURSOR_API_KEY',
};

/** A limit message that also carries a 401 is a limit (isProviderAuthError checks that first). */
export function classifyPrimaryFailure(error: unknown): PrimaryFailureKind {
  if (isProviderAuthError(error)) return 'auth';
  return error instanceof UsageCapError || isProviderLimitError(error) ? 'limit' : 'error';
}

/** One-line reason and, when known, the fix. Fixed wording: the provider's raw output may echo a credential. */
export function primaryFailureReason({ provider, kind, until }: PrimaryFailure): string {
  if (kind === 'auth') {
    if (provider === 'codex') return 'Codex credential expired or was used elsewhere: run `codex login` and update the `CODEX_AUTH_JSON` secret.';
    const secret = CREDENTIAL_SECRET[provider];
    return `${provider} credential was refused (expired or revoked)${secret !== undefined ? `: refresh the \`${secret}\` secret.` : '.'}`;
  }
  if (kind === 'limit') return `${provider} hit a usage or rate limit; it recovers when the limit resets${until !== undefined ? ` (${until})` : ''}.`;
  return `${provider} failed (outage, bad model or other error); see the failed attempt's log.`;
}

/** The note a review carries when the fallback posted it. */
export function fallbackReviewNote(failure: PrimaryFailure, fallbackProvider?: string): string {
  return `⚠️ Reviewed by ${fallbackProvider ?? 'the fallback provider'} because the primary reviewer (${failure.provider}) failed. ${primaryFailureReason({ ...failure, provider: failure.cause ?? failure.provider })}`;
}

/** The note for a stage outcome whose primary failed. */
export function outcomeFallbackNote(o: { primaryFailed: string; providerName?: string; primaryAuthRefused?: string; primaryLimitResetAt?: string; fallbackLimit?: { resetAt?: string }; fallbackErrored?: true }): string {
  const cause = o.primaryAuthRefused ?? (o.fallbackLimit !== undefined || o.fallbackErrored === true ? o.providerName : undefined);
  return fallbackReviewNote({ provider: o.primaryFailed, kind: outcomeFailureKind(o), until: o.fallbackLimit?.resetAt, cause }, o.providerName);
}

/** Stages that produce a review: the implement run's reviewer and the review-pr command's attempts. */
export const isReviewStage = (stage: string | undefined): boolean => stage === 'reviewer' || stage === 'pr-review' || stage === 'pr-review-retry';

/** The kind a stage outcome's fallback flags describe. */
export function outcomeFailureKind(o: { primaryAuthRefused?: string; primaryLimitResetAt?: string; fallbackLimit?: { resetAt?: string } }): PrimaryFailureKind {
  if (o.primaryAuthRefused !== undefined) return 'auth';
  return o.primaryLimitResetAt !== undefined || o.fallbackLimit !== undefined ? 'limit' : 'error';
}

/** Escape a message for a workflow command (`::warning::`): the runner splits on newlines and reads `%`. */
const escapeCommand = (s: string): string => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** Print the `::warning::` annotation that gives the run a warning badge. Harmless noise outside Actions. */
export function emitFallbackWarning(note: string, log: (line: string) => void = console.log): void {
  log(`::warning::${escapeCommand(note)}`);
}
