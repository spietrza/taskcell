import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import type { GhRunner } from '../../tasks/github.js';
import { BadRequestError } from '../../sidecar/sidecar.js';
import { AuditLog } from '../audit.js';
import { cleanups, dispatchRpc, makeCtx, tmpGitRepo, tmpRepo } from '../test-kit.js';

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});

interface Item {
  state?: string;
  labels?: string[];
  headRefName?: string;
  isCrossRepository?: boolean;
  updatedAt?: string;
  repoLabels?: string[];
  openPrs?: { number: number; headRefName: string; headRepo?: string }[];
  linkedPrs?: { number: number; headRefName: string; state: string }[];
  comments?: { author: { login: string }; body: string; createdAt: string; association?: string }[];
  /** The item's issue events, oldest first (ids 1, 2, ...). */
  events?: { event: string; label?: string; actor?: string }[];
  reviews?: { author: { login: string }; body: string; submittedAt: string }[];
  /** Labels and state every read after the first returns (something changed the item meanwhile). */
  later?: { state?: string; labels?: string[] };
  /** How many reads return the first view before `later` applies (default 1). */
  changeAfter?: number;
  failComment?: boolean;
  failEdit?: boolean;
  failRemove?: boolean;
}

const OLD = '2020-01-01T00:00:00Z';

function fakeGh(it: Item): { gh: GhRunner; writes: string[][] } {
  const writes: string[][] = [];
  let views = 0;
  const gh: GhRunner = async (args) => {
    const a = args.join(' ');
    if (args[0] === 'api' && args[1] === 'graphql' && a.includes('closedByPullRequestsReferences')) {
      return JSON.stringify({ data: { repository: { issue: { closedByPullRequestsReferences: { nodes: it.linkedPrs ?? [] } } } } });
    }
    if (args[0] === 'api' && args[1] === 'graphql') {
      const node = (c: { author: { login: string }; body: string; association?: string }) => ({ author: { login: c.author.login, __typename: c.author.login.endsWith('[bot]') ? 'Bot' : 'User' }, authorAssociation: c.association ?? 'NONE', body: c.body });
      return JSON.stringify({ data: { repository: { pullRequest: {
        headRefOid: 'abc', isDraft: false, commits: { nodes: [] }, reviewThreads: { nodes: [] },
        reviews: { nodes: (it.reviews ?? []).map((r) => ({ ...node(r), state: 'COMMENTED', submittedAt: r.submittedAt })) },
        comments: { nodes: (it.comments ?? []).map((c) => ({ ...node(c), createdAt: c.createdAt })) },
      } } } });
    }
    if (args[0] === 'label' && args[1] === 'list') return JSON.stringify((it.repoLabels ?? ['ready for taskcell review', 'needs revision', 'ready for agent']).map((name) => ({ name })));
    if (args[0] === 'api' && a.includes('/pulls')) return (it.openPrs ?? []).map((p) => JSON.stringify([p.number, p.headRefName, p.headRepo ?? 'allowed/repo'])).join('\n');
    if (args[0] === 'api' && a.includes('/events')) return (it.events ?? []).map((e, i) => JSON.stringify([String(i + 1), e.event, e.label ?? ''])).join('\n');
    if (args[0] === 'api') return 'hub-user';
    if (args[1] === 'view' && a.includes('comments')) return JSON.stringify({ comments: (it.comments ?? []).map(({ association, ...c }) => ({ ...c, authorAssociation: association ?? 'NONE' })), reviews: it.reviews ?? [] });
    if (args[1] === 'view') {
      const now = views++ >= (it.changeAfter ?? 1) && it.later !== undefined ? { ...it, ...it.later } : it;
      return JSON.stringify({ state: now.state ?? 'OPEN', labels: (now.labels ?? []).map((name) => ({ name })), updatedAt: it.updatedAt ?? OLD, headRefName: it.headRefName ?? 'chore/taskcell-42-x', isCrossRepository: it.isCrossRepository ?? false });
    }
    if (args[0] === 'run') return '[]';
    if (args[1] === 'comment' && it.failComment) throw new Error('comment boom');
    if (args[1] === 'edit' && it.failEdit && a.includes('--add-label')) { writes.push(args); throw new Error('edit boom'); }
    if (args[1] === 'edit' && it.failRemove) { writes.push(args); throw new Error('edit boom'); }
    if (['comment', 'edit', 'close', 'reopen'].includes(args[1] ?? '') || (args[0] === 'label' && args[1] === 'create')) writes.push(args);
    return '';
  };
  return { gh, writes };
}

const ID = 'allowed/repo#7';

async function setup(it: Item = {}, appJson?: string) {
  const repo = await tmpGitRepo('https://github.com/allowed/repo.git');
  if (appJson !== undefined) {
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(`${repo}/.taskcell`, { recursive: true });
    await writeFile(`${repo}/.taskcell/app.json`, appJson);
  }
  const { gh, writes } = fakeGh(it);
  const { ctx } = await makeCtx(repo, { gh });
  ctx.audit = new AuditLog(ctx.configDir);
  const call = (args: Record<string, unknown>) => dispatchRpc(ctx, 'unstick_item', { repoPath: repo, id: ID, ...args });
  return { repo, ctx, writes, call };
}

const FAILED = [{ author: { login: 'github-actions[bot]' }, body: 'Taskcell run failed: boom', createdAt: OLD }];

test('requeue: drops holds and claims, adds the default trigger, audits', async () => {
  const { ctx, writes, call } = await setup({ labels: ['taskcell:secret-blocked', 'vanguard:rate-limited', 'taskcell:running'] });
  await call({ kind: 'issue', action: 'requeue' });
  expect(writes).toEqual([
    ['label', 'create', 'ready for agent', '--repo', 'allowed/repo'],
    ['issue', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'taskcell:secret-blocked', '--remove-label', 'vanguard:rate-limited', '--remove-label', 'taskcell:running', '--add-label', 'ready for agent'],
  ]);
  expect(await ctx.audit!.read()).toEqual([expect.objectContaining({ action: 'item-unstick', target: expect.stringContaining(ID), outcome: 'ok' })]);
});

test('requeue uses the project trigger label', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked'] }, JSON.stringify({ label: 'go bot' }));
  await call({ kind: 'issue', action: 'requeue' });
  expect(writes).toEqual([
    ['label', 'create', 'go bot', '--repo', 'allowed/repo'],
    ['issue', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'taskcell:secret-blocked', '--add-label', 'go bot'],
  ]);
});

test.each<[string, Item]>([
  ['GitHub links it to the issue', { linkedPrs: [{ number: 9, headRefName: 'feature/x', state: 'OPEN' }] }],
  ['a same-repo factory branch for it, named as the GitHub runner names it (owner-repo-N), with no GitHub link', { openPrs: [{ number: 9, headRefName: 'chore/taskcell-gh-allowed-repo-7-abcd1234' }] }],
  ['a same-repo factory branch for its bare number', { openPrs: [{ number: 9, headRefName: 'chore/taskcell-gh-7-abcd1234' }] }],
])('requeue is refused when an open PR exists (%s), naming it', async (_n, it) => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked'], ...it });
  await expect(call({ kind: 'issue', action: 'requeue', note: 'hi' })).rejects.toThrow('#9');
  expect(writes).toEqual([]);
});

test.each<[string, Item]>([
  ['a linked PR that is closed', { linkedPrs: [{ number: 9, headRefName: 'feature/x', state: 'MERGED' }] }],
  ['a fork on a factory-looking branch', { openPrs: [{ number: 9, headRefName: 'chore/taskcell-gh-7-abcd1234', headRepo: 'evil/repo' }] }],
  ['a factory branch of another issue', { openPrs: [{ number: 9, headRefName: 'chore/taskcell-gh-allowed-repo-77-abcd1234' }, { number: 10, headRefName: 'chore/taskcell-gh-77-abcd1234' }] }],
  ['a factory branch of the same number in another repo', { openPrs: [{ number: 9, headRefName: 'chore/taskcell-gh-other-repo-7-abcd1234' }] }],
])('requeue is not blocked by %s', async (_n, it) => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked'], ...it });
  await call({ kind: 'issue', action: 'requeue' });
  expect(writes.at(-1)!.slice(0, 2)).toEqual(['issue', 'edit']);
});

test('a leading-zero id is normalized for the reads, the branch match and the writes', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked'], openPrs: [{ number: 9, headRefName: 'chore/taskcell-gh-allowed-repo-7-abcd1234' }] });
  await expect(call({ id: 'allowed/repo#007', kind: 'issue', action: 'requeue' })).rejects.toThrow('#9');
  expect(writes).toEqual([]);
});

test('revise: removes stale claims and human-review, adds needs revision', async () => {
  const { writes, call } = await setup({ labels: ['vanguard:revising', 'taskcell:needs-human-review'] });
  await call({ kind: 'pr', action: 'revise' });
  expect(writes).toEqual([
    ['label', 'create', 'needs revision', '--repo', 'allowed/repo'],
    ['pr', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'vanguard:revising', '--remove-label', 'taskcell:needs-human-review', '--add-label', 'needs revision'],
  ]);
});

test('revise removes a leftover needs revision first, so the add fires a new event', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:revising', 'needs revision', 'taskcell:needs-human-review'] });
  await call({ kind: 'pr', action: 'revise' });
  expect(writes).toEqual([
    ['label', 'create', 'needs revision', '--repo', 'allowed/repo'],
    ['pr', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'needs revision'],
    ['pr', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'taskcell:revising', '--remove-label', 'taskcell:needs-human-review', '--add-label', 'needs revision'],
  ]);
});

test('a failed activity read refuses instead of guessing the stop', async () => {
  const { writes, ctx, repo } = await setup({ labels: ['taskcell:needs-human-review'] });
  const base = ctx.gh!;
  ctx.gh = async (args, ...r) => { if (args.join(' ').includes('comments')) throw new Error('read boom'); return base(args, ...r); };
  await expect(dispatchRpc(ctx, 'unstick_item', { repoPath: repo, id: ID, kind: 'pr', action: 'revise' })).rejects.toThrow('read boom');
  expect(writes).toEqual([]);
});

test('revise at the revise cap needs a note', async () => {
  const comments = [{ author: { login: 'github-actions[bot]' }, body: '<!-- taskcell-revision-cap -->\nstopped', createdAt: OLD }];
  const { writes, call } = await setup({ labels: ['taskcell:needs-human-review'], comments });
  await expect(call({ kind: 'pr', action: 'revise' })).rejects.toThrow('note');
  expect(writes).toEqual([]);
});

test('revise needs a note while the cap holds, even after newer bot activity', async () => {
  const comments = [{ author: { login: 'github-actions[bot]' }, body: '<!-- taskcell-revision-cap -->\nstopped', createdAt: '2020-01-01T00:00:00Z' }];
  const reviews = [{ author: { login: 'github-actions[bot]' }, body: 'Another review', submittedAt: '2020-01-02T00:00:00Z' }];
  const { writes, call } = await setup({ labels: ['taskcell:needs-human-review'], comments, reviews });
  await expect(call({ kind: 'pr', action: 'revise' })).rejects.toThrow('note');
  expect(writes).toEqual([]);
});

test.each<[string, string, boolean]>([
  ["the factory's own login (the hub's gh identity, a configured bot) leaves the cap in force", 'hub-user', true],
  ['a trusted human resets the budget', 'alice', false],
])('a member comment after the cap notice: %s', async (_n, login, capHolds) => {
  const comments = [
    { author: { login: 'github-actions[bot]' }, body: '<!-- taskcell-revision-cap -->\nstopped', createdAt: '2020-01-01T00:00:00Z' },
    { author: { login }, body: 'please continue', createdAt: '2020-01-02T00:00:00Z', association: 'MEMBER' },
  ];
  // A newer factory review hides the notice from the waiting list's own read, so revise's cap rule alone decides.
  const reviews = [{ author: { login: 'github-actions[bot]' }, body: 'Another review', submittedAt: '2020-01-01T12:00:00Z' }];
  const { writes, call } = await setup({ labels: ['taskcell:needs-human-review'], comments, reviews });
  if (capHolds) {
    await expect(call({ kind: 'pr', action: 'revise' })).rejects.toThrow('note');
    expect(writes).toEqual([]);
  } else {
    await call({ kind: 'pr', action: 'revise' });
    expect(writes.at(-1)).toContain('needs revision');
  }
});

test('at the revise cap, a hub posting as a bot is refused even with a note: its comment would not reset the budget', async () => {
  const comments = [{ author: { login: 'github-actions[bot]' }, body: '<!-- taskcell-revision-cap -->\nstopped', createdAt: OLD }];
  const { writes, ctx, repo } = await setup({ labels: ['taskcell:needs-human-review'], comments });
  const base = ctx.gh!;
  ctx.gh = async (args, ...r) => (args[0] === 'api' && args[1] === 'user' ? 'taskcell-hub[bot]' : base(args, ...r));
  await expect(dispatchRpc(ctx, 'unstick_item', { repoPath: repo, id: ID, kind: 'pr', action: 'revise', note: 'go on' })).rejects.toThrow('comment on the PR on GitHub as yourself');
  expect(writes).toEqual([]);
});

test('a hub posting as a bot may send to revise once a trusted human commented after the cap notice, the latest factory activity', async () => {
  const comments = [
    { author: { login: 'github-actions[bot]' }, body: '<!-- taskcell-revision-cap -->\nstopped', createdAt: '2020-01-01T00:00:00Z' },
    { author: { login: 'alice' }, body: 'please continue', createdAt: '2020-01-02T00:00:00Z', association: 'MEMBER' },
  ];
  const { writes, ctx, repo } = await setup({ labels: ['taskcell:needs-human-review'], comments });
  const base = ctx.gh!;
  ctx.gh = async (args, ...r) => (args[0] === 'api' && args[1] === 'user' ? 'taskcell-hub[bot]' : base(args, ...r));
  await dispatchRpc(ctx, 'unstick_item', { repoPath: repo, id: ID, kind: 'pr', action: 'revise' });
  expect(writes.at(-1)).toContain('needs revision');
});

test('rereview: clears a stale reviewing claim and human-review, re-adds the trigger', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:reviewing', 'taskcell:reviewed', 'ready for taskcell review', 'taskcell:needs-human-review'] });
  await call({ kind: 'pr', action: 'rereview' });
  expect(writes).toEqual([
    ['pr', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'ready for taskcell review'],
    ['pr', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'taskcell:reviewing', '--remove-label', 'taskcell:reviewed', '--remove-label', 'taskcell:needs-human-review', '--add-label', 'ready for taskcell review'],
  ]);
});

/** `ctx.gh` whose label events show a claim re-acquired once `after` was called (the run took the item meanwhile). */
function reclaimAfter(gh: GhRunner, after: (args: string[]) => boolean, label: string): GhRunner {
  let moved = false;
  return async (args, ...r) => {
    if (moved && args.join(' ').includes('/events')) return JSON.stringify(['999', 'labeled', label]);
    const out = await gh(args, ...r);
    if (after(args)) moved = true;
    return out;
  };
}

test('revise leaves a claim re-acquired while the trigger label was prepared', async () => {
  const { writes, ctx, repo } = await setup({ labels: ['taskcell:revising', 'taskcell:needs-human-review'] });
  ctx.gh = reclaimAfter(ctx.gh!, (a) => a[0] === 'label' && a[1] === 'create', 'taskcell:revising');
  await expect(dispatchRpc(ctx, 'unstick_item', { repoPath: repo, id: ID, kind: 'pr', action: 'revise' })).rejects.toThrow('its claim was left in place');
  expect(writes).toEqual([['label', 'create', 'needs revision', '--repo', 'allowed/repo']]);
});

test('rereview leaves a claim re-acquired after the trigger was removed, naming the step that went through', async () => {
  const { writes, ctx, repo } = await setup({ labels: ['taskcell:reviewing', 'ready for taskcell review', 'taskcell:needs-human-review'] });
  ctx.gh = reclaimAfter(ctx.gh!, (a) => a[1] === 'edit', 'taskcell:reviewing');
  await expect(dispatchRpc(ctx, 'unstick_item', { repoPath: repo, id: ID, kind: 'pr', action: 'rereview' })).rejects.toThrow('(remove the trigger label: done); its claim was left in place');
  expect(writes).toEqual([['pr', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'ready for taskcell review']]);
});

test('rereview writes the legacy trigger spelling the repo has', async () => {
  const { writes, call } = await setup({ labels: ['vanguard:reviewing', 'taskcell:needs-human-review'], repoLabels: ['ready for vanguard review'] });
  await call({ kind: 'pr', action: 'rereview' });
  expect(writes).toEqual([['pr', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'vanguard:reviewing', '--remove-label', 'taskcell:needs-human-review', '--add-label', 'ready for vanguard review']]);
});

test('close: closes the item and removes claims and holds', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked', 'vanguard:running'] });
  await call({ kind: 'issue', action: 'close' });
  expect(writes).toEqual([
    ['issue', 'close', '7', '--repo', 'allowed/repo'],
    ['issue', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'taskcell:secret-blocked', '--remove-label', 'vanguard:running'],
  ]);
});

test('close on a PR closes it and removes claims and holds', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:needs-human-review', 'taskcell:verify-failed'] });
  await call({ kind: 'pr', action: 'close' });
  expect(writes).toEqual([
    ['pr', 'close', '7', '--repo', 'allowed/repo'],
    ['pr', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'taskcell:needs-human-review', '--remove-label', 'taskcell:verify-failed'],
  ]);
});

test('a failed label cleanup after Close names the labels left to remove by hand', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked', 'vanguard:running'], failRemove: true });
  await expect(call({ kind: 'issue', action: 'close', note: 'bye' })).rejects.toThrow('remove these labels on GitHub: taskcell:secret-blocked, vanguard:running');
  expect(writes.map((w) => w[1])).toEqual(['comment', 'close', 'edit']);
});

test('close leaves open an item whose claim was re-acquired with the same labels', async () => {
  const { writes, ctx, repo } = await setup({ labels: ['taskcell:secret-blocked', 'vanguard:running'] });
  ctx.gh = reclaimAfter(ctx.gh!, (a) => a[1] === 'view', 'vanguard:running');
  await expect(dispatchRpc(ctx, 'unstick_item', { repoPath: repo, id: ID, kind: 'issue', action: 'close' })).rejects.toThrow('its claim was left in place');
  expect(writes).toEqual([]);
});

test('close leaves open a held, unclaimed item that a run claimed after the last read', async () => {
  const { writes, ctx, repo } = await setup({ labels: ['taskcell:secret-blocked'] });
  ctx.gh = reclaimAfter(ctx.gh!, (a) => a[1] === 'view', 'taskcell:running');
  await expect(dispatchRpc(ctx, 'unstick_item', { repoPath: repo, id: ID, kind: 'issue', action: 'close' })).rejects.toThrow('its claim was left in place');
  expect(writes).toEqual([]);
});

test('close leaves open an item claimed at the same second as its last update (events are told apart by id, not time)', async () => {
  const now = new Date().toISOString();
  const { writes, ctx, repo } = await setup({ labels: ['taskcell:secret-blocked'], updatedAt: now, events: [{ event: 'labeled', label: 'taskcell:secret-blocked' }] });
  ctx.gh = reclaimAfter(ctx.gh!, (a) => a[1] === 'view', 'taskcell:running');
  await expect(dispatchRpc(ctx, 'unstick_item', { repoPath: repo, id: ID, kind: 'issue', action: 'close' })).rejects.toThrow('its claim was left in place');
  expect(writes).toEqual([]);
});

test('close reopens an item a run claimed between the last check and the close', async () => {
  const { writes, ctx, repo } = await setup({ labels: ['taskcell:secret-blocked'] });
  ctx.gh = reclaimAfter(ctx.gh!, (a) => a[1] === 'close', 'taskcell:running');
  await expect(dispatchRpc(ctx, 'unstick_item', { repoPath: repo, id: ID, kind: 'issue', action: 'close' })).rejects.toThrow('it was reopened and its claim was left in place');
  expect(writes).toEqual([['issue', 'close', '7', '--repo', 'allowed/repo'], ['issue', 'reopen', '7', '--repo', 'allowed/repo']]);
});

test('close reopens an item whose claim first shows up just before the label cleanup', async () => {
  const { writes, ctx, repo } = await setup({ labels: ['taskcell:secret-blocked'] });
  const gh = ctx.gh!;
  let readsAfterClose = -1;
  ctx.gh = async (args, ...r) => {
    if (readsAfterClose >= 0 && args.join(' ').includes('/events') && ++readsAfterClose === 2) return JSON.stringify(['999', 'labeled', 'taskcell:running']);
    const out = await gh(args, ...r);
    if (args[1] === 'close') readsAfterClose = 0;
    return out;
  };
  await expect(dispatchRpc(ctx, 'unstick_item', { repoPath: repo, id: ID, kind: 'issue', action: 'close' })).rejects.toThrow('it was reopened and its claim was left in place');
  expect(writes).toEqual([['issue', 'close', '7', '--repo', 'allowed/repo'], ['issue', 'reopen', '7', '--repo', 'allowed/repo']]);
});

test.each<[string, 'issue' | 'pr', NonNullable<Item['events']>]>([
  ['an issue someone else closed', 'issue', [{ event: 'closed', actor: 'someone' }]],
  ['a PR closed by hand under the hub\'s own login', 'pr', [{ event: 'closed', actor: 'hub-user' }]],
  ['an issue closed by hand under the hub\'s own login', 'issue', [{ event: 'closed', actor: 'Hub-User' }]],
  ['a PR with no close event', 'pr', []],
])('Close on %s that still carries holds is refused without writes', async (_n, kind, events) => {
  const { writes, call } = await setup({ state: 'CLOSED', labels: ['taskcell:needs-human-review', 'taskcell:secret-blocked', 'taskcell:running'], events });
  await expect(call({ kind, action: 'close', note: 'bye' })).rejects.toThrow('not open');
  expect(writes).toEqual([]);
});

test('a closed item with nothing left to clean up is still refused', async () => {
  const { writes, call } = await setup({ state: 'CLOSED', labels: [] });
  await expect(call({ kind: 'issue', action: 'close' })).rejects.toThrow('not open');
  expect(writes).toEqual([]);
});

test('a fresh claim beside a secret hold is a live run', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked', 'taskcell:running'], updatedAt: new Date().toISOString() });
  await expect(call({ kind: 'issue', action: 'requeue' })).rejects.toThrow('is being worked on');
  expect(writes).toEqual([]);
});

test.each<[string, number, string[]]>([['before the note', 1, []], ['after the note', 2, ['comment']]])('an item claimed meanwhile (%s) gets no label change', async (_n, changeAfter, wrote) => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked'], later: { labels: ['taskcell:secret-blocked', 'taskcell:running'] }, changeAfter });
  await expect(call({ kind: 'issue', action: 'requeue', note: 'hi' })).rejects.toThrow('changed while');
  expect(writes.map((w) => w[1])).toEqual(wrote);
});

test('an unreadable app config refuses requeue instead of using the default trigger', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked'] }, '{ not json');
  await expect(call({ kind: 'issue', action: 'requeue' })).rejects.toThrow('unreadable');
  expect(writes).toEqual([]);
});

test.each([
  ['a closed PR', { state: 'CLOSED' }, 'not open'],
  ['a fork PR', { isCrossRepository: true }, 'from a fork'],
  ['a non-factory branch', { headRefName: 'feature/x' }, 'not on a factory branch'],
  ['a PR with no stop reason', { labels: [] }, 'no stop reason'],
  ['an action its stop does not allow', { labels: ['taskcell:secret-blocked'] }, 'does not allow'],
  ['a live run', { labels: ['taskcell:running', 'taskcell:needs-human-review'], updatedAt: new Date().toISOString() }, 'is being worked on'],
])('PR actions are refused for %s, writing nothing', async (_n, it: Item, reason: string) => {
  const { writes, call } = await setup(it);
  const refused = call({ kind: 'pr', action: _n === 'an action its stop does not allow' ? 'rereview' : 'close', note: 'x' });
  await expect(refused).rejects.toBeInstanceOf(BadRequestError);
  await expect(refused).rejects.toThrow(reason);
  expect(writes).toEqual([]);
});

test('an issue with no stop reason is refused', async () => {
  const { writes, call } = await setup({ labels: [] });
  await expect(call({ kind: 'issue', action: 'close' })).rejects.toThrow('no stop reason');
  expect(writes).toEqual([]);
});

test('a stalled run that failed may be requeued', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:running'], comments: FAILED });
  await call({ kind: 'issue', action: 'requeue' });
  expect(writes).toHaveLength(2);
});

test('the note is posted first under a fixed line, markers stripped, secrets redacted', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked'] });
  await call({ kind: 'issue', action: 'requeue', note: 'retry <!-- taskcell-revision-cap --> now ghp_abcdefghijklmnopqrstuvwxyz0123456789' });
  const comment = writes[0]!;
  expect(comment.slice(0, 5)).toEqual(['issue', 'comment', '7', '--repo', 'allowed/repo']);
  const body = comment[comment.indexOf('--body') + 1]!;
  expect(body.split('\n')[0]).toBe('Requested from the hub by token: queue again.');
  expect(body).toContain('retry');
  expect(body).not.toContain('taskcell-revision-cap');
  expect(body).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  expect(writes.at(-1)![1]).toBe('edit');
});

test('a PR note goes to the PR', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:needs-human-review'] });
  await call({ kind: 'pr', action: 'rereview', note: 'please' });
  expect(writes[0]!.slice(0, 2)).toEqual(['pr', 'comment']);
});

test('a note over 4000 characters is refused', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked'] });
  await expect(call({ kind: 'issue', action: 'requeue', note: 'x'.repeat(4001) })).rejects.toThrow('4000');
  expect(writes).toEqual([]);
});

test('a failed comment changes no label', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked'], failComment: true });
  await expect(call({ kind: 'issue', action: 'requeue', note: 'hi' })).rejects.toThrow('post the note');
  expect(writes).toEqual([]);
});

test('a failed label change after the comment names the step', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked'], failEdit: true });
  await expect(call({ kind: 'issue', action: 'requeue', note: 'hi' })).rejects.toThrow('change the labels and add the trigger (the note was posted)');
  expect(writes[0]![1]).toBe('comment');
});

test('refuses a non-GitHub project and a repo outside the allowlist', async () => {
  const repo = await tmpRepo();
  const { gh } = fakeGh({});
  const { ctx } = await makeCtx(repo, { gh });
  await expect(dispatchRpc(ctx, 'unstick_item', { repoPath: repo, id: ID, kind: 'issue', action: 'close' })).rejects.toThrow('no GitHub remote');
  const other = await tmpGitRepo('https://github.com/other/repo.git');
  await expect(dispatchRpc(ctx, 'unstick_item', { repoPath: other, id: 'other/repo#7', kind: 'issue', action: 'close' })).rejects.toThrow();
});

test('an id naming another repo is refused', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked'] });
  await expect(call({ id: 'evil/repo#7', kind: 'issue', action: 'close' })).rejects.toThrow();
  expect(writes).toEqual([]);
});
