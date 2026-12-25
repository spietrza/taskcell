import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyPrimaryFailure } from '../core/primary-failure.js';
import { parseProviderRateLimitReset } from '../core/rate-limit-marker.js';
import { UsageCapError } from '../core/usage-cap.js';
import type { PrimaryFailure } from '../core/primary-failure.js';

/**
 * The PR-review workflow retries a failed review with its fallback provider as a second `taskcell` call in the
 * same job. The failed call leaves a small file here (kind, provider and a limit's reset time, never the error text)
 * so the retry can tell the reader, and park the PR when it fails too. Actions only: both variables are set by the
 * runner, and RUNNER_TEMP dies with the job.
 */
function failureFile(repoSlug: string, number: string, env: NodeJS.ProcessEnv): string | undefined {
  const dir = env.RUNNER_TEMP;
  const run = env.GITHUB_RUN_ID;
  if (dir === undefined || dir === '' || !/^\d+$/.test(run ?? '')) return undefined;
  const safe = `${repoSlug}-${number}`.replace(/[^a-zA-Z0-9._-]/g, '_');
  return join(dir, 'taskcell-primary-failure', `${run}-${env.GITHUB_RUN_ATTEMPT ?? '1'}-${safe}.json`);
}

/** Remember that `provider` failed to review this PR; best-effort. */
export function recordPrimaryFailure(repoSlug: string, number: string, provider: string, error: unknown, env: NodeJS.ProcessEnv = process.env): void {
  const file = failureFile(repoSlug, number, env);
  if (file === undefined) return;
  try {
    mkdirSync(join(file, '..'), { recursive: true });
    const failure: PrimaryFailure = { provider, kind: classifyPrimaryFailure(error) };
    const until = failure.kind !== 'limit' ? undefined : error instanceof UsageCapError ? error.until : parseProviderRateLimitReset(String(error));
    writeFileSync(file, JSON.stringify({ ...failure, until }));
  } catch {
    // The note is a courtesy; never fail the review over it.
  }
}

/** When the limit recorded for this PR resets, without consuming the record; undefined unless the failure was a limit. */
export function primaryLimitReset(repoSlug: string, number: string, env: NodeJS.ProcessEnv = process.env): Date | undefined {
  const file = failureFile(repoSlug, number, env);
  if (file === undefined) return undefined;
  try {
    const failure = JSON.parse(readFileSync(file, 'utf8')) as { kind?: string; until?: string };
    const until = new Date(failure.until ?? '');
    return failure.kind === 'limit' && !Number.isNaN(until.getTime()) ? until : undefined;
  } catch {
    return undefined;
  }
}

/** The earlier failure of a different provider on this PR in this job, consumed; undefined when there is none. */
export function takePrimaryFailure(repoSlug: string, number: string, provider: string, env: NodeJS.ProcessEnv = process.env): PrimaryFailure | undefined {
  const file = failureFile(repoSlug, number, env);
  if (file === undefined) return undefined;
  try {
    const failure = JSON.parse(readFileSync(file, 'utf8')) as Partial<PrimaryFailure>;
    rmSync(file, { force: true });
    const kinds = ['auth', 'limit', 'error'];
    if (typeof failure.provider !== 'string' || failure.provider === provider || !kinds.includes(failure.kind ?? '')) return undefined;
    return { provider: failure.provider, kind: failure.kind! };
  } catch {
    return undefined;
  }
}
