import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { MissingRepoError } from '../sidecar/sidecar.js';
import { aggregate, add, list, listAcrossProjects, loadPaths, remove, savePaths, type MarkDone } from './projects.js';

let cfg: string;
let repoRoot: string;

beforeEach(async () => {
  cfg = await mkdtemp(join(tmpdir(), 'vanguard-hub-projects-cfg-'));
  repoRoot = await mkdtemp(join(tmpdir(), 'vanguard-hub-projects-repo-'));
});

async function oneRunRepo(repo: string): Promise<void> {
  const dir = join(repo, '.taskcell', 'runs', 'task-1');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, '2026-07-06T19-12-02-123Z-implement.json'),
    JSON.stringify({
      taskId: 'task-1',
      completed: true,
      exitReason: 'completed',
      turns: 3,
      worktreePath: '/tmp/wt',
      worktreePreserved: false,
      finalText: 'ok',
      costUsd: 0.1,
      timestamp: '2026-07-06T19:12:02.123Z',
      stage: 'implement',
    }),
  );
}

describe('per-project platform', () => {
  it('reports taskSource and runLocation from app.json, ignoring unknown values', async () => {
    const repo = join(repoRoot, 'proj-platform');
    await mkdir(join(repo, '.taskcell'), { recursive: true });
    await writeFile(join(repo, '.taskcell', 'app.json'), JSON.stringify({ taskSource: 'linear', runLocation: 'watch' }));
    const p = await aggregate(repo);
    expect([p.taskSource, p.runLocation]).toEqual(['linear', 'watch']);

    await writeFile(join(repo, '.taskcell', 'app.json'), JSON.stringify({ taskSource: 'jira', runLocation: 'watch' }));
    expect((await aggregate(repo)).taskSource).toBe('jira');

    await writeFile(join(repo, '.taskcell', 'app.json'), JSON.stringify({ taskSource: 'trello', runLocation: 7 }));
    const bad = await aggregate(repo);
    expect(bad.taskSource).toBeUndefined();
    expect(bad.runLocation).toBeUndefined();
  });

  it('falls back to the legacy source for projects configured before taskSource', async () => {
    const repo = join(repoRoot, 'proj-legacy-source');
    await mkdir(join(repo, '.taskcell'), { recursive: true });
    await writeFile(join(repo, '.taskcell', 'app.json'), JSON.stringify({ source: 'gitlab' }));
    expect((await aggregate(repo)).taskSource).toBe('gitlab');

    await writeFile(join(repo, '.taskcell', 'app.json'), JSON.stringify({ taskSource: 'trello', source: 'linear' }));
    expect((await aggregate(repo)).taskSource).toBe('linear');
  });
});

describe('add/list/remove', () => {
  it('T-16 round-trips through the store file, de-duping and emptying out', async () => {
    const repo = join(repoRoot, 'proj-a');
    await oneRunRepo(repo);

    const afterAdd = await add(cfg, repo);
    expect(afterAdd.length).toBe(1);
    expect(afterAdd[0]?.runCount).toBe(1);

    // dedup: adding the same path again keeps a single entry
    const afterAddAgain = await add(cfg, repo);
    expect(afterAddAgain.length).toBe(1);

    const afterRemove = await remove(cfg, repo);
    expect(afterRemove).toEqual([]);
  });

  it('missing store lists empty', async () => {
    expect(await list(cfg)).toEqual([]);
  });
});

describe('corrupt store', () => {
  it('T-17 loadPaths and add throw on corrupt JSON and never wipe the original bytes', async () => {
    const storeFile = join(cfg, 'projects.json');
    await mkdir(cfg, { recursive: true });
    await writeFile(storeFile, '{ not valid json');

    await expect(loadPaths(cfg)).rejects.toThrow();
    await expect(add(cfg, '/some/repo')).rejects.toThrow();

    const raw = await readFile(storeFile, 'utf8');
    expect(raw).toBe('{ not valid json');
  });
});

describe('aggregate', () => {
  it('T-18 computes counts, cost, lastRun and 24h velocity with an injected now', async () => {
    const repo = join(repoRoot, 'proj-a');
    await oneRunRepo(repo);

    // ~48 minutes after the fixture run so the 24h velocity window is deterministic.
    const now = new Date('2026-07-06T20:00:00Z');
    const p = await aggregate(repo, now);

    expect(p.name).toBe('proj-a');
    expect(p.runCount).toBe(1);
    expect(p.taskCount).toBe(1);
    expect(Math.abs(p.totalCostUsd - 0.1)).toBeLessThan(1e-9);
    expect(p.failedCount).toBe(0);
    expect(p.lastRun).toBe('2026-07-06T19:12:02.123Z');
    expect(p.runningCount).toBe(0);
    expect(p.runsLast24h).toBe(1);
  });

  it('T-19 busts the per-repo summary cache on a fingerprint shift and never caches a miss', async () => {
    const repo = join(repoRoot, 'proj-cache');

    // Cache MISS path: no .taskcell/runs directory at all yet — must not get pinned at 0.
    const empty = await aggregate(repo);
    expect(empty.runCount).toBe(0);

    await oneRunRepo(repo);
    const afterFirstRun = await aggregate(repo);
    expect(afterFirstRun.runCount).toBe(1);

    // A second run under a new task dir must shift the fingerprint and bust the cache.
    const dir2 = join(repo, '.taskcell', 'runs', 'task-2');
    await mkdir(dir2, { recursive: true });
    await writeFile(
      join(dir2, '2026-07-06T20-00-00-000Z-implement.json'),
      JSON.stringify({
        taskId: 'task-2',
        completed: true,
        exitReason: 'completed',
        turns: 1,
        worktreePath: '/tmp/wt',
        worktreePreserved: false,
        finalText: 'ok',
        costUsd: 0.2,
        timestamp: '2026-07-06T20:00:00.000Z',
        stage: 'implement',
      }),
    );
    const afterSecondRun = await aggregate(repo);
    expect(afterSecondRun.runCount).toBe(2);
  });

  it('does not count a provider-limit stop as a failed project run', async () => {
    const repo = join(repoRoot, 'proj-provider-limit');
    const dir = join(repo, '.taskcell', 'runs', 'task-1');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '2026-07-06T19-12-02-123Z-implement.json'), JSON.stringify({
      taskId: 'task-1', completed: false, exitReason: 'error', turns: 0, worktreePath: '/tmp/wt',
      worktreePreserved: true, finalText: 'provider stopped', stoppedBy: 'provider-limit',
      timestamp: '2026-07-06T19:12:02.123Z', stage: 'implement',
    }));
    expect(await aggregate(repo)).toMatchObject({ runCount: 1, failedCount: 0 });
  });

  it('counts a run whose agent stopped to ask apart, never as failed', async () => {
    const repo = join(repoRoot, 'proj-asked');
    const dir = join(repo, '.taskcell', 'runs', 'hub-4');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '2026-07-06T19-12-02-123Z-implementer.json'), JSON.stringify({
      taskId: 'hub-4', completed: false, exitReason: 'incomplete', turns: 3, worktreePath: '/tmp/wt',
      worktreePreserved: true, finalText: 'Which file?', timestamp: '2026-07-06T19:12:02.123Z', stage: 'implementer',
    }));
    expect(await aggregate(repo)).toMatchObject({ runCount: 1, failedCount: 0, askedCount: 1 });
    // Its card is done: nothing waits on an answer.
    const done: MarkDone = async (_repo, runs) => runs.map((r) => ({ ...r, cardDone: true as const }));
    expect((await aggregate(repo, new Date(), done)).askedCount).toBeUndefined();
    // A newer run of the same card answered it.
    await writeFile(join(dir, '2026-07-07T10-00-00-000Z-implementer.json'), JSON.stringify({
      taskId: 'hub-4', completed: true, exitReason: 'completed', turns: 3, worktreePath: '/tmp/wt',
      worktreePreserved: false, finalText: 'done', timestamp: '2026-07-07T10:00:00.000Z', stage: 'implementer',
    }));
    expect((await aggregate(repo)).askedCount).toBeUndefined();
  });
});

describe('listAcrossProjects', () => {
  it('marks a missing project folder as missing-repo', async () => {
    await savePaths(cfg, ['/r/gone']);
    const out = await listAcrossProjects(cfg, async (p) => p, async () => {
      throw new MissingRepoError('repoPath does not exist: /r/gone');
    });
    expect(out.failures).toEqual([{ repoPath: '/r/gone', repoName: 'gone', error: 'repoPath does not exist: /r/gone', kind: 'missing-repo' }]);
  });

  it('stamps items with their repository and names a failing one', async () => {
    await savePaths(cfg, ['/r/one', '/r/bad', '/r/two']);
    const out = await listAcrossProjects(
      cfg,
      async (p) => p,
      async (p) => {
        if (p === '/r/bad') throw new Error('boom');
        return [{ id: p }];
      },
    );
    expect(out.items).toEqual([
      { id: '/r/one', repoPath: '/r/one', repoName: 'one' },
      { id: '/r/two', repoPath: '/r/two', repoName: 'two' },
    ]);
    expect(out.failures).toEqual([{ repoPath: '/r/bad', repoName: 'bad', error: 'boom' }]);
  });
});

describe('add/remove under concurrency', () => {
  it('keeps every concurrent add and leaves no tmp file', async () => {
    const paths = Array.from({ length: 20 }, (_, i) => `/p${i}`);
    await Promise.all(paths.map((p) => add(cfg, p)));
    expect((await loadPaths(cfg)).sort()).toEqual([...paths].sort());
    await Promise.all(paths.slice(0, 10).map((p) => remove(cfg, p)));
    expect((await loadPaths(cfg)).sort()).toEqual(paths.slice(10).sort());
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(cfg)).toEqual(['projects.json']);
  });
});
