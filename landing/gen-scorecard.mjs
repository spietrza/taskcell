// Writes src/scorecard.json from the factory's outcome summary: `taskcell stats --outcomes --json --since 30d` (issue #1793), piped in on stdin.
//   taskcell stats --outcomes --json --since 30d --branch taskcell-metrics --github-repo spietrza/taskcell | node gen-scorecard.mjs
// Run by a scheduled job; never edit the file by hand. Only counts and PR links are written, never issue titles or other repositories.
// A metric the summary cannot give (no GitHub read, a failed revert lookup) is null and the page says "not measured yet".
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = 'spietrza/taskcell';
const DAYS = 30;

/** count / of when every merged PR of the repo was read from GitHub, else null (a partial read would be an estimate). */
const rate = (r) => (r && r.of > 0 && r.read === r.of ? Math.round((r.count / r.of) * 1000) / 1000 : null);

/** The scorecard JSON for one `stats --outcomes --json` report. */
export function buildScorecard(report, now = new Date()) {
  const s = report.summary ?? {};
  const merged = typeof s.merged === 'number' ? s.merged : null;
  const prRe = new RegExp(`^https://github\\.com/${REPO}/pull/(\\d+)$`, 'i');
  const pullRequests = (report.rows ?? [])
    .filter((r) => r.outcome === 'merged' && typeof r.prUrl === 'string' && prRe.test(r.prUrl))
    .map((r) => Number(r.prUrl.match(prRe)[1]))
    .sort((a, b) => b - a)
    .map((number) => ({ number, url: `https://github.com/${REPO}/pull/${number}` }));
  return {
    generatedAt: now.toISOString(),
    repo: REPO,
    days: DAYS,
    metrics: {
      assigned: typeof s.assigned === 'number' ? s.assigned : null,
      merged,
      verifiedRate: rate(s.verified),
      autonomousRate: rate(s.autonomous),
      revertRate: merged && s.failedUnchecked === 0 ? Math.round((s.failed / merged) * 1000) / 1000 : null,
    },
    pullRequests,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = buildScorecard(JSON.parse(readFileSync(0, 'utf8')));
  writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'src', 'scorecard.json'), `${JSON.stringify(out, null, 2)}\n`);
}
