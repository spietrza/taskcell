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
  openPrs?: { number: number; headRefName: string; body?: string }[];
  comments?: { author: { login: string }; body: string; createdAt: string }[];
  failComment?: boolean;
  failEdit?: boolean;
}

const OLD = '2020-01-01T00:00:00Z';

function fakeGh(it: Item): { gh: GhRunner; writes: string[][] } {
  const writes: string[][] = [];
  const gh: GhRunner = async (args) => {
    const a = args.join(' ');
    if (args[0] === 'label' && args[1] === 'list') return JSON.stringify((it.repoLabels ?? ['ready for taskcell review', 'needs revision', 'ready for agent']).map((name) => ({ name })));
    if (args[0] === 'api' && a.includes('/pulls')) return (it.openPrs ?? []).map((p) => JSON.stringify([p.number, p.headRefName, p.body ?? ''])).join('\n');
    if (args[0] === 'api') return 'hub-user';
    if (args[1] === 'view' && a.includes('comments')) return JSON.stringify({ comments: it.comments ?? [], reviews: [] });
    if (args[1] === 'view') return JSON.stringify({ state: it.state ?? 'OPEN', labels: (it.labels ?? []).map((name) => ({ name })), updatedAt: it.updatedAt ?? OLD, headRefName: it.headRefName ?? 'chore/taskcell-42-x', isCrossRepository: it.isCrossRepository ?? false });
    if (args[0] === 'run') return '[]';
    if (args[1] === 'comment' && it.failComment) throw new Error('comment boom');
    if (args[1] === 'edit' && it.failEdit && a.includes('--add-label')) { writes.push(args); throw new Error('edit boom'); }
    if (['comment', 'edit', 'close'].includes(args[1] ?? '') || (args[0] === 'label' && args[1] === 'create')) writes.push(args);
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

test.each([
  ['closing it', [{ number: 9, headRefName: 'feature/x', body: 'Closes #7' }]],
  ['a same-repo reference', [{ number: 9, headRefName: 'feature/x', body: 'fixes allowed/repo#7' }]],
  ['a factory branch for it', [{ number: 9, headRefName: 'chore/taskcell-gh-7-abcd1234' }]],
])('requeue is refused when an open PR exists (%s), naming it', async (_n, openPrs) => {
  const { writes, call } = await setup({ labels: ['taskcell:secret-blocked'], openPrs });
  await expect(call({ kind: 'issue', action: 'requeue', note: 'hi' })).rejects.toThrow('#9');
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

test('rereview: clears a stale reviewing claim and human-review, re-adds the trigger', async () => {
  const { writes, call } = await setup({ labels: ['taskcell:reviewing', 'taskcell:reviewed', 'ready for taskcell review', 'taskcell:needs-human-review'] });
  await call({ kind: 'pr', action: 'rereview' });
  expect(writes).toEqual([
    ['pr', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'ready for taskcell review'],
    ['pr', 'edit', '7', '--repo', 'allowed/repo', '--remove-label', 'taskcell:reviewing', '--remove-label', 'taskcell:reviewed', '--remove-label', 'taskcell:needs-human-review', '--add-label', 'ready for taskcell review'],
  ]);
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
