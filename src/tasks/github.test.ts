import { describe, it, expect, vi } from 'vitest';
import { execa } from 'execa';
import { addPrGateLabel, editGithubLabels, GitHubTaskFetcher, linkPullRequest } from './github.js';
import { isTrustedComment } from './comment-trust.js';
import type { GhRunner } from './github.js';

function fakeGh(): GhRunner {
  const issue = { number: 7, title: 'Bug', body: 'desc', labels: [{ name: 'bug' }] };
  return async (args: string[]): Promise<string> =>
    args.includes('view') ? JSON.stringify(issue) : JSON.stringify([issue]);
}

vi.mock('execa', () => ({ execa: vi.fn() }));

describe('addPrGateLabel', () => {
  const PR = 'https://github.com/o/r/pull/7';
  const TASKCELL = 'taskcell:gate-config-changed';
  const VANGUARD = 'vanguard:gate-config-changed';
  /** Runs it against a repo whose labels are `repoLabels` (an Error: the list fails); returns the gh argvs after the list. */
  const run = async (repoLabels: string[] | Error): Promise<string[][]> => {
    const calls: string[][] = [];
    vi.mocked(execa).mockReset().mockImplementation((async (_file: string, args: string[]) => {
      calls.push(args);
      if (args[1] !== 'list') return { stdout: '' };
      if (repoLabels instanceof Error) throw repoLabels;
      return { stdout: JSON.stringify(repoLabels.map((name) => ({ name }))) };
    }) as never);
    await addPrGateLabel('/repo', PR, TASKCELL);
    expect(calls[0]).toEqual(['label', 'list', '--repo', 'https://github.com/o/r', '--limit', '1000', '--json', 'name']);
    return calls.slice(1);
  };

  it('adds the legacy spelling on a repo that has only that one, without creating a twin', async () => {
    expect(await run([VANGUARD])).toEqual([['pr', 'edit', PR, '--add-label', VANGUARD]]);
  });

  it('adds the current spelling when the repo has it, has both, has neither, or cannot be listed', async () => {
    const add = [['pr', 'edit', PR, '--add-label', TASKCELL]];
    expect(await run([TASKCELL])).toEqual(add);
    expect(await run([TASKCELL, VANGUARD])).toEqual(add);
    expect(await run([])).toEqual([['label', 'create', TASKCELL, '--repo', 'https://github.com/o/r'], ...add]);
    expect(await run(new Error('gh: 403'))).toEqual([['label', 'create', TASKCELL, '--repo', 'https://github.com/o/r', '--force'], ...add]);
  });

  it('matches the repo label case-insensitively and adds it under the repo spelling', async () => {
    expect(await run(['Vanguard:Gate-Config-Changed'])).toEqual([['pr', 'edit', PR, '--add-label', 'Vanguard:Gate-Config-Changed']]);
  });
});

describe('a legacy-only repo', () => {
  it('runs the claim / review / hold label edits without ever creating a taskcell: label', async () => {
    const onItem = ['ready for agent', 'vanguard:running', 'vanguard:rate-limited', 'vanguard:secret-blocked', 'vanguard:waiting'];
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      if (args[0] === 'label' && args[1] === 'create') throw new Error('label create must not run');
      if (args[0] === 'label') return JSON.stringify(['vanguard:running', 'vanguard:needs-human-review', 'vanguard:rate-limited', 'vanguard:secret-blocked', 'vanguard:waiting'].map((name) => ({ name })));
      return JSON.stringify({ labels: onItem.map((name) => ({ name })) });
    };
    const log = vi.fn();
    await editGithubLabels('o/r', '7', { remove: ['ready for agent', 'taskcell:secret-blocked'], add: ['taskcell:running'] }, gh, log);
    await editGithubLabels('o/r', '7', { remove: ['taskcell:running'], add: ['taskcell:needs-human-review'] }, gh, log);
    await editGithubLabels('o/r', '7', { remove: ['taskcell:running'], add: ['taskcell:rate-limited'] }, gh, log);
    await editGithubLabels('o/r', '7', { remove: ['taskcell:waiting'], add: ['taskcell:secret-blocked'] }, gh, log);
    const edits = calls.filter((c) => c[0] === 'issue' && c[1] === 'edit').flat();
    expect(edits).not.toContain('taskcell:running');
    expect(edits).toContain('vanguard:needs-human-review');
    expect(calls.some((c) => c[1] === 'create')).toBe(false);
  });

  it('logs an in-flight removal skipped because the item does not show the label, and sends no empty edit', async () => {
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      return args[0] === 'issue' && args[1] === 'view' ? JSON.stringify({ labels: [] }) : '';
    };
    const log = vi.fn();
    await editGithubLabels('o/r', '7', { remove: ['taskcell:running', 'taskcell:waiting'] }, gh, log);
    expect(log.mock.calls).toEqual([[expect.stringContaining('not removing taskcell:running')]]);
    expect(calls.some((c) => c[1] === 'edit')).toBe(false);
  });
});

describe('editGithubLabels when the repo labels cannot be listed', () => {
  const run = async (labels: Parameters<typeof editGithubLabels>[2]): Promise<string[][]> => {
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      if (args[0] === 'label' && args[1] === 'list') throw new Error('gh: 403');
      return args[1] === 'view' ? JSON.stringify({ labels: [{ name: 'ready for agent' }, { name: 'taskcell:running' }] }) : '';
    };
    await editGithubLabels('o/r', '7', labels, gh, () => {});
    return calls.filter((c) => c[1] === 'create' || c[1] === 'edit');
  };

  it('adds the label as given without creating it (a claim never pre-created)', async () => {
    expect(await run({ remove: ['ready for agent'], add: ['taskcell:running'] })).toEqual([
      ['issue', 'edit', '7', '--repo', 'o/r', '--add-label', 'taskcell:running', '--remove-label', 'ready for agent'],
    ]);
  });

  it('force-creates a label the caller ensures before adding it (a hold label)', async () => {
    expect(await run({ remove: ['taskcell:running'], add: ['taskcell:rate-limited'], ensure: ['taskcell:rate-limited'] })).toEqual([
      ['label', 'create', 'taskcell:rate-limited', '--repo', 'o/r', '--force'],
      ['issue', 'edit', '7', '--repo', 'o/r', '--add-label', 'taskcell:rate-limited', '--remove-label', 'taskcell:running'],
    ]);
  });
});

describe('GitHubTaskFetcher', () => {
  it('maps an issue to a Task (id = repo#number)', async () => {
    const task = await new GitHubTaskFetcher('SebaBoler/vanguard', fakeGh()).fetch('7');
    expect(task).toEqual({ id: 'SebaBoler/vanguard#7', title: 'Bug', description: 'desc', labels: ['bug'], children: [], comments: [], ref: '7' }); // ref additive (S9)
  });

  it('accepts a repo#number reference', async () => {
    const task = await new GitHubTaskFetcher('SebaBoler/vanguard', fakeGh()).fetch('SebaBoler/vanguard#7');
    expect(task.id).toBe('SebaBoler/vanguard#7');
  });

  it('lists open issues', async () => {
    const list = await new GitHubTaskFetcher('SebaBoler/vanguard', fakeGh()).list();
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe('SebaBoler/vanguard#7');
  });

  it('maps comments from the JSON response into Task.comments', async () => {
    const issueWithComments = {
      number: 7,
      title: 'Bug',
      body: 'desc',
      labels: [{ name: 'bug' }],
      comments: [
        { author: { login: 'alice' }, body: 'First comment', createdAt: '2024-01-01T00:00:00Z' },
        { author: { login: 'bob' }, body: 'Second comment', createdAt: '2024-01-02T00:00:00Z' },
      ],
    };
    const gh: GhRunner = async (): Promise<string> => JSON.stringify(issueWithComments);
    const task = await new GitHubTaskFetcher('SebaBoler/vanguard', gh).fetch('7');
    expect(task.comments).toEqual([
      { author: 'alice', authorAssociation: '', body: 'First comment' },
      { author: 'bob', authorAssociation: '', body: 'Second comment' },
    ]);
  });

  it('defaults comments to [] when the issue has no comments field', async () => {
    const task = await new GitHubTaskFetcher('SebaBoler/vanguard', fakeGh()).fetch('7');
    expect(task.comments).toEqual([]);
  });

  it('T19: fetch sources the issue author and comment association', async () => {
    const calls: string[][] = [];
    const fetcher = new GitHubTaskFetcher('o/r', async (args) => {
      calls.push(args);
      return JSON.stringify({ number: 1, title: '', body: '', labels: [], author: { login: 'reporter' },
        comments: [{ author: { login: 'maintainer' }, authorAssociation: 'OWNER', body: 'spec' }] });
    });
    const task = await fetcher.fetch('1');
    expect(task.author).toBe('reporter');
    expect(task.comments[0]?.authorAssociation).toBe('OWNER');
    expect(calls[0]?.at(-1)?.split(',')).toContain('author');
  });

  // GitHub always models an association, so a missing one fails closed (unlike GitLab, which models
  // none) — and the fetcher warns, since a future gh that drops the field would mute every human.
  it('fails closed and warns when gh returned no association at all', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const gh = async (): Promise<string> =>
        JSON.stringify({ number: 1, title: '', body: '', labels: [], comments: [{ author: { login: 'alice' }, body: 'hi' }] });
      const task = await new GitHubTaskFetcher('o/r', gh).fetch('1');
      expect(task.comments[0]?.authorAssociation).toBe('');
      expect(isTrustedComment(task.comments[0]!)).toBe(false);
      expect(warn.mock.calls[0]?.[0]).toContain('no authorAssociation');
      warn.mockClear();
      const withAssociation = async (): Promise<string> =>
        JSON.stringify({ number: 1, title: '', body: '', labels: [], comments: [{ author: { login: 'alice' }, authorAssociation: 'NONE', body: 'hi' }] });
      await new GitHubTaskFetcher('o/r', withAssociation).fetch('1');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('linkPullRequest', () => {
  it('comments the PR url onto the issue', async () => {
    const calls: string[][] = [];
    const gh = async (args: string[]): Promise<string> => {
      calls.push(args);
      return '';
    };
    await linkPullRequest('SebaBoler/vanguard', 'SebaBoler/vanguard#7', 'https://example/pr/1', gh);
    expect(calls[0]).toEqual(expect.arrayContaining(['issue', 'comment', '7', '--repo', 'SebaBoler/vanguard']));
    expect(calls[0]?.join(' ')).toContain('https://example/pr/1');
  });
});

// S9: TaskFilter.limit is STRICTLY conditional — unset keeps watch's argv byte-identical.
it('list() argv is byte-identical to the pre-S9 shape when limit is unset (watch contract)', async () => {
  const calls: string[][] = [];
  const gh = async (args: string[]): Promise<string> => {
    calls.push(args);
    return '[]';
  };
  await new GitHubTaskFetcher('o/r', gh).list({ state: 'open', labels: ['x'] });
  expect(calls[0]).toEqual(['issue', 'list', '--repo', 'o/r', '--json', 'number,title,body,labels', '--state', 'open', '--label', 'x']);
});

it('list() with limit adds -L and the state field to --json (the board call)', async () => {
  const calls: string[][] = [];
  const gh = async (args: string[]): Promise<string> => {
    calls.push(args);
    return JSON.stringify([{ number: 9, title: 't', body: null, labels: [], state: 'closed', url: 'https://github.com/o/r/issues/9' }]);
  };
  const tasks = await new GitHubTaskFetcher('o/r', gh).list({ state: 'all', limit: 50 });
  expect(calls[0]).toEqual(['issue', 'list', '--repo', 'o/r', '--json', 'number,title,body,labels,state,url', '--state', 'all', '-L', '50']);
  expect(tasks[0]).toMatchObject({ ref: '9', state: 'closed', url: 'https://github.com/o/r/issues/9' });
});

import { githubDefaultBranch } from './github.js';
import { TaskcellError } from '../core/errors.js';
describe('githubDefaultBranch', () => {
  it('reads the API default branch with the exact argv', async () => {
    const calls: string[][] = [];
    expect(await githubDefaultBranch('o/r', async (args) => { calls.push(args); return JSON.stringify({ defaultBranchRef: { name: 'main' } }); })).toBe('main');
    expect(calls).toEqual([['repo', 'view', 'o/r', '--json', 'defaultBranchRef']]);
  });
  it.each([{}, { defaultBranchRef: null }, { defaultBranchRef: { name: '' } }])('fails closed on %j', async (data) => {
    await expect(githubDefaultBranch('o/r', async () => JSON.stringify(data))).rejects.toThrow(TaskcellError);
  });
});

describe('defaultGhRunner', () => {
  it('forwards cancelSignal to execa so a timed-out call kills the child', async () => {
    const { defaultGhRunner } = await import('./github.js');
    vi.mocked(execa).mockReset().mockResolvedValue({ stdout: 'ok' } as never);
    const cancelSignal = new AbortController().signal;
    expect(await defaultGhRunner(['api', 'x'], undefined, { cancelSignal })).toBe('ok');
    expect((vi.mocked(execa).mock.calls[0] as unknown[])[2]).toMatchObject({ cancelSignal });
  });
});
