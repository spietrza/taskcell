import { describe, it, expect, vi } from 'vitest';
import { parseCli } from './args.js';
import { digestCommand, postDigestIssue } from './digest.js';
import { DIGEST_LABEL, DIGEST_MARKER, DIGEST_TITLE } from '../core/digest.js';
import type { GhRunner } from '../tasks/github.js';

const NOW = Date.parse('2026-12-17T07:00:00Z');
const cmd = { kind: 'digest' as const, repoPath: '/r', githubRepo: 'o/r', json: true, post: true };

function fakeGh(issues: unknown[]): { gh: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => {
    calls.push(args);
    if (args[0] === 'pr' && args.includes('merged')) return JSON.stringify([{ number: 1, title: 'a', url: 'u1', mergedAt: '2026-12-17T01:00:00Z', labels: [] }]);
    if (args[0] === 'pr') return JSON.stringify([{ number: 2, title: 'b <!channel> <https://x.test|y> &', url: 'u2', createdAt: '2026-12-16T20:00:00Z', labels: [{ name: 'taskcell:needs-human-review' }] }]);
    if (args[0] === 'api') return '2026-12-16T17:00:00Z taskcell:needs-human-review\n2026-12-16T18:00:00Z taskcell:needs-human-review\n2026-12-16T19:00:00Z other label\n';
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
    const slack = (JSON.parse(String((post.mock.calls[0] as unknown[])[1])) as { text: string }).text;
    expect(slack).toContain('b &lt;!channel&gt; &lt;https://x.test|y&gt; &amp;');
    expect(slack).not.toMatch(/<!channel>|<https/);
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
  /** A repo whose issues `gh issue list --label` filters by label, as the REST list does; create appends the next number. */
  function repoGh(issues: Array<{ number: number; title: string; state?: string; labels: string[] }>): { gh: GhRunner; calls: string[][] } {
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      if (args[0] !== 'issue') return '';
      if (args[1] === 'list') {
        const label = args[args.indexOf('--label') + 1];
        return JSON.stringify(issues.filter((i) => i.labels.includes(label ?? '')).map(({ number, title, state }) => ({ number, title, state })));
      }
      if (args[1] === 'close') {
        const issue = issues.find((i) => String(i.number) === args[2]);
        if (issue !== undefined) issue.state = 'CLOSED';
        return '';
      }
      if (args[1] === 'create') {
        const number = Math.max(76, ...issues.map((i) => i.number)) + 1;
        issues.push({ number, title: args[args.indexOf('--title') + 1] ?? '', labels: [args[args.indexOf('--label') + 1] ?? ''] });
        return `https://github.com/o/r/issues/${number}\n`;
      }
      return '';
    };
    return { gh, calls };
  }

  it('reopens, edits and re-pins a closed digest issue', async () => {
    const { gh, calls } = repoGh([{ number: 5, title: DIGEST_TITLE, state: 'CLOSED', labels: [DIGEST_LABEL] }]);
    await postDigestIssue(gh, 'o/r', 'new');
    expect(calls.map((c) => c[1])).toEqual(expect.arrayContaining(['reopen', 'edit', 'pin']));
    expect(calls.filter((c) => c[0] === 'issue' && c[1] === 'create')).toHaveLength(0);
  });

  it('edits the labelled digest issue, never an unlabelled impostor listed before it', async () => {
    const { gh, calls } = repoGh([{ number: 3, title: DIGEST_TITLE, labels: [] }, { number: 5, title: DIGEST_TITLE, labels: [DIGEST_LABEL] }]);
    expect(await postDigestIssue(gh, 'o/r', 'new')).toBe('edited #5');
    expect(calls.filter((c) => c[0] === 'issue' && c[1] === 'create')).toHaveLength(0);
    expect(calls.filter((c) => c.includes('3'))).toHaveLength(0);
    expect(calls).toContainEqual(['issue', 'edit', '5', '--repo', 'o/r', '--body', `${DIGEST_MARKER}\nnew`]);
  });

  it('creates the issue with the label on the first run', async () => {
    const { gh, calls } = repoGh([{ number: 3, title: DIGEST_TITLE, labels: [] }]);
    expect(await postDigestIssue(gh, 'o/r', 'new')).toBe('created https://github.com/o/r/issues/77');
    expect(calls.find((c) => c[0] === 'issue' && c[1] === 'create')).toEqual(expect.arrayContaining(['--label', DIGEST_LABEL]));
    expect(calls).toContainEqual(['issue', 'pin', '77', '--repo', 'o/r']);
  });

  it('closes a duplicate left open by an interrupted first run on the next run', async () => {
    const { gh, calls } = repoGh([{ number: 77, title: DIGEST_TITLE, labels: [DIGEST_LABEL] }, { number: 78, title: DIGEST_TITLE, labels: [DIGEST_LABEL] }]);
    expect(await postDigestIssue(gh, 'o/r', 'new')).toBe('edited #77 (closed duplicate #78)');
    expect(calls.filter((c) => c[1] === 'close').map((c) => c[2])).toEqual(['78']);
    expect(calls.filter((c) => c[1] === 'create')).toHaveLength(0);
  });

  it('two overlapping first runs leave one open digest issue', async () => {
    const issues: Array<{ number: number; title: string; state?: string; labels: string[] }> = [];
    const { gh, calls } = repoGh(issues);
    const results = await Promise.all([postDigestIssue(gh, 'o/r', 'a'), postDigestIssue(gh, 'o/r', 'b')]);
    expect(calls.filter((c) => c[0] === 'issue' && c[1] === 'create')).toHaveLength(2);
    expect(calls.filter((c) => c[1] === 'close').map((c) => c[2])).toEqual(['78', '78']);
    expect(results).toEqual(['edited #77 (closed duplicate #78)', 'edited #77 (closed duplicate #78)']);
    expect(calls.filter((c) => c[1] === 'pin').map((c) => c[2])).toEqual(['77', '77']);
  });
});
