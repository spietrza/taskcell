// Writes src/scorecard.json from the factory's outcome summary: `taskcell stats --outcomes --json --since 30d` (issue #1793), piped in on stdin.
//   taskcell stats --outcomes --json --since 30d --branch taskcell-metrics --github-repo spietrza/taskcell | node gen-scorecard.mjs
// Run by a scheduled job; never edit the file by hand. Only counts and PR links are written, never issue titles or other repositories.
// A metric the summary cannot give (no GitHub read, a failed revert lookup) is null and the page says "not measured yet".
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = 'spietrza/taskcell';
const DAYS = 30;

const round = (n) => Math.round(n * 1000) / 1000;
/** count / of when every merged PR of the repo was read (and, for autonomy, classified) on GitHub, else null (a partial read is a lower bound). */
const rate = (r) => (r && r.of > 0 && r.read === r.of && (r.classified === undefined || r.classified === r.of) ? round(r.count / r.of) : null);

/** The scorecard JSON for one `stats --outcomes --json` report. */
export function buildScorecard(report, now = new Date()) {
  const s = report.summary ?? {};
  const rows = report.rows ?? [];
  const prRe = new RegExp(`^https://github\\.com/${REPO}/pull/(\\d+)$`, 'i');
  const isRepo = (r) => typeof r.prUrl === 'string' && prRe.test(r.prUrl);
  // Merged, failed and the links come from this repo's rows only: the summary's own totals span every repository.
  const repoMerged = rows.filter((r) => r.outcome === 'merged' && isRepo(r));
  const distinct = (rs) => new Set(rs.map((r) => Number(r.prUrl.match(prRe)[1])));
  const numbers = [...distinct(repoMerged)].sort((a, b) => b - a);
  const failed = distinct(repoMerged.filter((r) => r.failure !== undefined)).size;
  const failedUnchecked = distinct(repoMerged.filter((r) => r.failureUnchecked === true)).size;
  // A PR whose state GitHub did not return (outcome unknown) may be a merge, a revert or a reviewed merge: every count over merges is then incomplete.
  const unread = rows.some((r) => r.outcome === 'unknown' && r.prUrl !== undefined);
  const merged = typeof s.merged === 'number' && !unread ? numbers.length : null;
  // Review runs are not split by repository in the summary: published only when every run is this repo's.
  const onlyRepo = merged !== null && s.merged === merged && rows.every((r) => r.prUrl === undefined || isRepo(r));
  const pullRequests = numbers.map((number) => ({ number, url: `https://github.com/${REPO}/pull/${number}` }));
  return {
    generatedAt: now.toISOString(),
    repo: REPO,
    days: DAYS,
    metrics: {
      // Assignment events carry no repository (an assignment can stop before any run or PR), so their count cannot be scoped to this repo.
      assigned: null,
      merged,
      verifiedRate: merged === null ? null : rate(s.verified),
      autonomousRate: merged === null ? null : rate(s.autonomous),
      revertRate: merged && failedUnchecked === 0 ? round(failed / merged) : null,
      reviewRunsPerPr: onlyRepo && s.reviewRuns?.prs > 0 ? Math.round((s.reviewRuns.runs / s.reviewRuns.prs) * 100) / 100 : null,
    },
    pullRequests,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = buildScorecard(JSON.parse(readFileSync(0, 'utf8')));
  writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'src', 'scorecard.json'), `${JSON.stringify(out, null, 2)}\n`);
}
