import { describe, expect, it } from 'vitest';
import type { GhRunner } from '../tasks/github.js';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockingOnlyOnCiConfig, handOffBlockingReview, openerAppSlugs } from './review-handoff.js';
import { buildPullRequestReviewComment } from './pr-review.js';
import { extractCommentVerdict } from './review-prompt.js';
import { buildRevisionChecklist, currentBlockingReview, fetchHandoffState, handoffHeadMarker, staleHandoffHead } from './pr-feedback.js';
import type { LabelEvent, PullRequestFeedback } from './pr-feedback.js';
import type { PullRequestForReview, ReviewPullRequestResult } from './pr-review.js';

const HEAD = 'a'.repeat(40);
const blocking = (finding: string): string => buildPullRequestReviewComment(`Verdict: BLOCKING\n\nRisk: low — x\n\n## Blocking\n\n- ${finding}`, HEAD);

function result(over: Partial<PullRequestForReview> = {}, body = blocking('`src/a.ts:3` loses data'), verdict: ReviewPullRequestResult['verdict'] = 'blocking'): ReviewPullRequestResult {
  const pr = { repoSlug: 'o/r', number: 7, title: '', body: '', url: '', author: 'app/github-actions', headRefName: 'chore/taskcell-gh-o-r-7-x', headRefOid: HEAD, baseRefName: 'main', isCrossRepository: false, headRepositoryOwner: 'o', diff: '', labels: ['taskcell:needs-human-review'], ...over } as PullRequestForReview;
  return { pr, commentBody: body, ...(verdict !== undefined ? { verdict } : {}) };
}

const revisionSummary = (n: number): unknown => ({ author: { login: 'github-actions' }, body: `## Revision Summary\n\n<!-- taskcell-revision: ${String(n).repeat(40)} -->`, createdAt: `2024-01-0${n}T00:00:00Z` });

const capNotice = (at: string): unknown => ({ author: { login: 'github-actions', __typename: 'Bot' }, body: `Revision cap reached.\n\n<!-- taskcell-revision-cap -->`, createdAt: at });

function ghFor(opts: { rounds?: number; head?: string; labels?: string[]; headDate?: string; capAt?: string } = {}): { gh: GhRunner; edits: string[][]; calls: string[][] } {
  const edits: string[][] = [];
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => {
    calls.push(args);
    if (args[0] === 'api' && args[1] === 'graphql') {
      const comments = [...Array.from({ length: opts.rounds ?? 0 }, (_, i) => revisionSummary(i + 1)), ...(opts.capAt !== undefined ? [capNotice(opts.capAt)] : [])];
      const commits = opts.headDate !== undefined ? [{ commit: { committedDate: opts.headDate } }] : [];
      return JSON.stringify({ data: { repository: { pullRequest: { isDraft: false, headRefOid: HEAD, commits: { nodes: commits }, reviewThreads: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: comments } } } } });
    }
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: opts.head ?? HEAD, labels: (opts.labels ?? ['taskcell:needs-human-review']).map((name) => ({ name })) });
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

describe('hand-off head record', () => {
  // The hand-off's own label, right after its note: binds the note to a completed hand-off.
  const LABELED: LabelEvent[] = [{ createdAt: '2024-01-02T00:00:05Z', actor: 'github-actions', label: 'needs revision' }];
  it('posts the reviewed head as a marker comment before the label goes on', async () => {
    const { gh, calls } = ghFor();
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(true);
    const comment = calls.findIndex((c) => c[0] === 'pr' && c[1] === 'comment');
    expect(calls[comment]!.join(' ')).toContain(`<!-- taskcell-handoff-head: ${HEAD} -->`);
    expect(comment).toBeLessThan(calls.findIndex((c) => c[0] === 'pr' && c[1] === 'edit'));
  });
  it('a failed marker write adds no label and queues no re-fire, so revise never starts without the record', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'handoff-'));
    const file = join(dir, 'handoff');
    const prev = process.env.TASKCELL_HANDOFF_FILE;
    process.env.TASKCELL_HANDOFF_FILE = file;
    try {
      const { gh: base, edits } = ghFor();
      const gh: GhRunner = async (args) => {
        if (args[0] === 'pr' && args[1] === 'comment') throw new Error('comment failed');
        return base(args);
      };
      expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(false);
      expect(edits).toEqual([]);
      await expect(readFile(file, 'utf8')).rejects.toThrow();
    } finally {
      if (prev === undefined) delete process.env.TASKCELL_HANDOFF_FILE; else process.env.TASKCELL_HANDOFF_FILE = prev;
    }
  });
  it('a failed label write voids the marker, so a human label on a new head is not taken for the hand-off', async () => {
    const { gh: base, calls } = ghFor();
    const gh: GhRunner = async (args) => {
      if (args[0] === 'pr' && args[1] === 'edit') throw new Error('edit failed');
      return base(args);
    };
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(false);
    const bodies = calls.filter((c) => c[0] === 'pr' && c[1] === 'comment').map((c) => c.join(' '));
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toContain('<!-- taskcell-handoff-void -->');
    const note = (body: string, createdAt: string): PullRequestFeedback['items'][number] => ({ source: 'comment', author: 'github-actions', authorAssociation: 'NONE', authorIsBot: true, body, createdAt });
    const fb: PullRequestFeedback = { headRefOid: 'b'.repeat(40), headCommittedDate: '2024-01-03T00:00:00Z', isDraft: false, threads: [], items: [note(handoffHeadMarker(HEAD), '2024-01-02T00:00:00Z')] };
    expect(staleHandoffHead(fb, LABELED)).toBe(HEAD);
    fb.items.push(note('<!-- taskcell-handoff-void -->', '2024-01-02T00:00:01Z'));
    expect(staleHandoffHead(fb, LABELED)).toBeUndefined();
  });
  it('an interrupted hand-off whose void note also failed cannot claim a later human label on a newer head', async () => {
    const { gh: base, calls } = ghFor();
    let comments = 0;
    const gh: GhRunner = async (args) => {
      if (args[0] === 'pr' && args[1] === 'edit') throw new Error('edit failed');
      if (args[0] === 'pr' && args[1] === 'comment' && ++comments > 1) throw new Error('void failed');
      return base(args);
    };
    await expect(handOffBlockingReview(result(), gh, () => undefined)).resolves.toBe(false);
    expect(calls.filter((c) => c[0] === 'pr' && c[1] === 'comment')).toHaveLength(1);
    const fb: PullRequestFeedback = {
      headRefOid: 'b'.repeat(40), headCommittedDate: '2024-01-03T00:00:00Z', isDraft: false, threads: [],
      items: [{ source: 'comment', author: 'github-actions', authorAssociation: 'NONE', authorIsBot: true, body: handoffHeadMarker(HEAD), createdAt: '2024-01-02T00:00:00Z' }],
    };
    // The marker stays active, but the first `needs revision` after it is a human's, not the hand-off's.
    const human: LabelEvent[] = [{ createdAt: '2024-01-04T00:00:00Z', actor: 'maintainer', label: 'needs revision' }];
    expect(staleHandoffHead(fb, human)).toBeUndefined();
    expect(staleHandoffHead(fb, [])).toBeUndefined();
    // A human label after the hand-off's own still counts as the hand-off's round.
    expect(staleHandoffHead(fb, [...human, ...LABELED])).toBe(HEAD);
    expect(staleHandoffHead(fb, [{ ...LABELED[0]!, actor: 'github-actions[bot]' }])).toBe(HEAD);
    // The same account labelling by hand later is not the hand-off's own label: only one right after the note is.
    expect(staleHandoffHead(fb, [{ ...LABELED[0]!, createdAt: '2024-01-04T00:00:00Z' }])).toBeUndefined();
  });
  it('an interrupted hand-off under a maintainer account does not skip that maintainer\'s later manual label', () => {
    const fb: PullRequestFeedback = {
      headRefOid: 'b'.repeat(40), headCommittedDate: '2024-01-03T00:00:00Z', isDraft: false, threads: [],
      items: [{ source: 'comment', author: 'maintainer', authorAssociation: 'OWNER', body: handoffHeadMarker(HEAD), createdAt: '2024-01-02T00:00:00Z' }],
    };
    const opts = { feedbackAuthors: ['maintainer'] };
    expect(staleHandoffHead(fb, [{ createdAt: '2024-01-02T00:00:03Z', actor: 'maintainer', label: 'needs revision' }], opts)).toBe(HEAD);
    expect(staleHandoffHead(fb, [{ createdAt: '2024-01-03T12:00:00Z', actor: 'maintainer', label: 'needs revision' }], opts)).toBeUndefined();
  });
  it('fetchHandoffState pages every comment, so a marker after the first 100 comments is read', async () => {
    const filler = Array.from({ length: 100 }, (_, i) => ({ author: { login: 'alice' }, authorAssociation: 'MEMBER', body: 'hi', createdAt: `2024-01-01T00:00:${String(i % 60).padStart(2, '0')}Z` }));
    const marker = { author: { login: 'github-actions', __typename: 'Bot' }, authorAssociation: 'NONE', body: handoffHeadMarker(HEAD), createdAt: '2024-01-02T00:00:00Z' };
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      const older = args.includes('before=c1');
      const comments = older
        ? { pageInfo: { hasPreviousPage: false, startCursor: 'c0' }, nodes: filler.slice(0, 1) }
        : { pageInfo: { hasPreviousPage: true, startCursor: 'c1' }, nodes: [...filler.slice(1), marker] };
      return JSON.stringify({ data: { repository: { pullRequest: { comments, timelineItems: { nodes: [{ createdAt: '2024-01-02T00:00:05Z', actor: { login: 'github-actions' }, label: { name: 'needs revision' } }] } } } } });
    };
    const state = await fetchHandoffState({ repoSlug: 'o/r', number: 7 }, gh);
    expect(calls).toHaveLength(2);
    expect(state.items).toHaveLength(101);
    expect(state.labeled).toEqual(LABELED);
    const fb: PullRequestFeedback = { headRefOid: 'b'.repeat(40), headCommittedDate: '2024-01-01T00:00:00Z', isDraft: false, threads: [], items: state.items };
    expect(staleHandoffHead(fb, state.labeled)).toBe(HEAD);
  });
  it('a head that moves after the freshness read is caught by revise: the marker is already on the PR when the label lands', async () => {
    const { gh, calls } = ghFor();
    expect(await handOffBlockingReview(result(), gh, () => undefined)).toBe(true);
    const edit = calls.findIndex((c) => c[0] === 'pr' && c[1] === 'edit');
    expect(calls.slice(0, edit).some((c) => c[0] === 'pr' && c[1] === 'comment' && c.join(' ').includes(handoffHeadMarker(HEAD)))).toBe(true);
    const moved: PullRequestFeedback = {
      headRefOid: 'b'.repeat(40), headCommittedDate: '2024-01-03T00:00:00Z', isDraft: false, threads: [],
      items: [{ source: 'comment', author: 'github-actions', authorAssociation: 'NONE', authorIsBot: true, body: handoffHeadMarker(HEAD), createdAt: '2024-01-02T00:00:00Z' }],
    };
    expect(staleHandoffHead(moved, LABELED)).toBe(HEAD);
  });
  it('a marker from a login outside the full feedback authors is ignored', () => {
    const fb: PullRequestFeedback = {
      headRefOid: 'b'.repeat(40), headCommittedDate: '2024-01-01T00:00:00Z', isDraft: false, threads: [],
      items: [{ source: 'comment', author: 'commenter', authorAssociation: 'NONE', body: handoffHeadMarker(HEAD), createdAt: '2024-01-02T00:00:00Z' }],
    };
    expect(staleHandoffHead(fb, [{ ...LABELED[0]!, actor: 'commenter' }], { feedbackAuthors: ['maintainer'] })).toBeUndefined();
    expect(staleHandoffHead(fb, [{ ...LABELED[0]!, actor: 'commenter' }], { feedbackAuthors: ['commenter'] })).toBe(HEAD);
  });
  it('feedback read at another head than the round will use cannot vouch for the marker', () => {
    const fb: PullRequestFeedback = {
      headRefOid: HEAD, headCommittedDate: '2024-01-01T00:00:00Z', isDraft: false, threads: [],
      items: [{ source: 'comment', author: 'github-actions', authorAssociation: 'NONE', authorIsBot: true, body: handoffHeadMarker(HEAD), createdAt: '2024-01-02T00:00:00Z' }],
    };
    expect(staleHandoffHead(fb, LABELED, {}, HEAD)).toBeUndefined();
    expect(staleHandoffHead(fb, LABELED, {}, 'b'.repeat(40))).toBe(HEAD);
  });
  it('a head that moved between review and revise is stale, whatever its commit time; a later note on the current head ends it', () => {
    const fb = (head: string, headCommittedDate: string): PullRequestFeedback => ({
      headRefOid: head, headCommittedDate, isDraft: false, threads: [],
      items: [{ source: 'comment', author: 'github-actions', authorAssociation: 'NONE', authorIsBot: true, body: `x\n\n${handoffHeadMarker(HEAD)}`, createdAt: '2024-01-02T00:00:00Z' }],
    });
    expect(staleHandoffHead(fb(HEAD, '2024-01-01T00:00:00Z'), LABELED)).toBeUndefined();
    expect(staleHandoffHead(fb('b'.repeat(40), '2024-01-01T00:00:00Z'), LABELED)).toBe(HEAD);
    expect(staleHandoffHead(fb('b'.repeat(40), '2024-01-03T00:00:00Z'), LABELED)).toBe(HEAD);
    const after = fb('b'.repeat(40), '2024-01-01T00:00:00Z');
    after.items.push({ source: 'comment', author: 'github-actions', authorAssociation: 'NONE', authorIsBot: true, body: `skip\n\n${handoffHeadMarker('b'.repeat(40))}`, createdAt: '2024-01-04T00:00:00Z' });
    expect(staleHandoffHead(after, LABELED)).toBeUndefined();
  });
});
