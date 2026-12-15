import { describe, it, expect, vi } from 'vitest';
vi.mock('../tasks/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tasks/github.js')>()),
  addPrGateLabel: vi.fn(async () => {}),
  addPrFailureLabel: vi.fn(async () => {}),
}));
import { addPrFailureLabel, addPrGateLabel } from '../tasks/github.js';
import { publishReviewVerdict } from '../pipeline/review-publish.js';
import { githubTracker, githubReviewHost, sameRepoTasks, githubIssueWatchPrimitives, vouchGuard, VouchRejectedError } from './github.js';
import { GITHUB_GATE_CONFIG_LABEL, GITHUB_SECRET_BLOCKED_LABEL, GITHUB_VERIFY_FAILED_LABEL } from '../github-labels.js';
import type { RunGithubIssueDeps } from './github.js';
import type { GhRunner } from '../tasks/github.js';
import type { Task } from '../tasks/fetcher.js';
import { taskToVariables } from '../tasks/fetcher.js';
import { revisionMarker } from './pr-feedback.js';

function makeDeps(): RunGithubIssueDeps {
  return { repoPath: '/repo', repoSlug: 'owner/repo' };
}

function makeGh(failOn?: (args: string[]) => boolean): { gh: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => {
    calls.push(args);
    if (failOn?.(args) === true) throw new Error('gh: failed');
    return '';
  };
  return { gh, calls };
}

const task: Task = { id: 'owner/repo#7', title: 't', description: '', labels: [], children: [], comments: [] };

describe('githubTracker', () => {
  it('signalSecretBlock creates the secret-blocked label before adding it, and posts the masked comment', async () => {
    const { gh, calls } = makeGh();
    const adapter = githubTracker(makeDeps(), gh);

    await adapter.signalSecretBlock('owner/repo#7', task, {
      reason: 'findings',
      findings: [{ file: '.env', patternName: 'generic-api-key', masked: 'KEY=ab****' }],
    });

    const create = calls.findIndex((c) => c[0] === 'label' && c[1] === 'create' && c[2] === GITHUB_SECRET_BLOCKED_LABEL && c.includes('--force'));
    const add = calls.findIndex((c) => c[0] === 'issue' && c[1] === 'edit' && c[2] === '7' && c.includes('--add-label') && c.includes(GITHUB_SECRET_BLOCKED_LABEL));
    expect(create).toBeGreaterThan(-1);
    expect(add).toBeGreaterThan(create); // `gh issue edit --add-label` fails on a repo without the label
    const comment = calls.find((c) => c[0] === 'issue' && c[1] === 'comment' && c[2] === '7');
    expect(comment?.at(-1)).toContain('blocked publish');
    expect(comment?.at(-1)).toContain('KEY=ab****');
    expect(comment?.at(-1)).not.toContain('trigger label'); // the release step is per watch source, posted by the primitive
  });

  it('signalSecretBlock never throws: a failed label create still attempts the add and the comment', async () => {
    const { gh, calls } = makeGh((args) => args[0] === 'label');
    const adapter = githubTracker(makeDeps(), gh);

    await expect(adapter.signalSecretBlock('owner/repo#7', task, { reason: 'scan-error', message: 'gitleaks missing' })).resolves.toBeUndefined();

    expect(calls.some((c) => c[0] === 'issue' && c[1] === 'edit' && c.includes(GITHUB_SECRET_BLOCKED_LABEL))).toBe(true);
    expect(calls.some((c) => c[0] === 'issue' && c[1] === 'comment')).toBe(true);
  });

  it('signalSecretBlock never throws when every gh call fails', async () => {
    const { gh } = makeGh(() => true);
    const adapter = githubTracker(makeDeps(), gh);

    await expect(adapter.signalSecretBlock('owner/repo#7', task, { reason: 'scan-error', message: 'x' })).resolves.toBeUndefined();
  });

  it('taskId sanitises the issue ref to a gh- prefix and the issue closes on merge', () => {
    const tracker = githubTracker(makeDeps());
    expect(tracker.taskId(task)).toBe('gh-owner-repo-7');
    expect(tracker.closeIssueOnMerge).toBe(true);
  });

  it('signalBaseRed comments only, and never throws', async () => {
    const { gh, calls } = makeGh((a) => a[0] === 'issue');
    await expect(githubTracker(makeDeps(), gh).signalBaseRed('owner/repo#7', task, 'base is red')).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 2)).toEqual(['issue', 'comment']);
  });
});

describe('githubReviewHost', () => {
  it('opens PRs with gh and posts the verdict through the shared publisher', () => {
    const host = githubReviewHost('/repo');
    expect(host.kind).toBe('gh');
    expect(host.publishVerdict).toBe(publishReviewVerdict);
  });

  it('newPrTarget: gh, with the push-token provider', () => {
    const target = githubReviewHost('/repo').newPrTarget({ title: 't', body: () => 'b', draft: true });
    expect(target).toMatchObject({ kind: 'new-pr', cli: 'gh', title: 't', draft: true, tokenProvider: expect.any(Function) });
  });

  it('addFailureLabel labels the PR with the GitHub label for the proof kind', async () => {
    vi.mocked(addPrFailureLabel).mockClear();
    await githubReviewHost('/repo').addFailureLabel('https://github.com/owner/repo/pull/7', 'verify');

    expect(addPrFailureLabel).toHaveBeenCalledWith('/repo', 'https://github.com/owner/repo/pull/7', GITHUB_VERIFY_FAILED_LABEL);
  });

  const handOffGh = (author: string, opts: { labels?: string[]; rounds?: number } = {}): { gh: GhRunner; writes: string[][] } => {
    const writes: string[][] = [];
    const gh: GhRunner = async (args) => {
      if (args[1] === 'view' && args.includes('author,headRefName,isCrossRepository,labels')) {
        return JSON.stringify({ author: { login: author }, headRefName: 'chore/taskcell-gh-owner-repo-7-x', isCrossRepository: false, labels: (opts.labels ?? []).map((name) => ({ name })) });
      }
      if (args[0] === 'api' && args[1] === 'graphql') {
        const comments = Array.from({ length: opts.rounds ?? 0 }, (_, i) => ({ body: revisionMarker(`sha${i}`), author: { login: 'github-actions' }, createdAt: `2026-01-0${i + 1}T00:00:00Z`, authorAssociation: 'NONE' }));
        return JSON.stringify({ data: { repository: { pullRequest: { headRefOid: 'abc', isDraft: true, reviews: { nodes: [] }, reviewThreads: { nodes: [] }, comments: { nodes: comments } } } } });
      }
      if (args[1] === 'edit' || args[1] === 'ready') writes.push(args);
      return args[0] === 'label' ? '[]' : '{"labels":[]}';
    };
    return { gh, writes };
  };

  it('handOffToRevise drafts a factory-authored PR and labels it with needs revision and needs-human-review', async () => {
    const { gh, writes } = handOffGh('app/bot');
    await githubReviewHost('/repo', gh).handOffToRevise!('https://github.com/owner/repo/pull/7', { draft: true, label: true });
    expect(writes).toContainEqual(['pr', 'ready', '7', '--repo', 'owner/repo', '--undo']);
    expect(writes.flat()).toEqual(expect.arrayContaining(['needs revision', 'taskcell:needs-human-review']));
  });

  it('handOffToRevise leaves a PR a human opened as opened: no draft, no label', async () => {
    const { gh, writes } = handOffGh('alice');
    await githubReviewHost('/repo', gh).handOffToRevise!('https://github.com/owner/repo/pull/7', { draft: true, label: true });
    expect(writes).toEqual([]);
  });

  it.each([
    { why: 'at the round cap', labels: [], rounds: 2 },
    { why: 'already queued', labels: ['needs revision'], rounds: 0 },
    { why: 'a revise in flight', labels: ['taskcell:revising'], rounds: 0 },
  ])('handOffToRevise drafts but does not label a factory PR $why', async ({ labels, rounds }) => {
    const { gh, writes } = handOffGh('app/bot', { labels, rounds });
    await githubReviewHost('/repo', gh).handOffToRevise!('https://github.com/owner/repo/pull/7', { draft: true, label: true });
    expect(writes).toEqual([['pr', 'ready', '7', '--repo', 'owner/repo', '--undo']]);
  });

  it('addGateConfigLabel flags the PR with the gate-config label', async () => {
    vi.mocked(addPrGateLabel).mockClear();
    await githubReviewHost('/repo').addGateConfigLabel('https://github.com/owner/repo/pull/7');

    expect(addPrGateLabel).toHaveBeenCalledWith('/repo', 'https://github.com/owner/repo/pull/7', GITHUB_GATE_CONFIG_LABEL);
  });

  it('addGateConfigLabel is not best-effort: a failed flip rejects rather than leaving the PR unflagged', async () => {
    vi.mocked(addPrGateLabel).mockRejectedValueOnce(new Error('gh: 403'));

    await expect(githubReviewHost('/repo').addGateConfigLabel('https://github.com/owner/repo/pull/7')).rejects.toThrow('gh: 403');
  });
});

describe('sameRepoTasks', () => {
  const task = (id: string): Task => ({ id, title: '', description: '', labels: [], children: [], comments: [] });

  it('keeps items of the configured repo (case-insensitive) and skips foreign ones with a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const kept = sameRepoTasks([task('owner/repo#1'), task('other-org/other-repo#7'), task('Owner/Repo#2')], 'owner/repo');
      expect(kept.map((t) => t.id)).toEqual(['owner/repo#1', 'Owner/Repo#2']);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('other-org/other-repo#7');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('githubIssueWatchPrimitives labeller vouching', () => {
  const LABEL = 'ready for agent';
  const run = async (opts: {
    assoc: string;
    actor: { login: string; type: string };
    perm: string;
    edited?: string | null;
    extra?: unknown[];
    noIssue?: boolean;
    after?: { edited?: string; title?: string };
    needsInfo?: boolean;
  }): Promise<{ ids: string[]; logs: string[] }> => {
    let listed = false;
    const gh: GhRunner = async (args) => {
      const a = args.join(' ');
      if (a.startsWith('issue view')) return JSON.stringify({ number: 7, title: 'swapped', body: 'evil', labels: [{ name: LABEL }], comments: [] });
      if (a.startsWith('issue list')) return JSON.stringify([{ number: 7, title: 't', body: 'b', labels: [{ name: LABEL }] }]);
      if (a.startsWith('api repos/owner/repo/issues/7/timeline'))
        return JSON.stringify([[{ event: 'labeled', created_at: '2026-01-01T10:00:00Z', label: { name: LABEL }, actor: opts.actor }, ...(opts.extra ?? [])]]);
      if (a.startsWith('api repos/owner/repo/issues/7')) return JSON.stringify({ user: { login: 'outsider' }, author_association: opts.assoc });
      if (a.includes('/permission')) return JSON.stringify({ permission: opts.perm });
      if (a.startsWith('api graphql')) {
        if (opts.noIssue === true) return JSON.stringify({ data: { repository: { issue: null } } });
        const title = (listed && opts.after?.title) || 'swapped';
        return JSON.stringify({ data: { repository: { issue: { title, body: 'evil', lastEditedAt: (listed && opts.after?.edited) || opts.edited || null } } } });
      }
      return '[]';
    };
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((m: string) => void logs.push(String(m)));
    try {
      const p = githubIssueWatchPrimitives({ deps: makeDeps(), label: LABEL, claimedLabel: 'taskcell:running', reviewLabel: 'r', needsInfoLabel: 'needs info', gh } as never);
      const tasks = await p.listReady();
      listed = true;
      if (opts.after !== undefined) {
        // The issue is edited after the sweep listed it: the run must not read the swapped text.
        await expect(p.runOne!('owner/repo#7')).rejects.toThrow('re-apply the label');
      }
      return { ids: tasks.map((t) => t.id), logs };
    } finally {
      spy.mockRestore();
    }
  };
  const maint = { login: 'maint', type: 'User' };

  it('builds a trusted author without consulting the timeline', async () => {
    const { ids } = await run({ assoc: 'MEMBER', actor: { login: 'x', type: 'User' }, perm: 'read' });
    expect(ids).toHaveLength(1);
  });
  it('builds an untrusted author when a trusted user labelled it', async () => {
    const { ids } = await run({ assoc: 'NONE', actor: maint, perm: 'write' });
    expect(ids).toHaveLength(1);
  });
  it('skips when the labeller is untrusted or a bot', async () => {
    for (const r of [{ actor: maint, perm: 'read' }, { actor: { login: 'app[bot]', type: 'Bot' }, perm: 'admin' }]) {
      const { ids, logs } = await run({ assoc: 'NONE', ...r });
      expect(ids).toEqual([]);
      expect(logs.join('\n')).toContain('no trusted labeller found');
    }
  });
  it('skips when a bot re-applied the label after the maintainer, or the edit time is unreadable', async () => {
    const bot = { event: 'labeled', created_at: '2026-01-01T12:00:00Z', label: { name: LABEL }, actor: { login: 'app[bot]', type: 'Bot' } };
    expect((await run({ assoc: 'NONE', actor: maint, perm: 'write', extra: [bot] })).ids).toEqual([]);
    const other = { event: 'labeled', created_at: '2026-01-01T12:00:00Z', label: { name: 'not ready for agent' }, actor: maint };
    expect((await run({ assoc: 'NONE', actor: { login: 'app[bot]', type: 'Bot' }, perm: 'write', extra: [other] })).ids).toEqual([]);
    const missing = await run({ assoc: 'NONE', actor: maint, perm: 'write', noIssue: true });
    expect(missing.ids).toEqual([]);
  });
  it('refuses to read an issue edited between the sweep and the run', async () => {
    const { ids } = await run({ assoc: 'NONE', actor: maint, perm: 'write', after: { edited: '2026-01-01T11:00:00Z' } });
    expect(ids).toHaveLength(1);
  });
  it('skips an untrusted author edited after the label', async () => {
    const { ids, logs } = await run({ assoc: 'NONE', actor: maint, perm: 'admin', edited: '2026-01-01T11:00:00Z' });
    expect(ids).toEqual([]);
    expect(logs.join('\n')).toContain('re-apply the label');
  });
  it('skips a title-only edit after the label that left lastEditedAt null', async () => {
    const renamed = { event: 'renamed', created_at: '2026-01-01T11:00:00Z', actor: { login: 'outsider', type: 'User' } };
    const { ids, logs } = await run({ assoc: 'NONE', actor: maint, perm: 'write', edited: null, extra: [renamed] });
    expect(ids).toEqual([]);
    expect(logs.join('\n')).toContain('re-apply the label');
  });
  it('skips an edit in the same second as the label', async () => {
    const { ids } = await run({ assoc: 'NONE', actor: maint, perm: 'write', edited: '2026-01-01T10:00:00Z' });
    expect(ids).toEqual([]);
  });
  it('refuses a run whose fetched text is not the text the verdict covers', async () => {
    // No edit time past the label, but the current text differs from the snapshot the run read.
    const { ids } = await run({ assoc: 'NONE', actor: maint, perm: 'write', after: { title: 'changed' } });
    expect(ids).toHaveLength(1);
  });
});

describe('githubIssueWatchPrimitives vouch rejected after the claim', () => {
  it('releases the claim without restoring the trigger, so a maintainer re-label runs it again', async () => {
    const LABEL = 'ready for agent';
    const CLAIMED = 'taskcell:running';
    const labels = new Set([LABEL]);
    const timeline: unknown[] = [{ event: 'labeled', created_at: '2026-01-01T10:00:00Z', label: { name: LABEL }, actor: { login: 'maint', type: 'User' } }];
    let lastEditedAt: string | null = null;
    const edits: string[][] = [];
    const gh: GhRunner = async (args) => {
      const a = args.join(' ');
      const issue = { number: 7, title: 't', body: 'b', labels: [...labels].map((name) => ({ name })), comments: [], state: 'OPEN' };
      if (a.startsWith('issue view')) return JSON.stringify(issue);
      if (a.startsWith('issue edit')) {
        edits.push(args);
        for (const [i, arg] of args.entries()) {
          if (arg === '--add-label') labels.add(args[i + 1]!);
          if (arg === '--remove-label') labels.delete(args[i + 1]!);
        }
        return '';
      }
      if (a.startsWith('api repos/owner/repo/issues/7/timeline')) return JSON.stringify([timeline]);
      if (a.startsWith('api repos/owner/repo/issues/7')) return JSON.stringify({ user: { login: 'outsider' }, author_association: 'NONE' });
      if (a.includes('/permission')) return JSON.stringify({ permission: 'write' });
      if (a.startsWith('api graphql')) return JSON.stringify({ data: { repository: { issue: { title: 't', body: 'b', lastEditedAt } } } });
      return '[]';
    };
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const p = githubIssueWatchPrimitives(
        { deps: makeDeps(), label: LABEL, claimedLabel: CLAIMED, reviewLabel: 'r', needsInfoLabel: 'needs info', issueRef: '7', gh } as never,
        () => {},
      );
      expect(await p.listReady()).toEqual([{ id: 'owner/repo#7' }]);
      await p.claim('owner/repo#7');
      expect([...labels]).toEqual([CLAIMED]);
      expect(edits).toHaveLength(1);
      // The outsider edits the issue after the sweep: the run's re-check rejects it.
      lastEditedAt = '2026-01-01T11:00:00Z';
      const error = await p.runOne!('owner/repo#7').then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(VouchRejectedError);
      await p.onFailure('owner/repo#7', error);
      expect([...labels]).toEqual([]);
      expect(edits.slice(1).flat()).not.toContain('--add-label');
      // Still unlabelled: nothing to pick up.
      expect(await p.listReady()).toEqual([]);
      // A maintainer re-labels the current text: the next sweep picks it up again.
      labels.add(LABEL);
      timeline.push({ event: 'labeled', created_at: '2026-01-01T12:00:00Z', label: { name: LABEL }, actor: { login: 'maint', type: 'User' } });
      expect(await p.listReady()).toEqual([{ id: 'owner/repo#7' }]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('vouchGuard', () => {
  const task = {
    id: 'owner/repo#7', ref: '7', title: 't', description: 'b', labels: [], children: [], author: 'outsider',
    comments: [{ author: 'outsider', authorAssociation: 'NONE', body: 'injected' }],
  };
  const ghFor = (assoc: string): GhRunner => async (args) => {
    const a = args.join(' ');
    if (a.startsWith('api repos/owner/repo/issues/7/timeline'))
      return JSON.stringify([[{ event: 'labeled', created_at: '2026-01-01T10:00:00Z', label: { name: 'ready for agent' }, actor: { login: 'maint', type: 'User' } }]]);
    if (a.startsWith('api repos/owner/repo/issues/7')) return JSON.stringify({ user: { login: 'outsider' }, author_association: assoc });
    if (a.includes('/permission')) return JSON.stringify({ permission: 'write' });
    return JSON.stringify({ data: { repository: { issue: { title: 't', body: 'b', lastEditedAt: null } } } });
  };

  it('drops the author from a label-vouched task so its comments get no issue-author trust', async () => {
    const guarded = await vouchGuard('owner/repo', undefined, ghFor('NONE'), ['ready for agent'])(task);
    expect(guarded.author).toBeUndefined();
    expect(taskToVariables(guarded).COMMENTS).toBe('');
  });
  it('keeps the author of a trusted author', async () => {
    const guarded = await vouchGuard('owner/repo', undefined, ghFor('MEMBER'), ['ready for agent'])(task);
    expect(guarded.author).toBe('outsider');
  });
});
