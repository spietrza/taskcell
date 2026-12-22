import { describe, expect, it, vi } from 'vitest';
import type { GhRunner } from '../tasks/github.js';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockingOnlyOnCiConfig, prepareBlockedHandoff, handOffBlockingReview, openerAppSlugs } from './review-handoff.js';
import { githubReviewHost } from './github.js';
import { buildMainLoopReviewComment, buildPullRequestReviewComment } from './pr-review.js';
import { extractCommentVerdict } from './review-prompt.js';
import { buildRevisionChecklist, currentBlockingReview, revisionMarker } from './pr-feedback.js';
import type { PullRequestFeedback } from './pr-feedback.js';
import type { PullRequestForReview, ReviewPullRequestResult } from './pr-review.js';

const HEAD = 'a'.repeat(40);
const blocking = (finding: string): string => buildPullRequestReviewComment(`Verdict: BLOCKING\n\nRisk: low — x\n\n## Blocking\n\n- ${finding}`, HEAD);

function result(over: Partial<PullRequestForReview> = {}, body = blocking('`src/a.ts:3` loses data'), verdict: ReviewPullRequestResult['verdict'] = 'blocking'): ReviewPullRequestResult {
  const pr = { repoSlug: 'o/r', number: 7, title: '', body: '', url: '', author: 'app/github-actions', headRefName: 'chore/taskcell-gh-o-r-7-x', headRefOid: HEAD, baseRefName: 'main', isCrossRepository: false, headRepositoryOwner: 'o', diff: '', labels: ['taskcell:needs-human-review'], ...over } as PullRequestForReview;
  return { pr, commentBody: body, ...(verdict !== undefined ? { verdict } : {}) };
}

const revisionSummary = (n: number): unknown => ({ author: { login: 'github-actions' }, body: `## Revision Summary\n\n<!-- taskcell-revision: ${String(n).repeat(40)} -->`, createdAt: `2024-01-0${n}T00:00:00Z` });

const capNotice = (at: string): unknown => ({ author: { login: 'github-actions', __typename: 'Bot' }, body: `Revision cap reached.\n\n<!-- taskcell-revision-cap -->`, createdAt: at });

function ghFor(opts: { ready?: boolean; initialView?: Record<string, unknown>; rounds?: number; head?: string; labels?: readonly string[]; headDate?: string; capAt?: string } = {}): { gh: GhRunner; edits: string[][]; calls: string[][] } {
  const edits: string[][] = [];
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => {
    if (opts.initialView && args.includes('author,headRefName,headRefOid,isCrossRepository,isDraft,labels')) {
      return JSON.stringify(opts.initialView);
    }
    calls.push(args);
    if (args[0] === 'api' && args[1] === 'graphql') {
      const comments = [...Array.from({ length: opts.rounds ?? 0 }, (_, i) => revisionSummary(i + 1)), ...(opts.capAt !== undefined ? [capNotice(opts.capAt)] : [])];
      const commits = opts.headDate !== undefined ? [{ commit: { committedDate: opts.headDate } }] : [];
      return JSON.stringify({ data: { repository: { pullRequest: { isDraft: false, headRefOid: HEAD, commits: { nodes: commits }, reviewThreads: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: comments } } } } });
    }
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ isDraft: !opts.ready, headRefOid: opts.head ?? HEAD, labels: (opts.labels ?? ['taskcell:needs-human-review']).map((name) => ({ name })) });
    if (args[0] === 'pr' && args[1] === 'edit') edits.push(args);
    return '';
  };
  return { gh, edits, calls };
}

describe('handOffBlockingReview', () => {
  it('labels a blocking factory PR below the cap', async () => {
    const { gh, edits } = ghFor({ rounds: 1 });
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(true);
    expect(edits[0]).toContain('needs revision');
  });
  it('does not label a PR whose budget is spent (default cap 2)', async () => {
    const { gh, edits } = ghFor({ rounds: 2 });
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
  it('uses the cap from the repo revise caller', async () => {
    const edits: string[][] = [];
    const base = ghFor({ rounds: 3 }).gh;
    const gh: GhRunner = async (a, ...r) => {
      if (a[0] === 'api' && a[1]?.includes('contents/.github/workflows/taskcell-revise.yml')) return "with:\n      max-rounds: '5'\n";
      if (a[0] === 'pr' && a[1] === 'edit') edits.push(a);
      return base(a, ...r);
    };
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(true);
    expect(edits.length).toBe(1);
  });
  it('does not label a head revise already refused at its cap', async () => {
    const { gh, edits } = ghFor({ headDate: '2024-01-03T00:00:00Z', capAt: '2024-01-04T00:00:00Z' });
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
  it('labels again after a new head lands past an old cap notice', async () => {
    const { gh, edits } = ghFor({ headDate: '2024-01-05T00:00:00Z', capAt: '2024-01-04T00:00:00Z' });
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(true);
    expect(edits.length).toBe(1);
  });
  it('creates the label before the last freshness read, so nothing runs between that read and the edit', async () => {
    const { gh, calls } = ghFor();
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(true);
    const lastView = calls.map((c) => c.slice(0, 2).join(' ')).lastIndexOf('pr view');
    const edit = calls.findIndex((c) => c[0] === 'pr' && c[1] === 'edit');
    expect(calls.findIndex((c) => c[0] === 'label')).toBeLessThan(lastView);
    expect(edit).toBe(lastView + 1);
  });
  it('records the handed-off PR for the workflow step that re-fires the label', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'handoff-')), 'prs');
    const prev = process.env.TASKCELL_HANDOFF_FILE;
    process.env.TASKCELL_HANDOFF_FILE = file;
    try {
      expect(await handOffBlockingReview(result(), ghFor().gh, () => undefined)).toBe(true);
      expect(await readFile(file, 'utf8')).toBe(`7 ${HEAD}\n`);
    } finally {
      if (prev === undefined) delete process.env.TASKCELL_HANDOFF_FILE; else process.env.TASKCELL_HANDOFF_FILE = prev;
    }
  });
  it('does not label when every blocking finding is on CI config', async () => {
    const { gh, edits } = ghFor();
    expect(await handOffBlockingReview(result({}, blocking('`.github/workflows/ci.yml` leaks a secret')), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
  it('treats CI/CD and push/pull prose as no path', async () => {
    expect(blockingOnlyOnCiConfig(blocking('CI/CD push/pull handling is wrong in `.github/workflows/ci.yml`'))).toBe(true);
    expect(blockingOnlyOnCiConfig(blocking('CI/CD push/pull handling is wrong'))).toBe(false);
    expect(blockingOnlyOnCiConfig(blocking('`.github/workflows/ci.yml` and `src/a.ts` are wrong'))).toBe(false);
  });
  it('does not label a human PR or a fork PR', async () => {
    const { gh, edits } = ghFor();
    expect(await handOffBlockingReview(result({ author: 'alice' }), gh, () => undefined)).toBe(false);
    expect(await handOffBlockingReview(result({ headRefName: 'feature/x' }), gh, () => undefined)).toBe(false);
    expect(await handOffBlockingReview(result({ isCrossRepository: true }), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
  it('does not label a clean verdict', async () => {
    const { gh } = ghFor();
    expect(await handOffBlockingReview(result({}, 'x', 'clean'), gh, () => undefined)).toBe(false);
  });
  it('does not label when the head moved during the review', async () => {
    const { gh, edits } = ghFor({ head: 'b'.repeat(40) });
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
  it('does not label when the routing labels changed during the review', async () => {
    const { gh, edits } = ghFor({ labels: ['taskcell:revising'] });
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
});

describe('a blocking review in any posted format', () => {
  const fb = (body: string): PullRequestFeedback => ({ headRefOid: HEAD, headCommittedDate: '', isDraft: false, threads: [], items: [{ source: 'comment', author: 'github-actions', authorAssociation: 'NONE', authorIsBot: true, body, createdAt: '2024-01-02T00:00:00Z' } as PullRequestFeedback['items'][number]] });
  const marker = `<!-- taskcell-pr-review: ${HEAD} -->`;
  it.each([
    ['plain', buildPullRequestReviewComment('Verdict: BLOCKING\n\n## Blocking\n\n- a thing', HEAD)],
    ['fallback notice', buildPullRequestReviewComment('Verdict: BLOCKING\n\n## Blocking\n\n- a thing', HEAD, { fallbackNote: 'Primary failed.' })],
    ['reviewed by line', `## Taskcell Review\n\nReviewed by claude @ aaaaaaa:\n\nVerdict: BLOCKING\n\n## Blocking\n\n- a thing\n\n${marker}`],
  ])('%s is read as blocking and answered', (_name, body) => {
    expect(extractCommentVerdict(body)).toBe('blocking');
    expect(currentBlockingReview(fb(body))).toBeDefined();
    expect(buildRevisionChecklist(fb(body), []).length).toBeGreaterThan(0);
  });
  it('a derived blocking alert with no severity-tagged line is still answered, as the hand-off assumes', () => {
    const body = `## Taskcell Review\n\nReviewed by agent @ ${HEAD.slice(0, 7)}:\n\n> [!CAUTION]\n> **Blocking findings**\n\nThe retry loop is a high\nseverity problem in src/a.ts.\n\n${marker}`;
    expect(blockingOnlyOnCiConfig(body)).toBe(false);
    expect(currentBlockingReview(fb(body))).toBeDefined();
    expect(buildRevisionChecklist(fb(body), []).length).toBeGreaterThan(0);
  });
  it('blocking prose the main-loop publisher renders reaches the revise checklist', () => {
    const body = buildMainLoopReviewComment('The retry loop is a high-severity problem in src/a.ts.', { headRefOid: HEAD, attribution: 'agent' });
    expect(body).toContain('[!CAUTION]');
    expect(blockingOnlyOnCiConfig(body)).toBe(false);
    expect(currentBlockingReview(fb(body))).toBeDefined();
    expect(buildRevisionChecklist(fb(body), []).length).toBeGreaterThan(0);
  });
  it('does not read a verdict quoted inside the notice', () => {
    expect(extractCommentVerdict('## Taskcell Review\n\n> Verdict: BLOCKING\n\ntext')).toBeUndefined();
  });
});

describe('hand-off details', () => {
  it('a root source file next to a CI path is not CI-only', () => {
    expect(blockingOnlyOnCiConfig(blocking('`.github/workflows/ci.yml` and `package.json` are wrong'))).toBe(false);
  });
  it('the legacy review trigger label counts as a routing label', async () => {
    const { gh, edits } = ghFor({ labels: ['taskcell:needs-human-review', 'ready for vanguard review'] });
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(false);
    expect(edits).toEqual([]);
  });
  it('a completion warning before the verdict does not hide it from revise', () => {
    const body = buildPullRequestReviewComment('Verdict: BLOCKING\n\n## Blocking\n\n- a thing', HEAD, { completed: false });
    const fb: PullRequestFeedback = { headRefOid: HEAD, headCommittedDate: '', isDraft: false, threads: [], items: [{ source: 'comment', author: 'github-actions', authorAssociation: 'NONE', authorIsBot: true, body, createdAt: '2024-01-02T00:00:00Z' } as PullRequestFeedback['items'][number]] };
    expect(currentBlockingReview(fb)).toBeDefined();
  });
});

describe('a review the hub App posted', () => {
  const fb = (author: string, authorIsBot: boolean): PullRequestFeedback => ({ headRefOid: HEAD, headCommittedDate: '', isDraft: false, threads: [], items: [{ source: 'review', author, authorAssociation: 'NONE', ...(authorIsBot ? { authorIsBot: true } : {}), body: blocking('`src/a.ts:3` loses data'), createdAt: '2024-01-02T00:00:00Z' } as PullRequestFeedback['items'][number]] });
  it('is answered under its bare slug when the opener App is named', () => {
    expect(currentBlockingReview(fb('taskcell', true), [], undefined, openerAppSlugs('app/taskcell'))).toBeDefined();
    expect(buildRevisionChecklist(fb('taskcell', true), [], [], undefined, ['taskcell']).length).toBeGreaterThan(0);
  });
  it('is not trusted without the Bot type, or for another slug', () => {
    expect(currentBlockingReview(fb('taskcell', false), [], undefined, ['taskcell'])).toBeUndefined();
    expect(currentBlockingReview(fb('taskcell', true), [], undefined, ['other'])).toBeUndefined();
    expect(currentBlockingReview(fb('taskcell', true))).toBeUndefined();
  });
});

describe('hand-off cap and CI evidence', () => {
  it('the hub passes its own cap: the Actions caller\'s larger cap does not apply', async () => {
    const edits: string[][] = [];
    const base = ghFor({ rounds: 2 }).gh;
    const gh: GhRunner = async (a, ...r) => {
      if (a[0] === 'api' && a[1]?.includes('contents/.github/workflows/taskcell-revise.yml')) return "max-rounds: '5'\n";
      if (a[0] === 'pr' && a[1] === 'edit') edits.push(a);
      return base(a, ...r);
    };
    expect(await handOffBlockingReview(result(), gh, () => undefined, 2)).toBe(false);
    expect(edits).toEqual([]);
  });
  it('a pathless finding does not borrow another finding\'s CI path', () => {
    const body = buildPullRequestReviewComment('Verdict: BLOCKING\n\n## Blocking\n\n- `.github/workflows/ci.yml` lacks permissions\n- The retry loop never stops', HEAD);
    expect(blockingOnlyOnCiConfig(body)).toBe(false);
  });
  it('a numbered Blocking findings heading keeps its detail-line paths', () => {
    const body = buildPullRequestReviewComment('Verdict: BLOCKING\n\n## 1. Blocking findings\n\n**1. Missing permissions**\n\n- The job in `.github/workflows/ci.yml` lacks `contents: read`.', HEAD);
    expect(blockingOnlyOnCiConfig(body)).toBe(true);
  });
  it('a finding whose only path is in its detail line is still CI-only', () => {
    const body = buildPullRequestReviewComment('Verdict: BLOCKING\n\n## Blocking\n\n**1. Missing permissions**\n\n- The job in `.github/workflows/ci.yml` lacks `contents: read`.', HEAD);
    expect(blockingOnlyOnCiConfig(body)).toBe(true);
    const mixed = buildPullRequestReviewComment('Verdict: BLOCKING\n\n## Blocking\n\n**1. Missing permissions**\n\n- `.github/workflows/ci.yml` and `src/a.ts` disagree.', HEAD);
    expect(blockingOnlyOnCiConfig(mixed)).toBe(false);
  });
});

describe('handOffBlockedPr', () => {
  async function handOffBlockedPr(url: string, comment: string, gh: GhRunner, log: () => void) {
    const edit = await prepareBlockedHandoff(url, comment, gh, log);
    return edit ? edit() : false;
  }
  const URL = 'https://github.com/o/r/pull/7';
  const body = buildMainLoopReviewComment('- [high] src/a.ts:3 loses data', { headRefOid: HEAD, attribution: 'agent' });
  const log = (): void => {};
  function view(over: Record<string, unknown> = {}, opts: Parameters<typeof ghFor>[0] = {}) {
    const { author, headRefName, headRefOid, isCrossRepository } = result().pr;
    return ghFor({
      initialView: { author: { login: author }, headRefName, headRefOid, isCrossRepository, isDraft: true, labels: [], ...over },
      labels: [],
      ...opts,
    });
  }

  it('adds both labels in one edit with the push token', async () => {
    const { gh, edits } = view();
    vi.stubEnv('TASKCELL_PUSH_TOKEN', 'test-pat');
    vi.stubEnv('TASKCELL_APP_CLIENT_ID', 'configured-app');
    vi.stubEnv('GH_TOKEN', 'ambient');
    let credential: string | undefined;
    try {
      const host = githubReviewHost('.', (args, env, opts) => {
        if (args[1] === 'edit') credential = env?.GH_TOKEN;
        return gh(args, env, opts);
      });
      const edit = await host.prepareBlockedHandoff!(URL, body);
      expect(edits).toEqual([]);
      expect(await edit?.()).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(credential).toBe('test-pat');
    expect(edits).toHaveLength(1);
    expect(edits[0]).toContain('needs revision,taskcell:needs-human-review');
  });

  it('never falls back to the App or ambient token without a push PAT', async () => {
    const { gh, edits } = view();
    vi.stubEnv('TASKCELL_PUSH_TOKEN', '');
    vi.stubEnv('VANGUARD_PUSH_TOKEN', '');
    try {
      expect(await githubReviewHost('.', gh).prepareBlockedHandoff!(URL, body)).toBeUndefined();
      expect(edits).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('skips ready factory PRs', async () => {
    const { gh, edits } = view({ isDraft: false });
    expect(await handOffBlockedPr(URL, body, gh, log)).toBe(false);
    expect(edits).toEqual([]);
  });

  it.each([true, false])('leaves a human-authored PR untouched (draft %s)', async (isDraft) => {
    const { gh, calls, edits } = view({ author: { login: 'alice' }, isDraft });
    expect(await handOffBlockedPr(URL, body, gh, log)).toBe(false);
    expect(edits).toEqual([]);
    expect(calls).toEqual([]);
  });

  it.each([
    ['a draft made ready', { ready: true }],
    ['a spent budget', { rounds: 2 }],
    ['a cap refusal', { headDate: '2024-01-03T00:00:00Z', capAt: '2024-01-04T00:00:00Z' }],
    ['a moved head', { head: 'b'.repeat(40) }],
    ['changed routing labels', { labels: ['taskcell:reviewing'] }],
  ] as const)('skips %s', async (_, opts) => {
    const { gh, edits } = view({}, opts);
    expect(await handOffBlockedPr(URL, body, gh, log)).toBe(false);
    expect(edits).toEqual([]);
  });

  it('skips a head that moved before the first read', async () => {
    const { gh, edits } = view();
    const stale = buildMainLoopReviewComment('- [high] loses data', { headRefOid: 'b'.repeat(40), attribution: 'agent' });
    expect(await handOffBlockedPr(URL, stale, gh, log)).toBe(false);
    expect(edits).toEqual([]);
  });

  it('gives revise the prose finding and skips prose about CI config alone', async () => {
    const fb: PullRequestFeedback = { headRefOid: HEAD, headCommittedDate: '', isDraft: true, threads: [], items: [{ source: 'review', author: 'github-actions', authorAssociation: 'NONE', authorIsBot: true, body, createdAt: '2024-01-02T00:00:00Z' } as PullRequestFeedback['items'][number]] };
    expect(currentBlockingReview(fb)).toBeDefined();
    const { gh, edits } = view();
    expect(await handOffBlockedPr(URL, body.replace('src/a.ts', '.github/workflows/ci.yml'), gh, log)).toBe(false);
    expect(edits).toEqual([]);
  });

  it('checks multiline prose evidence per finding', async () => {
    const ci = '- [high] Missing permissions\n  See `.github/workflows/ci.yml:3`';
    const comment = (text: string) => buildMainLoopReviewComment(text, { headRefOid: HEAD, attribution: 'agent' });
    const { gh, edits } = view();
    expect(await handOffBlockedPr(URL, comment(ci), gh, log)).toBe(false);
    expect(edits).toEqual([]);
    expect(blockingOnlyOnCiConfig(comment(ci + '\n- [critical] Crash\n  src/a.ts:2'))).toBe(false);
  });

  it('skips CI-config-only findings', async () => {
    const { gh, edits } = view();
    const ci = buildMainLoopReviewComment('<findings>{"findings":[{"severity":"high","kind":"correctness","title":"Leaks a secret","evidence":".github/workflows/ci.yml:3"}]}</findings>', { headRefOid: HEAD, attribution: 'agent' });
    expect(await handOffBlockedPr(URL, ci, gh, log)).toBe(false);
    expect(edits).toEqual([]);
  });
});

describe('handOffBlockingReview after a no-change round on the same head', () => {
  const OTHER = 'b'.repeat(40);
  const NOTICE = /reviewer and the reviser disagree on the same head/;
  // What the review read itself: the head it last reviewed, and whether a factory no-change summary answered it since.
  const reReview = (previousSha: string, revisedAtHead: boolean): Partial<PullRequestForReview> => ({ reReview: { previousBody: '', previousSha, revisionSummaries: [], ...(revisedAtHead ? { revisedAtHead } : {}) } });
  const mutations = (calls: string[][]): string[][] => calls.filter((c) => c[0] === 'pr' && (c[1] === 'edit' || c[1] === 'comment'));
  const expectStop = (calls: string[][]): void => {
    const m = mutations(calls);
    expect(m.map((c) => c[1])).toEqual(['edit', 'comment']);
    expect(m[0]).toContain('taskcell:needs-human-review');
    expect(m.flat()).not.toContain('needs revision');
    expect(m[1]!.join(' ')).toMatch(NOTICE);
  };

  it('stops after the first re-review: human-review label and one disagreement comment, no needs revision', async () => {
    const { gh, calls } = ghFor();
    expect(await handOffBlockingReview(result(reReview(HEAD, true)), gh, () => undefined)).toBe(false);
    expectStop(calls);
  });
  it('runs the whole sequence on one PR: hand-off, stop with no revise trigger left, a manual round, stop again, then a new head resumes', async () => {
    // One PR shared by every step: its head, labels and comment records, read and written as the review, the hand-off and revise do.
    const pr = { head: HEAD, labels: ['taskcell:needs-human-review'], records: [] as Array<{ kind: 'review' | 'summary' | 'notice'; head: string }> };
    const gh: GhRunner = async (args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        const comments = pr.records.filter((r) => r.kind !== 'review').map((r, i) => ({ author: { login: 'github-actions' }, body: r.kind === 'summary' ? `## Revision Summary\n\n${revisionMarker(r.head)}` : 'The reviewer and the reviser disagree on the same head', createdAt: `2024-01-0${i + 1}T00:00:00Z` }));
        return JSON.stringify({ data: { repository: { pullRequest: { isDraft: false, headRefOid: pr.head, commits: { nodes: [] }, reviewThreads: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: comments } } } } });
      }
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ isDraft: true, headRefOid: pr.head, labels: pr.labels.map((name) => ({ name })) });
      if (args[0] === 'pr' && args[1] === 'edit') pr.labels.push(...args[args.indexOf('--add-label') + 1]!.split(',').filter((l) => !pr.labels.includes(l)));
      if (args[0] === 'pr' && args[1] === 'comment' && NOTICE.test(args.join(' '))) pr.records.push({ kind: 'notice', head: pr.head });
      return '';
    };
    // The review: its previous review's head, and whether a no-change summary on this head followed it (what fetchReReviewContext reads).
    const review = async (): Promise<boolean> => {
      const last = pr.records.map((r) => r.kind).lastIndexOf('review');
      const previous = pr.records[last];
      const revisedAtHead = previous !== undefined && pr.records.slice(last + 1).some((r) => r.kind === 'summary' && r.head === pr.head);
      const res = result({ headRefOid: pr.head, labels: [...pr.labels], ...(previous !== undefined ? reReview(previous.head, revisedAtHead) : {}) });
      pr.records.push({ kind: 'review', head: pr.head });
      return handOffBlockingReview(res, gh, () => undefined, 5);
    };
    // Revise runs only on its trigger label, answers without a push, and leaves the PR for review.
    const revise = (): boolean => {
      if (!pr.labels.includes('needs revision')) return false;
      pr.labels = pr.labels.filter((l) => l !== 'needs revision');
      pr.records.push({ kind: 'summary', head: pr.head });
      return true;
    };
    const notices = (): number => pr.records.filter((r) => r.kind === 'notice').length;

    expect(await review()).toBe(true);
    expect(revise()).toBe(true);
    // The re-review on the same head still blocks: escalated, and nothing left that starts revise automatically.
    expect(await review()).toBe(false);
    expect(pr.labels).toContain('taskcell:needs-human-review');
    expect(pr.labels).not.toContain('needs revision');
    expect(notices()).toBe(1);
    expect(revise()).toBe(false);
    // A maintainer labels `needs revision`: the round runs, again without a push, and the re-review stops again.
    pr.labels.push('needs revision');
    expect(revise()).toBe(true);
    expect(await review()).toBe(false);
    expect(pr.labels).not.toContain('needs revision');
    expect(notices()).toBe(2);
    // A new push: the next blocking review hands off to revise as usual.
    pr.head = OTHER;
    expect(await review()).toBe(true);
    expect(pr.labels).toContain('needs revision');
    expect(notices()).toBe(2);
  });
  it('escalates a stop even when the revision budget cannot be read', async () => {
    const { gh: base, calls } = ghFor();
    const gh: GhRunner = async (args, ...r) => {
      if (args[0] === 'api' && args[1] === 'graphql') throw new Error('graphql down');
      return base(args, ...r);
    };
    expect(await handOffBlockingReview(result(reReview(HEAD, true)), gh, () => undefined)).toBe(false);
    expectStop(calls);
  });
  it('resumes the normal loop on a new head', async () => {
    const { gh, calls } = ghFor({ head: OTHER });
    expect(await handOffBlockingReview(result({ headRefOid: OTHER, ...reReview(HEAD, false) }), gh, () => undefined)).toBe(true);
    expect(mutations(calls).flat()).toContain('needs revision');
  });
  it('does not stop on a summary for a head other than the one last reviewed', async () => {
    const { gh } = ghFor();
    expect(await handOffBlockingReview(result(reReview(OTHER, true)), gh, () => undefined)).toBe(true);
  });
  it('escalates a stop whose remaining blocking findings are all on CI config; without a stop those are still no hand-off', async () => {
    const ci = blocking('`.github/workflows/ci.yml` leaks a secret');
    const stopped = ghFor();
    expect(await handOffBlockingReview(result(reReview(HEAD, true), ci), stopped.gh, () => undefined)).toBe(false);
    expectStop(stopped.calls);
    const plain = ghFor();
    expect(await handOffBlockingReview(result(reReview(HEAD, false), ci), plain.gh, () => undefined)).toBe(false);
    expect(mutations(plain.calls)).toEqual([]);
  });
  it('mutates nothing when the head moved before the stop', async () => {
    const { gh, calls } = ghFor({ head: OTHER });
    expect(await handOffBlockingReview(result(reReview(HEAD, true)), gh, () => undefined)).toBe(false);
    expect(mutations(calls)).toEqual([]);
  });
  it('mutates nothing when the routing labels changed before the stop', async () => {
    const { gh, calls } = ghFor({ labels: ['needs revision'] });
    expect(await handOffBlockingReview(result(reReview(HEAD, true)), gh, () => undefined)).toBe(false);
    expect(mutations(calls)).toEqual([]);
  });
});
