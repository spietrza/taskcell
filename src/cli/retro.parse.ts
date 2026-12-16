import { fail } from './flags.js';
import { parseSince } from '../core/skill-stats.js';
import type { Command } from './args.js';
import type { ParseCtx } from './flags.js';

/** Parse `retro`'s flags into its command; the generic checks (parseCli) have already run. */
export function parseRetroCommand(ctx: ParseCtx): Command {
  const { values, repoPath } = ctx;
  if (typeof values.since === 'string' && parseSince(values.since) === undefined) {
    return fail(`retro --since must look like 14d or 12h, got '${values.since}'.`);
  }
  return {
    kind: 'retro',
    repoPath,
    json: values.json === true,
    ...(typeof values.branch === 'string' ? { branch: values.branch } : {}),
    ...(typeof values.since === 'string' ? { since: values.since } : {}),
  };
}
