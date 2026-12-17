import { describe, it, expect, vi } from 'vitest';
import { parseCli } from './args.js';
import { digestCommand, postDigestIssue } from './digest.js';
import { DIGEST_MARKER, DIGEST_TITLE } from '../core/digest.js';
import type { GhRunner } from '../tasks/github.js';

const NOW = Date.parse('2026-12-17T07:00:00Z');
const cmd = { kind: 'digest' as const, repoPath: '/r', githubRepo: 'o/r', json: true, post: true };

function fakeGh(issues: unknown[]): { gh: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => {
    calls.push(args);
    if (args[0] === 'pr' && args.includes('merged')) return JSON.stringify([{ number: 1, title: 'a', url: 'u1', mergedAt: '2026-12-17T01:00:00Z', labels: [] }]);
    if (args[0] === 'pr') return JSON.stringify([{ number: 2, title: 'b', url: 'u2', createdAt: '2026-12-16T20:00:00Z', labels: [{ name: 'taskcell:needs-human-review' }] }]);
    if (args[0] === 'api') return JSON.stringify([[{ event: 'labeled', created_at: '2026-12-16T18:00:00Z', label: { name: 'taskcell:needs-human-review' } }]]);
    if (args[0] === 'issue' && args[1] === 'list') return args.includes('all') ? JSON.stringify(issues) : '[]';
    if (args[0] === 'issue' && args[1] === 'create') return 'https://github.com/o/r/issues/77\n';
    return '';
  };
  return { gh, calls };
}

describe('parse', () => {
  it('parses digest', () => {
    expect(parseCli(['digest', '--github-repo', 'o/r', '--json'], '/w')).toEqual({ kind: 'digest', repoPath: '/w', githubRepo: 'o/r', json: true, post: false });
    expect(parseCli(['digest'], '/w').kind).toBe('error');
    expect(parseCli(['digest', '--github-repo', '../x'], '/w').kind).toBe('error');
  });
});

describe('digestCommand', () => {
  const readMetrics = async (): Promise<string> => JSON.stringify({ evt: 'run_complete', taskId: 't', ts: '2026-12-17T03:00:00Z', stage: 'implement', costUsd: 1, costKind: 'billed', exitReason: 'completed', inputTokens: 1, outputTokens: 1 });

  it('creates and pins the issue on the first run, and posts to Slack', async () => {
    const { gh, calls } = fakeGh([]);
    const post = vi.fn(async () => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await digestCommand(cmd, { gh, readMetrics, now: () => NOW, slackWebhook: 'https://hooks.slack.test/x', post });
    expect(calls.some((c) => c[0] === 'issue' && c[1] === 'create')).toBe(true);
    expect(calls).toContainEqual(['issue', 'pin', '77', '--repo', 'o/r']);
    expect(post).toHaveBeenCalledOnce();
  });

  it('prints without posting when --post is off', async () => {
    const { gh, calls } = fakeGh([]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await digestCommand({ ...cmd, post: false }, { gh, readMetrics, now: () => NOW });
    expect(calls.some((c) => c[0] === 'issue')).toBe(false);
    const out = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { parked: Array<{ waitingMs: number }>; cost: { totalUsd: number } };
    expect(out.parked[0]?.waitingMs).toBe(13 * 3_600_000);
    expect(out.cost.totalUsd).toBe(1);
  });
});

describe('postDigestIssue', () => {
  it('reopens, edits and re-pins a closed digest issue', async () => {
    const { gh, calls } = fakeGh([{ number: 5, title: DIGEST_TITLE, state: 'CLOSED', body: DIGEST_MARKER }]);
    await postDigestIssue(gh, 'o/r', 'new');
    expect(calls.map((c) => c[1])).toEqual(expect.arrayContaining(['reopen', 'edit', 'pin']));
    expect(calls.filter((c) => c[1] === 'create')).toHaveLength(0);
  });

  it('edits the existing digest issue instead of creating another', async () => {
    const { gh, calls } = fakeGh([{ number: 5, title: DIGEST_TITLE, body: `${DIGEST_MARKER}\nold` }, { number: 6, title: DIGEST_TITLE, body: 'someone else' }]);
    expect(await postDigestIssue(gh, 'o/r', 'new')).toBe('edited #5');
    expect(calls.filter((c) => c[1] === 'create')).toHaveLength(0);
    expect(calls).toContainEqual(['issue', 'edit', '5', '--repo', 'o/r', '--body', `${DIGEST_MARKER}\nnew`]);
  });
});
