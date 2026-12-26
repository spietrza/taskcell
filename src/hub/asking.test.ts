import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { answerCard, askingCards, cachedNeedsYou, forgetBoardWaiting, runsInCi } from './asking.js';
import { listHubBoard } from './hub-board.js';
import { createHubTask, editHubTask, listHubTasks, type HubTaskOwner } from './hub-tasks.js';
import { OWNER } from './test-kit.js';
import { hubGateStore } from '../runners/stage-gate-stores.js';
import { openGate, taskHash } from '../runners/stage-gate.js';

// The factory record lives in the user's hub dir: its state is stubbed per test (default: no factory).
const factory = vi.hoisted(() => ({ state: 'none' }));
vi.mock('./factory-checklist.js', async (orig) => ({ ...(await orig<object>()), factoryState: async () => ({ state: factory.state, steps: [] }) }));

vi.mock('./hub-tasks.js', async (orig) => {
  const actual = await orig<typeof import('./hub-tasks.js')>();
  return { ...actual, editHubTask: vi.fn(actual.editHubTask), listHubTasks: vi.fn(actual.listHubTasks) };
});

const owner: HubTaskOwner = { actor: { login: 'token', admin: true }, caller: OWNER };
let cfg: string;
let repo: string;
beforeEach(async () => {
  cfg = await mkdtemp(join(tmpdir(), 'asking-cfg-'));
  repo = await mkdtemp(join(tmpdir(), 'asking-repo-'));
});
afterEach(async () => {
  vi.useRealTimers();
  factory.state = 'none';
  await rm(cfg, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

const appConfig = (c: Record<string, unknown>): Promise<void> => mkdir(join(repo, '.taskcell'), { recursive: true }).then(() => writeFile(join(repo, '.taskcell', 'app.json'), JSON.stringify(c)));
async function record(taskId: string, extra: Record<string, unknown>): Promise<void> {
  await mkdir(join(repo, '.taskcell', 'runs', taskId), { recursive: true });
  await writeFile(
    join(repo, '.taskcell', 'runs', taskId, '2026-11-17T15-53-58-120Z-implementer.json'),
    JSON.stringify({ taskId, timestamp: '2026-11-17T15:53:58.120Z', stage: 'implementer', turns: 1, durationMs: 1, worktreePath: '', worktreePreserved: false, ...extra }),
  );
}
const asked = { completed: false, exitReason: 'incomplete', finalText: 'To finish, I still need: which config file?' };

test('a hub card whose run stopped to ask waits as a Question until it is answered; the answer goes into its body', async () => {
  await appConfig({ taskSource: 'hub' });
  const t = await createHubTask(cfg, repo, { title: 'Validate the config', body: 'AC', owner });
  await editHubTask(cfg, repo, t.id, (x) => { x.status = 'failed'; x.reason = 'asked'; x.result = 'branch b'; });
  await record(t.id, asked);
  expect(await askingCards(cfg, repo)).toEqual([
    expect.objectContaining({ id: 'hub-1', kind: 'card', number: 1, title: 'Validate the config', ask: 'question', lastComment: { author: 'agent', body: asked.finalText } }),
  ]);
  await answerCard({ configDir: cfg, repoPath: repo, id: 'hub-1', body: 'config.json at the root', owner });
  const [task] = await listHubTasks(cfg, repo);
  expect(task).toMatchObject({ status: 'todo', body: 'AC\n\n## Answer\nconfig.json at the root' });
  expect(task!.reason).toBeUndefined();
  expect(await askingCards(cfg, repo)).toEqual([]);
  await expect(answerCard({ configDir: cfg, repoPath: repo, id: 'hub-1', body: 'again', owner })).rejects.toThrow(/not waiting/);
});

test('an answer to a hub card that waits at a stage gate reaches the gate, so the next run resumes', async () => {
  await appConfig({ taskSource: 'hub' });
  const t = await createHubTask(cfg, repo, { title: 'Validate the config', body: 'AC', owner });
  await editHubTask(cfg, repo, t.id, (x) => { x.status = 'failed'; x.reason = 'gate'; });
  await record(t.id, { completed: true, exitReason: 'completed', finalText: 'the plan', asked: 'Approve?' });
  const store = hubGateStore(repo, t.id);
  await store.pause(t.id, { flow: 'f', stage: 'planner', kind: 'approve', hash: taskHash({ title: t.title, description: t.body }), outcomes: [], diff: '', answers: [] });
  await answerCard({ configDir: cfg, repoPath: repo, id: t.id, body: 'approve', owner });
  const [card] = await listHubTasks(cfg, repo);
  const asTask = { id: t.id, title: card!.title, description: card!.body, labels: [], children: [], comments: [] };
  expect(await openGate(store, t.id, asTask)).toMatchObject({ approved: true, answers: [{ stage: 'planner', text: 'approve' }] });
});

test('an answered gate question stays gone when the resumed run left no record (red base)', async () => {
  await appConfig({ taskSource: 'hub' });
  const t = await createHubTask(cfg, repo, { title: 'Validate the config', body: 'AC', owner });
  await editHubTask(cfg, repo, t.id, (x) => { x.status = 'failed'; x.reason = 'gate'; });
  await record(t.id, { completed: true, exitReason: 'completed', finalText: 'the plan', asked: 'Approve?' });
  await hubGateStore(repo, t.id).pause(t.id, { flow: 'f', stage: 'planner', kind: 'approve', hash: taskHash({ title: t.title, description: t.body }), outcomes: [], diff: '', answers: [] });
  expect(await askingCards(cfg, repo)).toHaveLength(1);
  await answerCard({ configDir: cfg, repoPath: repo, id: t.id, body: 'approve', owner });
  // The resumed run found a red base: the card failed, and the paused run is still the newest.
  await editHubTask(cfg, repo, t.id, (x) => { x.status = 'failed'; x.reason = 'base branch red'; });
  expect(await askingCards(cfg, repo)).toEqual([]);
  expect((await listHubBoard(cfg, repo)).tasks[0]).not.toHaveProperty('asked');
});

test('a run that finished, or a GitHub card whose run opened a PR, does not wait', async () => {
  await appConfig({ taskSource: 'github' });
  await record('gh-27', asked);
  await record('gh-28', { ...asked, prUrl: 'https://github.com/o/r/pull/3' });
  await record('gh-29', { completed: true, exitReason: 'completed', finalText: 'done' });
  expect((await askingCards(cfg, repo)).map((i) => [i.id, i.number, i.title])).toEqual([['gh-27', 27, 'Issue #27']]);
});

test('answering a GitHub card comments on the issue and puts the trigger label back', async () => {
  await appConfig({ taskSource: 'github' });
  await record('gh-27', asked);
  const calls: string[][] = [];
  const labels: string[] = [];
  const gh = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[1] === 'view') return JSON.stringify({ state: 'OPEN', labels: labels.map((name) => ({ name })) });
    if (args[1] === 'edit') labels.push(args.at(-1)!);
    return '';
  };
  await answerCard({ configDir: cfg, repoPath: repo, id: 'gh-27', body: 'use the default', owner, repoSlug: 'o/r', gh });
  expect(calls.filter((c) => c[1] !== 'view')[0]).toEqual(['issue', 'comment', '27', '--repo', 'o/r', '--body', 'use the default']);
  expect(calls.at(-1)).toEqual(['issue', 'edit', '27', '--repo', 'o/r', '--add-label', 'ready for agent']);
  // Answered: the trigger label is back, so the card leaves the list and a second answer is refused.
  expect(await askingCards(cfg, repo, { repoSlug: 'o/r', gh })).toEqual([]);
  await expect(answerCard({ configDir: cfg, repoPath: repo, id: 'gh-27', body: 'again', owner, repoSlug: 'o/r', gh })).rejects.toThrow(/not waiting/);
});

test('a GitHub card on a closed issue is neither listed nor answerable; one gh cannot read stays listed but is not answered', async () => {
  await appConfig({ taskSource: 'github' });
  await record('gh-27', asked);
  const closed = async (): Promise<string> => JSON.stringify({ state: 'CLOSED', labels: [] });
  expect(await askingCards(cfg, repo, { repoSlug: 'o/r', gh: closed })).toEqual([]);
  await expect(answerCard({ configDir: cfg, repoPath: repo, id: 'gh-27', body: 'x', owner, repoSlug: 'o/r', gh: closed })).rejects.toThrow(/not waiting/);
  const down = async (): Promise<string> => { throw new Error('offline'); };
  expect((await askingCards(cfg, repo, { repoSlug: 'o/r', gh: down })).map((i) => i.id)).toEqual(['gh-27']);
  await expect(answerCard({ configDir: cfg, repoPath: repo, id: 'gh-27', body: 'x', owner, repoSlug: 'o/r', gh: down })).rejects.toThrow(/not waiting/);
});

test('a hub card waits only while it is failed: a done card (accepted or not) never does', async () => {
  await appConfig({ taskSource: 'hub' });
  for (const title of ['A', 'B']) await createHubTask(cfg, repo, { title, body: '', owner });
  await editHubTask(cfg, repo, 'hub-1', (x) => { x.status = 'done'; });
  await editHubTask(cfg, repo, 'hub-2', (x) => { x.status = 'done'; x.accepted = true; });
  await record('hub-1', asked);
  await record('hub-2', asked);
  expect(await askingCards(cfg, repo)).toEqual([]);
});

/** A repository with a GitHub origin and a gh stub: one needs-info issue (`updatedAt` read live), its comments counted. */
async function githubRepo(): Promise<{ gh: (args: string[]) => Promise<string>; state: { updatedAt: string | undefined; lists: number; commentReads: number } }> {
  await execa('git', ['init', '-q'], { cwd: repo });
  await execa('git', ['remote', 'add', 'origin', 'https://github.com/o/r.git'], { cwd: repo });
  const state = { updatedAt: '2026-11-20T10:00:00Z' as string | undefined, lists: 0, commentReads: 0 };
  const gh = async (args: string[]): Promise<string> => {
    if (args[0] === 'api') return 'bot\n';
    if (args[0] === 'issue' && args[1] === 'list') {
      if (!args.includes('--label')) return '[]'; // the held-issues search
      state.lists += 1;
      const issue = { number: 7, title: 'Vague', url: 'https://github.com/o/r/issues/7', labels: [{ name: 'needs info' }], ...(state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}) };
      return JSON.stringify([issue]);
    }
    if (args[0] === 'pr' && args[1] === 'list') return '[]';
    if (args[1] === 'view' && args.at(-1) === 'state,labels') return JSON.stringify({ state: 'OPEN', labels: [] });
    if (args[1] === 'view') {
      state.commentReads += 1;
      return JSON.stringify({ comments: [{ author: { login: 'bot' }, body: `question at ${state.updatedAt}` }] });
    }
    return '';
  };
  return { gh, state };
}

test('a short read after a drop hands its comments to the next read; a changed updatedAt fetches them again', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { gh, state } = await githubRepo();
  forgetBoardWaiting(repo);
  await cachedNeedsYou(cfg, repo, gh);
  const first = await cachedNeedsYou(cfg, repo, gh, { remaining: 5 });
  expect(first.items[0]?.lastComment?.body).toBe('question at 2026-11-20T10:00:00Z');
  expect(state.commentReads).toBe(1);
  // The short read expired: the new read carries the comment over instead of fetching it again.
  vi.setSystemTime(Date.now() + 4_000);
  const second = await cachedNeedsYou(cfg, repo, gh, { remaining: 5 });
  expect(state.lists).toBe(2);
  expect(second.items[0]?.lastComment?.body).toBe('question at 2026-11-20T10:00:00Z');
  expect(state.commentReads).toBe(1);
  // The item moved on (a new updatedAt) after a drop: the short read's comment is not carried, it is read again.
  forgetBoardWaiting(repo);
  await cachedNeedsYou(cfg, repo, gh);
  await cachedNeedsYou(cfg, repo, gh, { remaining: 5 });
  expect(state.commentReads).toBe(2);
  vi.setSystemTime(Date.now() + 4_000);
  state.updatedAt = '2026-11-20T11:00:00Z';
  const third = await cachedNeedsYou(cfg, repo, gh, { remaining: 5 });
  expect(third.items[0]?.lastComment?.body).toBe('question at 2026-11-20T11:00:00Z');
  expect(state.commentReads).toBe(3);
});

test('an item without updatedAt keeps no comment between reads', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { gh, state } = await githubRepo();
  state.updatedAt = undefined;
  forgetBoardWaiting(repo);
  await cachedNeedsYou(cfg, repo, gh);
  await cachedNeedsYou(cfg, repo, gh, { remaining: 5 });
  vi.setSystemTime(Date.now() + 4_000);
  await cachedNeedsYou(cfg, repo, gh, { remaining: 5 });
  expect(state.commentReads).toBe(2);
});

test('a drop nobody read after for ten minutes is forgotten: the next read is a normal one', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { gh, state } = await githubRepo();
  forgetBoardWaiting(repo);
  vi.setSystemTime(Date.now() + 11 * 60_000);
  await cachedNeedsYou(cfg, repo, gh);
  vi.setSystemTime(Date.now() + 4_000);
  await cachedNeedsYou(cfg, repo, gh);
  expect(state.lists).toBe(1);
  // A fresh drop makes the next read a short one: it is read again after 3 s.
  forgetBoardWaiting(repo);
  await cachedNeedsYou(cfg, repo, gh);
  vi.setSystemTime(Date.now() + 4_000);
  await cachedNeedsYou(cfg, repo, gh);
  expect(state.lists).toBe(3);
});

test('a read with a failed soft search is incomplete and kept only for the failure TTL', async () => {
  const { gh, state } = await githubRepo();
  const failing: typeof gh = async (args) => {
    if (args[0] === 'pr' && args[1] === 'list' && args.join(' ').includes('secret-blocked')) throw new Error('search failed');
    return gh(args);
  };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    forgetBoardWaiting(repo);
    vi.setSystemTime(Date.now() + 11 * 60_000); // forget the drop, so the read is a normal one
    await cachedNeedsYou(cfg, repo, gh, undefined, false);
    forgetBoardWaiting(repo);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    const read = await cachedNeedsYou(cfg, repo, failing, undefined, false);
    expect(read.incomplete).toBe(true);
    expect(read.unchecked).toBeUndefined();
    expect(read.items.map((i) => i.id)).toEqual(['o/r#7']);
    const lists = state.lists;
    vi.setSystemTime(Date.now() + 5_000);
    const again = await cachedNeedsYou(cfg, repo, gh, undefined, false);
    expect(again.incomplete).toBe(true); // kept within the failure TTL
    expect(state.lists).toBe(lists);
    vi.setSystemTime(Date.now() + 11_000);
    expect((await cachedNeedsYou(cfg, repo, gh, undefined, false)).incomplete).toBeUndefined();
    expect(state.lists).toBe(lists + 1);
  } finally {
    warn.mockRestore();
  }
});

test('an incomplete read does not replace the last complete one a hard failure falls back to', async () => {
  const { gh } = await githubRepo();
  let mode: 'ok' | 'partial' | 'down' = 'ok';
  const held = { number: 8, title: 'Held', url: 'https://github.com/o/r/issues/8', labels: [{ name: 'taskcell:secret-blocked' }], updatedAt: '2026-11-20T10:00:00Z' };
  const flaky: typeof gh = async (args) => {
    const secret = args[0] === 'issue' && args[1] === 'list' && args.join(' ').includes('secret-blocked');
    if (secret && mode === 'partial') throw new Error('search failed');
    if (secret) return JSON.stringify([held]);
    if (mode === 'down' && args[0] === 'issue' && args[1] === 'list' && args.includes('--label')) throw new Error('down');
    return gh(args);
  };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    forgetBoardWaiting(repo);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect((await cachedNeedsYou(cfg, repo, flaky, undefined, false)).items.map((i) => i.id).sort()).toEqual(['o/r#7', 'o/r#8']);
    mode = 'partial';
    vi.setSystemTime(Date.now() + 61_000); // past the list TTL, well within the fallback's age limit
    expect((await cachedNeedsYou(cfg, repo, flaky, undefined, false)).items.map((i) => i.id)).toEqual(['o/r#7']);
    mode = 'down';
    vi.setSystemTime(Date.now() + 16_000); // past the failure TTL
    const down = await cachedNeedsYou(cfg, repo, flaky, undefined, false);
    expect(down.unchecked).toBe(true);
    expect(down.items.map((i) => i.id).sort()).toEqual(['o/r#7', 'o/r#8']);
  } finally {
    warn.mockRestore();
  }
});

test('withCards=false lists GitHub items only, not the run records asking', async () => {
  const { gh } = await githubRepo();
  await appConfig({ taskSource: 'github' });
  await record('gh-27', asked);
  forgetBoardWaiting(repo);
  expect((await cachedNeedsYou(cfg, repo, gh)).items.map((i) => i.id)).toEqual(['o/r#7', 'gh-27']);
  expect((await cachedNeedsYou(cfg, repo, gh, undefined, false)).items.map((i) => i.id)).toEqual(['o/r#7']);
});

test('an app.json holding JSON null still lists the GitHub items (read as the defaults)', async () => {
  const { gh } = await githubRepo();
  await mkdir(join(repo, '.taskcell'), { recursive: true });
  await writeFile(join(repo, '.taskcell', 'app.json'), 'null');
  forgetBoardWaiting(repo);
  const read = await cachedNeedsYou(cfg, repo, gh, undefined, false);
  expect(read.unchecked).toBeUndefined();
  expect(read.items.map((i) => i.id)).toEqual(['o/r#7']);
});

test('the CI stale threshold follows the effective run location, as the desktop reads it', async () => {
  expect(await runsInCi(cfg, repo)).toBe(true); // no config: GitHub Actions
  await appConfig({ taskSource: 'hub' });
  expect(await runsInCi(cfg, repo)).toBe(false); // a Hub-board project with no location runs on the local hub
  await appConfig({ taskSource: 'hub', runLocation: 'github-actions' });
  expect(await runsInCi(cfg, repo)).toBe(true);
  await appConfig({ taskSource: 'github', runLocation: 'watch' });
  expect(await runsInCi(cfg, repo)).toBe(false);
  await appConfig({ taskSource: 'github', runLocation: 'bogus' as never });
  expect(await runsInCi(cfg, repo)).toBe(true); // an unknown location is read as a missing one
  await appConfig({ taskSource: 'hub', runLocation: 'bogus' as never });
  expect(await runsInCi(cfg, repo)).toBe(false);
  await appConfig({ taskSource: 'github', runLocation: 'watch' });
  factory.state = 'ready';
  expect(await runsInCi(cfg, repo)).toBe(true); // a ready CI factory wins over a stored watch
  await appConfig({ taskSource: 'hub' });
  expect(await runsInCi(cfg, repo)).toBe(false); // a Hub board ignores the factory, as runsOn does
});

test('a card write that fails after the gate reply is stored leaves the question answerable and the gate resumable', async () => {
  await appConfig({ taskSource: 'hub' });
  const t = await createHubTask(cfg, repo, { title: 'Validate the config', body: 'AC', owner });
  await editHubTask(cfg, repo, t.id, (x) => { x.status = 'failed'; x.reason = 'gate'; });
  await record(t.id, { completed: true, exitReason: 'completed', finalText: 'the plan', asked: 'Approve?' });
  const store = hubGateStore(repo, t.id);
  const gate = { flow: 'f', stage: 'planner', kind: 'approve' as const, hash: taskHash({ title: t.title, description: t.body }), outcomes: [], diff: '', answers: [] };
  await store.pause(t.id, gate);
  vi.mocked(editHubTask).mockRejectedValueOnce(new Error('disk full'));
  await expect(answerCard({ configDir: cfg, repoPath: repo, id: t.id, body: 'approve', owner })).rejects.toThrow('disk full');
  expect(await store.read(t.id)).toEqual({ record: gate, replies: [] });
  expect(await askingCards(cfg, repo)).toHaveLength(1);
  await answerCard({ configDir: cfg, repoPath: repo, id: t.id, body: 'approve', owner });
  expect((await store.read(t.id))?.replies).toEqual(['approve']);
});

test('a card write that fails after the card was stored keeps the gate reply, so the next run resumes', async () => {
  await appConfig({ taskSource: 'hub' });
  const t = await createHubTask(cfg, repo, { title: 'Validate the config', body: 'AC', owner });
  await editHubTask(cfg, repo, t.id, (x) => { x.status = 'failed'; x.reason = 'gate'; });
  await record(t.id, { completed: true, exitReason: 'completed', finalText: 'the plan', asked: 'Approve?' });
  const store = hubGateStore(repo, t.id);
  await store.pause(t.id, { flow: 'f', stage: 'planner', kind: 'approve', hash: taskHash({ title: t.title, description: t.body }), outcomes: [], diff: '', answers: [] });
  const actual = await vi.importActual<typeof import('./hub-tasks.js')>('./hub-tasks.js');
  vi.mocked(editHubTask).mockImplementationOnce(async (...args) => {
    await actual.editHubTask(...args);
    throw new Error('journal removal failed');
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await answerCard({ configDir: cfg, repoPath: repo, id: t.id, body: 'approve', owner });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('journal removal failed'));
  } finally {
    warn.mockRestore();
  }
  const card = (await listHubTasks(cfg, repo))[0]!;
  expect(card.status).toBe('todo');
  expect(await openGate(store, t.id, { id: t.id, title: card.title, description: card.body } as Parameters<typeof openGate>[2])).toMatchObject({ approved: true });
});

test('a failed card write whose board cannot be re-read keeps the gate reply: the card may hold the answer', async () => {
  await appConfig({ taskSource: 'hub' });
  const t = await createHubTask(cfg, repo, { title: 'Validate the config', body: 'AC', owner });
  await editHubTask(cfg, repo, t.id, (x) => { x.status = 'failed'; x.reason = 'gate'; });
  await record(t.id, { completed: true, exitReason: 'completed', finalText: 'the plan', asked: 'Approve?' });
  const store = hubGateStore(repo, t.id);
  await store.pause(t.id, { flow: 'f', stage: 'planner', kind: 'approve', hash: taskHash({ title: t.title, description: t.body }), outcomes: [], diff: '', answers: [] });
  const actual = await vi.importActual<typeof import('./hub-tasks.js')>('./hub-tasks.js');
  vi.mocked(editHubTask).mockImplementationOnce(async (...args) => {
    await actual.editHubTask(...args);
    vi.mocked(listHubTasks).mockRejectedValueOnce(new Error('unreadable'));
    throw new Error('journal removal failed');
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await expect(answerCard({ configDir: cfg, repoPath: repo, id: t.id, body: 'approve', owner })).rejects.toThrow('journal removal failed');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gate reply is kept'));
  } finally {
    warn.mockRestore();
  }
  const card = (await listHubTasks(cfg, repo))[0]!;
  expect(await openGate(store, t.id, { id: t.id, title: card.title, description: card.body } as Parameters<typeof openGate>[2])).toMatchObject({ approved: true });
});

test.each(['{}', 'null', 'not json', '{"replies":3}', '{"replies":[null]}', '{"replies":["approve"]}', '{"record":{},"replies":["approve"]}'])('a gate file holding %s reads as unanswered, the board still loads and the card can be answered', async (content) => {
  await appConfig({ taskSource: 'hub' });
  const t = await createHubTask(cfg, repo, { title: 'Validate the config', body: 'AC', owner });
  await editHubTask(cfg, repo, t.id, (x) => { x.status = 'failed'; x.reason = 'gate'; });
  await record(t.id, { completed: true, exitReason: 'completed', finalText: 'the plan', asked: 'Approve?' });
  await mkdir(join(repo, '.taskcell', 'gates'), { recursive: true });
  await writeFile(join(repo, '.taskcell', 'gates', t.id + '.json'), content);
  expect((await listHubBoard(cfg, repo)).tasks[0]).toMatchObject({ asked: true });
  await answerCard({ configDir: cfg, repoPath: repo, id: t.id, body: 'approve', owner });
  expect((await listHubTasks(cfg, repo))[0]).toMatchObject({ status: 'todo', body: 'AC\n\n## Answer\napprove' });
});
