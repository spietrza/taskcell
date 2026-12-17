import { readBranchMetrics } from '../core/metrics-branch.js';
import { parseMetrics } from '../core/stats.js';
import { mapLimit } from '../core/gc.js';
import { buildDigest, formatDigest, DIGEST_LABEL, DIGEST_MARKER, DIGEST_TITLE, DIGEST_WINDOW_MS, type Digest, type DigestPr } from '../core/digest.js';
import { readEnv } from '../core/env.js';
import { labelForms } from '../core/labels.js';
import { GITHUB_REVIEW_LABEL } from '../github-labels.js';
import { hasLabel } from '../core/labels.js';
import { defaultGhRunner, type GhRunner } from '../tasks/github.js';
import type { Command } from './args.js';

type DigestCommand = Extract<Command, { kind: 'digest' }>;

export interface DigestDeps {
  gh?: GhRunner;
  readMetrics?: (repoPath: string, branch: string | undefined) => Promise<string>;
  now?: () => number;
  slackWebhook?: string;
  post?: (url: string, body: string) => Promise<void>;
}

interface GhPr {
  number: number;
  title: string;
  url: string;
  createdAt?: string;
  mergedAt?: string;
  labels?: Array<{ name: string }>;
}

const toPr = (p: GhPr): DigestPr => ({
  number: p.number,
  title: p.title,
  url: p.url,
  labels: (p.labels ?? []).map((l) => l.name),
  ...(p.createdAt !== undefined ? { createdAt: p.createdAt } : {}),
  ...(p.mergedAt !== undefined ? { mergedAt: p.mergedAt } : {}),
});

/** When the review label was last applied to the PR, from its timeline; undefined when it cannot be told. */
async function parkedAt(gh: GhRunner, repo: string, number: number): Promise<string | undefined> {
  try {
    // jq keeps only the label events, one "<time> <label>" line each, so the full history is never held.
    const out = await gh(['api', '--paginate', `repos/${repo}/issues/${number}/events`, '--jq', '.[] | select(.event == "labeled") | "\\(.created_at) \\(.label.name)"']);
    let latest: string | undefined;
    for (const line of out.split('\n')) {
      const sp = line.indexOf(' ');
      const at = line.slice(0, sp);
      if (sp > 0 && hasLabel([line.slice(sp + 1)], GITHUB_REVIEW_LABEL) && (latest === undefined || at > latest)) latest = at;
    }
    return latest;
  } catch (e) {
    console.error(`digest: could not read the label time of #${number}: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

/** At most this many timeline lookups run at once, so a large parked backlog does not spawn one `gh` per PR. */
const PARKED_LOOKUP_CONCURRENCY = 4;

/** Fetch the digest's inputs (metrics branch + GitHub) and build it. */
export async function collectDigest(cmd: DigestCommand, deps: DigestDeps = {}): Promise<Digest> {
  const gh = deps.gh ?? defaultGhRunner;
  const now = (deps.now ?? Date.now)();
  const text = await (deps.readMetrics ?? ((p, b) => readBranchMetrics(p, b !== undefined ? { branch: b } : {})))(cmd.repoPath, cmd.branch);
  const day = new Date(now - DIGEST_WINDOW_MS).toISOString();
  const list = async (args: string[], fields: string): Promise<GhPr[]> =>
    JSON.parse(await gh(['pr', 'list', '--repo', cmd.githubRepo, '--limit', '1000', '--json', fields, ...args])) as GhPr[];
  // Open PRs are listed per label (never the whole repo through a cap), so a parked or revising PR cannot fall outside the result.
  const byLabel = await Promise.all([GITHUB_REVIEW_LABEL, 'taskcell:revising', 'needs revision'].flatMap(labelForms).map((l) => list(['--state', 'open', '--label', l], 'number,title,url,createdAt,labels')));
  const open = [...new Map(byLabel.flat().map((p) => [p.number, p])).values()];
  const merged = await list(['--state', 'merged', '--search', `merged:>=${day}`], 'number,title,url,mergedAt,labels');
  const openPrs = await mapLimit(open.map(toPr), PARKED_LOOKUP_CONCURRENCY, async (p) => {
    if (!hasLabel(p.labels, GITHUB_REVIEW_LABEL)) return p;
    const at = await parkedAt(gh, cmd.githubRepo, p.number);
    return at !== undefined ? { ...p, parkedAt: at } : p;
  });
  return buildDigest(parseMetrics(text), merged.map(toPr), openPrs, now);
}

/** Pinning needs write access and a free pin slot (3 max); the digest is posted either way, and every run retries it. */
async function pin(gh: GhRunner, repo: string, number: string): Promise<void> {
  try {
    await gh(['issue', 'pin', number, '--repo', repo]);
  } catch (e) {
    console.error(`digest: could not pin #${number}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

interface DigestIssue {
  number: number;
  title: string;
  state?: string;
}

/**
 * The digest issues, oldest first. Only issues carrying DIGEST_LABEL count (an issue author cannot apply a label, so
 * cannot plant an impostor). Listed by label (the REST list, not search), so an issue created a moment ago shows.
 */
async function digestIssues(gh: GhRunner, repo: string): Promise<DigestIssue[]> {
  const found = JSON.parse(await gh(['issue', 'list', '--repo', repo, '--state', 'all', '--label', DIGEST_LABEL, '--json', 'number,title,state', '--limit', '200'])) as DigestIssue[];
  return found.filter((i) => i.title === DIGEST_TITLE).sort((a, b) => a.number - b.number);
}

async function editDigest(gh: GhRunner, repo: string, issue: DigestIssue, full: string): Promise<string> {
  if (issue.state === 'CLOSED') await gh(['issue', 'reopen', String(issue.number), '--repo', repo]);
  await gh(['issue', 'edit', String(issue.number), '--repo', repo, '--body', full]);
  await pin(gh, repo, String(issue.number));
  return `edited #${issue.number}`;
}

/** Close every other open digest issue and edit the oldest, so a duplicate left by an interrupted run is closed by the next. */
async function reconcile(gh: GhRunner, repo: string, issues: DigestIssue[], full: string): Promise<string | undefined> {
  const [oldest, ...rest] = issues;
  if (oldest === undefined) return undefined;
  const dups = rest.filter((i) => i.state !== 'CLOSED').map((i) => i.number);
  for (const n of dups) await gh(['issue', 'close', String(n), '--repo', repo, '--reason', 'not planned', '--comment', `Duplicate of #${oldest.number} (concurrent digest run).`]);
  const edited = await editDigest(gh, repo, oldest, full);
  return dups.length > 0 ? `${edited} (closed duplicate ${dups.map((n) => `#${n}`).join(', ')})` : edited;
}

/**
 * Edit the digest issue in place (the oldest labelled one), or open, label and pin it. Every run closes any other open
 * digest issue, including right after creating its own, so two first runs racing (each creating one) close the newer
 * one; a run stopped before that close leaves a duplicate the next successful run closes. The digest workflow's `concurrency` group serializes its runs.
 */
export async function postDigestIssue(gh: GhRunner, repo: string, body: string): Promise<string> {
  const full = `${DIGEST_MARKER}\n${body}`;
  const edited = await reconcile(gh, repo, await digestIssues(gh, repo), full);
  if (edited !== undefined) return edited;
  await gh(['label', 'create', DIGEST_LABEL, '--repo', repo, '--force']).catch(() => undefined);
  const url = (await gh(['issue', 'create', '--repo', repo, '--title', DIGEST_TITLE, '--label', DIGEST_LABEL, '--body', full])).trim();
  const number = Number(url.split('/').pop());
  const after = await digestIssues(gh, repo);
  // Reconcile whenever another open digest issue shows: an older one (edit it, close ours) or a racing run's newer one (close it).
  if (after.some((i) => i.number !== number && i.state !== 'CLOSED')) return (await reconcile(gh, repo, after, full)) ?? `created ${url}`;
  await pin(gh, repo, String(number));
  return `created ${url}`;
}

/** Slack's own escaping: PR titles are contributor text, so `<!channel>`, `<@U…>` or `<url|label>` in one must not become a mention or link. */
const slackEscape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const postJson = async (url: string, body: string): Promise<void> => {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  if (!res.ok) throw new Error(`Slack webhook answered ${res.status}`);
};

/** `taskcell digest`: print the last 24 hours; with `--post` also edit the pinned issue and, when TASKCELL_DIGEST_SLACK_WEBHOOK is set, post to Slack. */
export async function digestCommand(cmd: DigestCommand, deps: DigestDeps = {}): Promise<void> {
  const digest = await collectDigest(cmd, deps);
  const text = formatDigest(digest);
  console.log(cmd.json ? JSON.stringify(digest, null, 2) : text);
  if (!cmd.post) return;
  const gh = deps.gh ?? defaultGhRunner;
  console.error(`digest: ${await postDigestIssue(gh, cmd.githubRepo, text)}`);
  const hook = deps.slackWebhook ?? readEnv('TASKCELL_DIGEST_SLACK_WEBHOOK');
  if (hook !== undefined && hook !== '') await (deps.post ?? postJson)(hook, JSON.stringify({ text: `*${DIGEST_TITLE}*\n${slackEscape(text)}` }));
}
