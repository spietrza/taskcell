import { fail } from './flags.js';
import { parseSince } from '../core/skill-stats.js';
import { REPO_RE } from '../core/retro.js';
import type { Command } from './args.js';
import type { ParseCtx } from './flags.js';

/** Parse `retro`'s flags into its command; the generic checks (parseCli) have already run. */
export function parseRetroCommand(ctx: ParseCtx): Command {
  const { values, repoPath } = ctx;
  if (typeof values.since === 'string' && parseSince(values.since) === undefined) {
    return fail(`retro --since must look like 14d or 12h, got '${values.since}'.`);
  }
  const maxNewRaw = values['max-new'];
  const maxNew = maxNewRaw === undefined ? undefined : Number(maxNewRaw);
  if (maxNew !== undefined && !(typeof maxNewRaw === 'string' && Number.isInteger(maxNew) && maxNew >= 0)) return fail(`retro --max-new expects a non-negative integer, got '${String(maxNewRaw)}'.`);
  const githubRepo = values['github-repo'];
  if (values.file === true && (typeof githubRepo !== 'string' || !REPO_RE.test(githubRepo))) return fail('retro --file needs --github-repo <owner/repo>.');
  return {
    kind: 'retro',
    repoPath,
    json: values.json === true,
    ...(typeof values.branch === 'string' ? { branch: values.branch } : {}),
    ...(typeof values.since === 'string' ? { since: values.since } : {}),
    ...(values.file === true ? { file: true, githubRepo: githubRepo as string, ...(maxNew !== undefined ? { maxNew } : {}) } : {}),
  };
}
