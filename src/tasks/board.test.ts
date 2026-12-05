import { describe, expect, it, test } from 'vitest';
import { columnFor, isTriggerLabel, mintBoardId, resolveTaskRef, taskRefKey, toBoardTask } from './board.js';
import { boardFilterFor, BOARD_FETCH_CAP, fetchTaskSpec, listBoardTasks, readBoardConfig } from './board-list.js';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task, TaskFetcher } from './fetcher.js';

// ── columnFor: the tasks.rs test table, ported verbatim (S9 spec §2.6 / AC 1) ──────────────────
describe('columnFor (Rust table 1:1)', () => {
  it.each([
    ['taskcell:running', 'running'],
    ['taskcell:needs-human-review', 'review'],
    ['taskcell::verify-failed', 'verify-failed'],
    ['taskcell::secret-blocked', 'verify-failed'],
    ['taskcell:speccing', 'claimed'],
    ['Speccing', 'claimed'],
    ['Done', 'done'],
    ['closed', 'done'],
    ['In Progress', 'claimed'],
    ['Todo', 'queued'],
    // A terminal state wins over a stale active label.
    ['taskcell:running closed', 'done'],
    // A generic dependency-`blocked` label is NOT a verify failure.
    ['blocked', 'queued'],
    // Whole-token matching: adjacent vocabulary must NOT collide with a keyword substring.
    ['incomplete', 'queued'],
    ['preview', 'queued'],
    ['inspection', 'queued'],
    ['In Review', 'review'],
    ['taskcell::reviewing', 'review'],
    ['taskcell::reviewed', 'review'],
    ['completed', 'done'],
    // Trigger labels are a human request, not a claim (S10 / waiting feature).
    ['ready for spec', 'queued'],
    ['ready for agent', 'queued'],
    ['ready for spec taskcell:running', 'running'],
    ['ready for spec closed', 'done'],
    ['ready for speccing', 'claimed'],
    ['ready for spec review', 'review'],
  ])('%s → %s', (text, column) => {
    expect(columnFor(text)).toBe(column);
  });
});

// ── isTriggerLabel: the shared predicate behind columnFor's strip and toBoardTask's waiting flag ─
describe('isTriggerLabel', () => {
  it.each([
    ['ready for agent', true],
    ['Ready For Spec', true],
    ['ready-for-spec', true],
    ['taskcell:speccing', false],
    ['ready for speccing', false],
    ['', false],
  ])('%s → %s', (label, expected) => {
    expect(isTriggerLabel(label)).toBe(expected);
    // called twice on the same input — catches a /g-with-.test() lastIndex regression
    expect(isTriggerLabel(label)).toBe(expected);
  });
});

// ── toBoardTask waiting flag: label-sourced, present only for trigger-labelled + queued ─────────
describe('toBoardTask target branch', () => {
  const base: Task = { id: 'x', title: 'T', description: '', labels: [], children: [], comments: [] };
  it('shows the card\'s taskcell:base= label', () => {
    expect(toBoardTask('github', { ...base, ref: '1', state: 'open', labels: ['taskcell:base=uat'] }).baseBranch).toBe('uat');
  });
  it('carries the tracker labels, minus Taskcell routing labels', () => {
    const t = toBoardTask('github', { ...base, ref: '1', state: 'open', labels: ['bug', 'ready for agent', 'taskcell:running', 'taskcell:base=uat'] });
    expect(t.labels).toEqual(['bug']);
    expect(toBoardTask('github', { ...base, ref: '1', state: 'open', labels: ['taskcell:running'] }).labels).toBeUndefined();
  });
  it('shows none for conflicting labels (the run refuses them)', () => {
    expect(toBoardTask('github', { ...base, ref: '1', state: 'open', labels: ['taskcell:base=dev', 'taskcell:base=uat'] }).baseBranch).toBeUndefined();
  });
  it('keeps the base label out of the column and the state chip', () => {
    const t = toBoardTask('github', { ...base, ref: '1', state: 'open', labels: ['taskcell:base=review/done', 'bug'] });
    expect(t.column).toBe('queued');
    expect(t.state).toBe('bug');
    expect(toBoardTask('github', { ...base, ref: '1', state: 'open', labels: ['taskcell:base=dev'] }).state).toBe('open');
  });
  it('shows none when the card names none', () => {
    expect(toBoardTask('github', { ...base, ref: '1', state: 'open' }).baseBranch).toBeUndefined();
  });
});

describe('toBoardTask waiting flag', () => {
  const base: Task = { id: 'x', title: 'T', description: '', labels: [], children: [], comments: [] };

  it('a trigger-labelled queued task is waiting', () => {
    const t = toBoardTask('github', { ...base, ref: '904', state: 'open', labels: ['ready for spec'] });
    expect(t).toEqual({ id: 'gh-904', title: 'T', column: 'queued', state: 'ready for spec', source: 'github', waiting: true, factoryLabels: ['ready for spec'] });
  });

  it('an unlabelled open issue has no waiting property', () => {
    const t = toBoardTask('github', { ...base, ref: '905', state: 'open' });
    expect(t).toEqual({ id: 'gh-905', title: 'T', column: 'queued', state: 'open', source: 'github' });
    expect('waiting' in t).toBe(false);
  });

  it('a trigger-labelled task that is also running is not waiting', () => {
    const t = toBoardTask('github', { ...base, ref: '906', state: 'open', labels: ['ready for spec', 'taskcell:running'] });
    expect(t.column).toBe('running');
    expect('waiting' in t).toBe(false);
  });
});

// ── mint + resolve round-trip, incl. the run-record sanitized form (spec §2.4) ──────────────────
describe('mintBoardId / resolveTaskRef', () => {
  it.each([
    ['github', '904', 'gh-904'],
    ['gitlab', '42', 'gl-42'],
    ['linear', 'DEV-639', 'linear-dev-639'],
  ] as const)('%s %s mints %s and resolves back', (source, ref, id) => {
    expect(mintBoardId(source, ref)).toBe(id);
    expect(resolveTaskRef(id)).toEqual({ source, reference: ref });
  });

  it('refuses a paused pull request card id: it is not an issue', () => {
    expect(resolveTaskRef('gh-pr-12')).toBeUndefined();
    expect(resolveTaskRef('GH-PR-12')).toBeUndefined();
    expect(resolveTaskRef('gh-pr-tools-12')).toEqual({ source: 'github', reference: '12' });
  });

  it('resolves RUN-RECORD ids (sanitized full slug) via trailing-number semantics — RunDetail depends on it', () => {
    expect(resolveTaskRef('gh-owner-repo-904')).toEqual({ source: 'github', reference: '904' });
    expect(resolveTaskRef('gl-group-proj-5')).toEqual({ source: 'gitlab', reference: '5' });
  });

  it('unrecognized forms are undefined (taskid.rs table)', () => {
    expect(resolveTaskRef('owner/repo#weird')).toBeUndefined();
    expect(resolveTaskRef('spec-gh-211')).toBeUndefined();
    expect(resolveTaskRef('linear-')).toBeUndefined();
    expect(resolveTaskRef('gh-')).toBeUndefined();
  });
});

// ── chip rule per provider (spec §2.6 — the labels-present Linear case the old table missed) ────
describe('toBoardTask chips', () => {
  const base: Task = { id: 'x', title: 'T', description: '', labels: [], children: [], comments: [] };

  it('github/gitlab: first label else provider state', () => {
    expect(toBoardTask('github', { ...base, ref: '904', state: 'open', labels: ['taskcell:running'] }).state).toBe('taskcell:running');
    expect(toBoardTask('github', { ...base, ref: '904', state: 'open' }).state).toBe('open');
    expect(toBoardTask('gitlab', { ...base, ref: '5', state: 'opened', labels: ['taskcell::verify-failed'] })).toMatchObject({
      id: 'gl-5',
      column: 'verify-failed',
      state: 'taskcell::verify-failed',
    });
  });

  it('linear: ALWAYS the workflow state, even with labels present (the chip the ported table missed)', () => {
    const t = toBoardTask('linear', { ...base, ref: 'DEV-700', state: 'In Progress', labels: ['taskcell::verify-failed'] });
    expect(t.state).toBe('In Progress'); // chip = workflow state
    expect(t.column).toBe('verify-failed'); // column = label overrides state
  });

  it('linear id mints from the identifier, lowercased, resolving back (tasks.rs linear_task test)', () => {
    const t = toBoardTask('linear', { ...base, ref: 'DEV-639', state: 'In Progress' });
    expect(t.id).toBe('linear-dev-639');
    expect(resolveTaskRef(t.id)).toEqual({ source: 'linear', reference: 'DEV-639' });
    expect(t.column).toBe('claimed');
  });
});

// ── the board filter: state per source (spec §2.2 — Linear 'all' would silently empty the board) ─
describe('boardFilterFor', () => {
  it("github/gitlab get state:'all' (Done fills from closed — the glab parity change)", () => {
    expect(boardFilterFor('github')).toEqual({ state: 'all', limit: BOARD_FETCH_CAP });
    expect(boardFilterFor('gitlab', 'vanguard')).toEqual({ state: 'all', limit: BOARD_FETCH_CAP, labels: ['vanguard'] });
  });

  it('linear gets NO state filter — a workflow-state-TYPE eq of "all" matches nothing', () => {
    const filter = boardFilterFor('linear');
    expect('state' in filter).toBe(false);
    expect(filter.limit).toBe(BOARD_FETCH_CAP);
  });
});

// ── listBoardTasks over an injected fetcher ─────────────────────────────────────────────────────
describe('listBoardTasks', () => {
  async function repoWith(config: unknown): Promise<string> {
    const repo = await mkdtemp(join(tmpdir(), 'vg-board-'));
    await mkdir(join(repo, '.vanguard'), { recursive: true });
    await writeFile(join(repo, '.vanguard', 'app.json'), JSON.stringify(config));
    return repo;
  }
  const fake = (tasks: Task[]): TaskFetcher => ({
    fetch: async () => tasks[0]!,
    list: async () => tasks,
  });

  it('no source → the actionable Settings prompt (never a github default)', async () => {
    const repo = await repoWith({});
    await expect(listBoardTasks(repo)).rejects.toThrow(/Set a Task Source in Settings/);
  });

  it('a task source the board does not read is named, not re-prompted for', async () => {
    const repo = await repoWith({ taskSource: 'hub' });
    await expect(listBoardTasks(repo)).rejects.toThrow(/task source \(Hub board\) is not listed on this board/);
  });

  it('taskSource wins over a stale legacy source', async () => {
    const repo = await repoWith({ taskSource: 'linear', source: 'github', team: 'DEV' });
    let used: string | undefined;
    await listBoardTasks(repo, async (source) => {
      used = source;
      return fake([]);
    });
    expect(used).toBe('linear');
  });

  it('maps fetched tasks through toBoardTask and reports capped at the fetch cap', async () => {
    const repo = await repoWith({ source: 'github' });
    const tasks: Task[] = Array.from({ length: BOARD_FETCH_CAP }, (_, i) => ({
      id: `o/r#${i}`, title: `t${i}`, description: '', labels: [], children: [], comments: [], ref: String(i), state: 'open',
    }));
    const { tasks: board, capped } = await listBoardTasks(repo, async () => fake(tasks));
    expect(board).toHaveLength(BOARD_FETCH_CAP);
    expect(board[3]).toEqual({ id: 'gh-3', title: 't3', column: 'queued', state: 'open', source: 'github' });
    expect(capped).toBe(true);
  });

  it('under the cap is not capped', async () => {
    const repo = await repoWith({ source: 'linear', team: 'DEV' });
    const one: Task = { id: 'DEV-1', title: 'a', description: '', labels: [], children: [], comments: [], ref: 'DEV-1', state: 'Todo' };
    const { capped, tasks } = await listBoardTasks(repo, async () => fake([one]));
    expect(capped).toBe(false);
    expect(tasks[0]).toEqual({ id: 'linear-dev-1', title: 'a', column: 'queued', state: 'Todo', source: 'linear' });
  });
});

describe('readBoardConfig', () => {
  it('missing file / unreadable JSON / non-object ⇒ {} (passive read, desktop parity)', async () => {
    const bare = await mkdtemp(join(tmpdir(), 'vg-none-'));
    expect(await readBoardConfig(bare)).toEqual({});
    const repo = await mkdtemp(join(tmpdir(), 'vg-bad-'));
    await mkdir(join(repo, '.vanguard'), { recursive: true });
    await writeFile(join(repo, '.vanguard', 'app.json'), '{not json');
    expect(await readBoardConfig(repo)).toEqual({});
  });
});

// review #346 obs 1: the flag-smuggling guard is the one argv-safety check here — pin it.
describe('fetchTaskSpec guards (no exec reaches a bad id)', () => {
  it('rejects a flag-shaped Linear id before any CLI spawn (linear--version → -VERSION)', async () => {
    await expect(fetchTaskSpec('/nonexistent', 'linear--version')).rejects.toThrow(/Invalid Linear id/);
  });

  it('rejects a hyphen-less Linear reference (not an identifier shape)', async () => {
    await expect(fetchTaskSpec('/nonexistent', 'linear-devonly')).rejects.toThrow(/Invalid Linear id/);
  });

  it('rejects an unresolvable id with the prefix guidance', async () => {
    await expect(fetchTaskSpec('/nonexistent', 'owner/repo#weird')).rejects.toThrow(/Recognized prefixes/);
  });
});

// review #346 r2: detection-failure errors must never echo an embedded credential.
describe('remote redaction in board errors', () => {
  it('a PAT-bearing https origin never reaches the error message', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'vg-remote-'));
    const { execa } = await import('execa');
    await execa('git', ['init', '-q'], { cwd: repo });
    await execa('git', ['remote', 'add', 'origin', 'https://oauth2:glpat-SECRET123@gitlab.example/group/proj.git'], { cwd: repo });
    await mkdir(join(repo, '.vanguard'), { recursive: true });
    await writeFile(join(repo, '.vanguard', 'app.json'), JSON.stringify({ source: 'github' }));
    const err = await listBoardTasks(repo).catch((e: Error) => e.message);
    expect(err).toContain('could not detect a github.com repo');
    expect(err).not.toContain('glpat-SECRET123');
  });
});

// review #346 r3 obs 2: gh/glab failures must be board-visible (Linear already was).
describe('board-visible errors', () => {
  it('a raw fetcher failure surfaces its first line as a TaskcellError (bad-request downstream)', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'vg-autherr-'));
    await mkdir(join(repo, '.vanguard'), { recursive: true });
    await writeFile(join(repo, '.vanguard', 'app.json'), JSON.stringify({ source: 'github' }));
    const failing: TaskFetcher = {
      fetch: async () => { throw new Error('To get started with GitHub CLI, please run: gh auth login\nlong tail'); },
      list: async () => { throw new Error('To get started with GitHub CLI, please run: gh auth login\nlong tail'); },
    };
    const { TaskcellError } = await import('../core/errors.js');
    const err = await listBoardTasks(repo, async () => failing).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TaskcellError);
    expect((err as Error).message).toBe('To get started with GitHub CLI, please run: gh auth login');
  });
});

/**
 * T19: taskRefKey table — a board id and a run-record taskId fold to ONE key (`gh-904`,
 * `linear-dev-639`); unresolvable input is returned lowercased. The table is the same one
 * apps/desktop/src/features/board/taskref.test.ts asserts for the desktop mirror, so core and the
 * renderer can never silently drift apart.
 */
const TASK_REF_KEY_TABLE: ReadonlyArray<readonly [string, string]> = [
  ['gh-904', 'gh-904'],
  ['gh-owner-repo-904', 'gh-904'],
  ['gl-42', 'gl-42'],
  ['gl-group-proj-42', 'gl-42'],
  ['linear-dev-639', 'linear-dev-639'],
  ['LINEAR-DEV-639', 'linear-dev-639'],
  ['Unknown', 'unknown'],
];

describe('taskRefKey (T19)', () => {
  it('T19: folds board ids and run-record taskIds to one key per the desktop mirror table', () => {
    for (const [id, expected] of TASK_REF_KEY_TABLE) {
      expect(taskRefKey(id)).toBe(expected);
    }
  });

  it('T19: a board id matches the run-record taskId minted for the same issue', () => {
    expect(taskRefKey('gh-904')).toBe(taskRefKey('gh-owner-repo-904'));
    expect(taskRefKey('gl-42')).toBe(taskRefKey('gl-group-proj-42'));
    expect(taskRefKey('linear-dev-639')).toBe(taskRefKey('LINEAR-DEV-639'));
  });

  it('T19: unresolvable input is returned lowercased, never thrown', () => {
    expect(taskRefKey('Unknown')).toBe('unknown');
    expect(taskRefKey('gh-')).toBe('gh-');
  });
});

// ── toBoardTask url: the tracker's own address, per source ──────────────────────────────────────
describe('toBoardTask url', () => {
  const base: Task = { id: 'x', title: 'T', description: '', labels: [], children: [], comments: [], state: 'open' };

  it.each([
    ['github', 'gh-1', 'https://github.com/o/r/issues/1'],
    ['gitlab', 'gl-1', 'https://gitlab.com/g/p/-/issues/1'],
    ['linear', 'linear-dev-1', 'https://linear.app/x/issue/DEV-1'],
  ] as const)('%s card carries its issue address and source', (source, id, url) => {
    const ref = source === 'linear' ? 'DEV-1' : '1';
    const t = toBoardTask(source, { ...base, ref, url });
    expect(t).toMatchObject({ id, source, url });
  });

  it('has no url when the tracker returned none or a non-https one', () => {
    expect('url' in toBoardTask('github', { ...base, ref: '1' })).toBe(false);
    expect('url' in toBoardTask('github', { ...base, ref: '1', url: 'javascript:alert(1)' })).toBe(false);
  });
});

describe('toBoardTask paused', () => {
  const base = { id: 'o/r#1', title: 't', description: '', children: [], comments: [], ref: '1', state: 'open' };
  test.each(['taskcell:rate-limited', 'vanguard:rate-limited'])('%s marks a github card paused by a provider limit', (label) => {
    expect(toBoardTask('github', { ...base, labels: [label] }).paused).toEqual({ reason: 'provider-limit' });
  });
  test('no label, or a closed card, is not paused', () => {
    expect(toBoardTask('github', { ...base, labels: ['bug'] }).paused).toBeUndefined();
    expect(toBoardTask('github', { ...base, state: 'closed', labels: ['taskcell:rate-limited'] }).paused).toBeUndefined();
  });
});

test('toBoardTask lists the factory lifecycle labels apart from the team tags', () => {
  const card = toBoardTask('gitlab', { id: '2', ref: '2', title: 't', labels: ['taskcell::running', 'frontend', 'needs info', 'ready for agent'], state: 'opened', description: '' } as unknown as Parameters<typeof toBoardTask>[1]);
  expect(card.factoryLabels).toEqual(['taskcell::running', 'needs info', 'ready for agent']);
  expect(card.labels).toEqual(['frontend', 'needs info']);
});

describe('Jira board ids', () => {
  it('mints jira-<key> and resolves it back to the issue key, like the Jira runner task id', () => {
    expect(mintBoardId('jira', 'ENG-7')).toBe('jira-eng-7');
    expect(resolveTaskRef('jira-eng-7')).toEqual({ source: 'jira', reference: 'ENG-7' });
    expect(resolveTaskRef('jira-')).toBeUndefined();
    expect(boardFilterFor('jira', 'x')).toEqual({ limit: BOARD_FETCH_CAP, labels: ['x'] });
  });
});
