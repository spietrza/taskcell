import { fail } from './flags.js';
import type { Command } from './args.js';
import type { ParseCtx } from './flags.js';

const posInt = (raw: unknown, dflt: number, name: string): number | string => {
  if (raw === undefined) return dflt;
  const n = Number(raw);
  return typeof raw === 'string' && Number.isInteger(n) && n >= 1 ? n : `--${name} expects a positive integer, got "${String(raw)}".`;
};

/** Parse `review-patterns`'s flags into its command; the generic checks (parseCli) have already run. */
export function parseReviewPatternsCommand(ctx: ParseCtx): Command {
  const { values, repoPath } = ctx;
  const days = posInt(values.days, 30, 'days');
  if (typeof days === 'string') return fail(days);
  const minPrs = posInt(values['min-prs'], 3, 'min-prs');
  if (typeof minPrs === 'string') return fail(minPrs);
  const raw = values['review-authors'];
  const reviewAuthors = typeof raw === 'string' ? raw.split(',').map((s) => s.trim()).filter((s) => s !== '') : undefined;
  return {
    kind: 'review-patterns',
    repoPath,
    ...(typeof values['github-repo'] === 'string' ? { repoSlug: values['github-repo'] } : {}),
    days,
    minPrs,
    issue: values.issue === true,
    ...(reviewAuthors !== undefined && reviewAuthors.length > 0 ? { reviewAuthors } : {}),
    ...(typeof values['provider-model'] === 'string' ? { model: values['provider-model'] } : {}),
  };
}
