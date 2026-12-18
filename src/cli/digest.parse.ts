import { fail } from './flags.js';
import type { ParseCtx } from './flags.js';
import type { Command } from './args.js';

/** Parse `digest`'s flags into its command; the generic checks (parseCli) have already run. */
export function parseDigestCommand(ctx: ParseCtx): Command {
  const { values, repoPath } = ctx;
  const githubRepo = values['github-repo'];
  if (typeof githubRepo !== 'string') return fail('digest requires --github-repo <owner/repo>.');
  // The slug lands in `gh api repos/<slug>/...` paths, so `..` segments or extra slashes are refused.
  if (!/^[\w.-]+\/[\w.-]+$/.test(githubRepo) || githubRepo.split('/').some((p) => p === '.' || p === '..')) return fail(`digest --github-repo must be owner/repo, got '${githubRepo}'.`);
  return {
    kind: 'digest',
    repoPath,
    githubRepo,
    json: values.json === true,
    post: values.post === true,
    ...(typeof values.branch === 'string' ? { branch: values.branch } : {}),
  };
}
