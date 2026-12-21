import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runsRoot } from '../core/run-store.js';
import { specComment, holdMessage, commentAndRevert, failureOrCapComment, triageAgentRun } from './watch-shared.js';
import * as watch from './watch.js';
import * as linear from './linear.js';
import * as github from './github.js';
import * as gitlab from './gitlab.js';
import type { Task } from '../tasks/fetcher.js';

describe('watch-shared', () => {
  it('wraps a spec in the tagged comment, white-label drops the heading', () => {
    expect(specComment('x')).toMatch(/^Taskcell tech spec:\n\n<[a-z_]+>\nx\n<\/[a-z_]+>$/);
    expect(specComment('x', { whiteLabel: true })).toMatch(/^Tech spec:/);
  });

  it('holdMessage names the claim note and the resume step', () => {
    expect(holdMessage('Kept.', 'move it back')).toContain('Kept. To retry once the secret is out of the change, move it back.');
  });

  it('commentAndRevert runs both, and tolerates no revert', async () => {
    const a = vi.fn(async () => undefined);
    const b = vi.fn(async () => undefined);
    await commentAndRevert(a(), b());
    await commentAndRevert(a());
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('failureOrCapComment formats a plain failure', () => {
    expect(failureOrCapComment('Taskcell run failed', new Error('boom'))).toContain('boom');
  });

  it('triageAgentRun parks a vague ticket and otherwise delegates', async () => {
    const vague = { id: '1', title: 't', description: '', labels: [], comments: [] } as unknown as Task;
    const comment = vi.fn(async () => undefined);
    const toNeedsInfo = vi.fn(async () => undefined);
    const runner = vi.fn(async () => ({ prUrl: 'u' }));
    const out = await triageAgentRun('1', { fetch: async () => vague }, runner, { comment, toNeedsInfo });
    expect(out).toEqual({ parked: true });
    expect(comment).toHaveBeenCalledOnce();
    expect(toNeedsInfo).toHaveBeenCalledOnce();
    expect(runner).not.toHaveBeenCalled();
  });

  it('triageAgentRun flags a whole-suite repeated-runs criterion and still delegates', async () => {
    const task = { id: '1', title: 't', description: '## Acceptance criteria\n- `pnpm test:desktop` passes 10 times in a row', labels: [], comments: [] } as unknown as Task;
    const comment = vi.fn(async () => undefined);
    const runner = vi.fn(async () => ({ prUrl: 'u' }));
    await triageAgentRun('1', { fetch: async () => task }, runner, { comment, toNeedsInfo: vi.fn(async () => undefined) });
    expect(comment).toHaveBeenCalledOnce();
    expect(String((comment.mock.calls as unknown[][])[0]?.[0])).toContain('pnpm test:desktop');
    expect(runner).toHaveBeenCalledOnce();
  });

  it('triageAgentRun still delegates when the repeated-runs triage note fails to post', async () => {
    const task = { id: '1', title: 't', description: '## Acceptance criteria\n- Run the full test suite twice', labels: [], comments: [] } as unknown as Task;
    const comment = vi.fn(async () => { throw new Error('403'); });
    const runner = vi.fn(async () => ({ prUrl: 'u' }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(triageAgentRun('1', { fetch: async () => task }, runner, { comment, toNeedsInfo: vi.fn(async () => undefined) })).resolves.toEqual({ prUrl: 'u' });
    } finally {
      err.mockRestore();
    }
    expect(comment).toHaveBeenCalledOnce();
    expect(runner).toHaveBeenCalledOnce();
  });

  it('triageAgentRun records assigned + stopped when triage sends the ticket to needs info', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'vg-triage-'));
    try {
      const vague = { id: 'o/r#5', ref: '5', title: 't', description: '', labels: [], comments: [] } as unknown as Task;
      const action = { comment: vi.fn(async () => undefined), toNeedsInfo: vi.fn(async () => undefined) };
      await triageAgentRun('o/r#5', { fetch: async () => vague }, vi.fn(async () => ({})), action, undefined, { repoPath: repo, trigger: 'ready for agent' });
      const lines = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
      expect(lines[0]).toMatchObject({ evt: 'assigned', taskId: 'o/r#5', issue: '5', trigger: 'ready for agent' });
      expect(lines[1]).toMatchObject({ evt: 'assignment_stopped', taskId: 'o/r#5', reason: 'triage needs info' });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('triageAgentRun records a stop when the ticket cannot be fetched', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'vg-triage-'));
    try {
      const action = { comment: vi.fn(async () => undefined), toNeedsInfo: vi.fn(async () => undefined) };
      await expect(triageAgentRun('o/r#6', { fetch: async () => { throw new Error('gh down'); } }, vi.fn(async () => ({})), action, undefined, { repoPath: repo })).rejects.toThrow('gh down');
      const lines = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.map((l) => l.evt)).toEqual(['assigned', 'assignment_stopped']);
      expect(lines[0]).toMatchObject({ taskId: 'o/r#6', issue: '6' });
      expect(lines[1].reason).toContain('preflight failure: ');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('triageAgentRun records assigned before the fetch, and a ticket that proceeds gets no stop line', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'vg-triage-'));
    try {
      const ready = { id: 'o/r#7', ref: '7', title: 't', description: 'Add a retry to the fetcher in src/a.ts.\n\n## Acceptance criteria\n- A failed fetch is retried once', labels: [], comments: [] } as unknown as Task;
      const action = { comment: vi.fn(async () => undefined), toNeedsInfo: vi.fn(async () => undefined) };
      const fetch = vi.fn(async () => {
        const lines = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n');
        expect(lines).toHaveLength(1);
        return ready;
      });
      const runner = vi.fn(async () => ({}));
      await triageAgentRun('o/r#7', { fetch }, runner, action, undefined, { repoPath: repo });
      const lines = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.map((l) => l.evt)).toEqual(['assigned']);
      expect(runner).toHaveBeenCalledWith('o/r#7', true);
      // A failed assigned write is reported to the runner, which then writes the line itself.
      const notADir = join(repo, 'file');
      await writeFile(notADir, '');
      await triageAgentRun('o/r#7', { fetch: async () => ready }, runner, action, undefined, { repoPath: notADir });
      expect(runner).toHaveBeenLastCalledWith('o/r#7', false);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('each source module owns its primitives; watch.ts re-exports them', () => {
    expect(watch.linearWatchPrimitives).toBe(linear.linearWatchPrimitives);
    expect(watch.linearSpecPrimitives).toBe(linear.linearSpecPrimitives);
    expect(watch.githubIssueWatchPrimitives).toBe(github.githubIssueWatchPrimitives);
    expect(watch.githubSpecPrimitives).toBe(github.githubSpecPrimitives);
    expect(watch.githubProjectWatchPrimitives).toBe(github.githubProjectWatchPrimitives);
    expect(watch.gitlabWatchPrimitives).toBe(gitlab.gitlabWatchPrimitives);
    expect(watch.gitlabSpecPrimitives).toBe(gitlab.gitlabSpecPrimitives);
  });
});
