import { readBranchMetrics } from '../core/metrics-branch.js';
import { parseMetrics } from '../core/stats.js';
import { buildDigest, formatDigest, DIGEST_MARKER, DIGEST_TITLE, DIGEST_WINDOW_MS, type Digest, type DigestPr } from '../core/digest.js';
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
    const pages = JSON.parse(await gh(['api', '--paginate', '--slurp', `repos/${repo}/issues/${number}/events`])) as Array<Array<{ event?: string; created_at?: string; label?: { name?: string } }>>;
    const times = pages.flat().filter((e) => e.event === 'labeled' && hasLabel([e.label?.name ?? ''], GITHUB_REVIEW_LABEL)).flatMap((e) => (e.created_at !== undefined ? [e.created_at] : []));
    return times.sort().pop();
  } catch (e) {
    console.error(`digest: could not read the label time of #${number}: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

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
  const openPrs = await Promise.all(
    open.map(toPr).map(async (p) => {
      if (!hasLabel(p.labels, GITHUB_REVIEW_LABEL)) return p;
      const at = await parkedAt(gh, cmd.githubRepo, p.number);
      return at !== undefined ? { ...p, parkedAt: at } : p;
    }),
  );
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

/** Edit the digest issue in place (found by its marker), or open it and pin it; never a second one. */
export async function postDigestIssue(gh: GhRunner, repo: string, body: string): Promise<string> {
  const full = `${DIGEST_MARKER}\n${body}`;
  const found = JSON.parse(await gh(['issue', 'list', '--repo', repo, '--state', 'all', '--search', `${DIGEST_TITLE} in:title`, '--json', 'number,title,body,state', '--limit', '200'])) as Array<{ number: number; title: string; body?: string; state?: string }>;
  const existing = found.find((i) => i.title === DIGEST_TITLE && (i.body ?? '').includes(DIGEST_MARKER));
  if (existing !== undefined) {
    if (existing.state === 'CLOSED') await gh(['issue', 'reopen', String(existing.number), '--repo', repo]);
    await gh(['issue', 'edit', String(existing.number), '--repo', repo, '--body', full]);
    await pin(gh, repo, String(existing.number));
    return `edited #${existing.number}`;
  }
  const url = (await gh(['issue', 'create', '--repo', repo, '--title', DIGEST_TITLE, '--body', full])).trim();
  const number = url.split('/').pop() ?? '';
  await pin(gh, repo, number);
  return `created ${url}`;
}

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
  if (hook !== undefined && hook !== '') await (deps.post ?? postJson)(hook, JSON.stringify({ text: `*${DIGEST_TITLE}*\n${text}` }));
}
