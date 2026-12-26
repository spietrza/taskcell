import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execa } from 'execa';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
vi.mock('../tasks/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tasks/github.js')>()),
  addPrGateLabel: vi.fn(async () => {}),
  addPrFailureLabel: vi.fn(async () => {}),
}));
import { GitHubTaskFetcher, addPrFailureLabel, addPrGateLabel } from '../tasks/github.js';
import { renderGateComment } from './stage-gate-stores.js';
import { taskHash } from './stage-gate.js';
import { publishReviewVerdict } from '../pipeline/review-publish.js';
import { githubTracker, githubReviewHost, sameRepoTasks, githubIssueWatchPrimitives, vouchGuard, VouchRejectedError, repoDefaultFlow, assertFlowOnDefaultBranch, issueHasFlowLabel } from './github.js';
import { GITHUB_GATE_CONFIG_LABEL, GITHUB_SECRET_BLOCKED_LABEL, GITHUB_VERIFY_FAILED_LABEL } from '../github-labels.js';
import type { RunGithubIssueDeps } from './github.js';
import type { GhRunner } from '../tasks/github.js';
import type { Task } from '../tasks/fetcher.js';
import { taskToVariables } from '../tasks/fetcher.js';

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

describe('repoDefaultFlow', () => {
  const git = (cwd: string, ...args: string[]) => execa('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
  const gh: GhRunner = async () => JSON.stringify({ defaultBranchRef: { name: 'trunk' } });
  const flow = 'flow "mine" {\n  label = "Mine"\n  stage {\n    name = "implementer"\n  }\n}\n';
  let root: string;
  let origin: string;
  let clone: string;
  const commitAll = async (): Promise<void> => {
    await git(origin, 'add', '-A');
    await git(origin, 'commit', '-m', 'change');
  };

  // The default branch names the flow `mine`, and the checkout is up to date with it.
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'vg-gh-flow-'));
    origin = join(root, 'origin');
    clone = join(root, 'clone');
    await mkdir(join(origin, '.taskcell', 'flows'), { recursive: true });
    await writeFile(join(origin, '.taskcell', 'app.json'), '{"flow":"mine"}');
    await writeFile(join(origin, '.taskcell', 'flows', 'mine.hcl'), flow);
    await git(origin, 'init', '-b', 'trunk');
    await commitAll();
    await git(root, 'clone', origin, clone);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('reads app.json from the default branch, not the checkout', async () => {
    await writeFile(join(clone, '.taskcell', 'app.json'), '{"flow":"local"}');
    expect(await repoDefaultFlow(clone, 'o/r', gh)).toMatchObject({ flow: 'mine' });
  });

  it('has no default when the default branch has no app.json', async () => {
    await rm(join(origin, '.taskcell', 'app.json'));
    await commitAll();
    expect(await repoDefaultFlow(clone, 'o/r', gh)).toBeUndefined();
  });

  it('refuses a flow missing from the checkout', async () => {
    await rm(join(clone, '.taskcell', 'flows'), { recursive: true });
    await expect(repoDefaultFlow(clone, 'o/r', gh)).rejects.toThrow(/unknown flow "mine".*may be stale/s);
  });

  it('refuses a flow that differs from the default branch', async () => {
    await writeFile(join(clone, '.taskcell', 'flows', 'mine.hcl'), flow.replace('"Mine"', '"Old"'));
    await expect(repoDefaultFlow(clone, 'o/r', gh)).rejects.toThrow(/differs from the copy on origin\/trunk.*may be stale/);
  });

  it('gives a flow named by a label the same stale-checkout check', async () => {
    await expect(assertFlowOnDefaultBranch('mine', clone, 'o/r', gh)).resolves.toMatchObject({ name: 'mine' });
    await writeFile(join(clone, '.taskcell', 'flows', 'mine.hcl'), flow.replace('"Mine"', '"Old"'));
    await expect(assertFlowOnDefaultBranch('mine', clone, 'o/r', gh)).rejects.toThrow(/differs from the copy on origin\/trunk.*may be stale/);
  });

  it('tells a flow renamed upstream from one never committed', async () => {
    await git(origin, 'mv', '.taskcell/flows/mine.hcl', '.taskcell/flows/renamed.hcl');
    await commitAll();
    await git(clone, 'fetch');
    await expect(assertFlowOnDefaultBranch('mine', clone, 'o/r', gh)).rejects.toThrow(/changed or removed upstream.*may be stale/);
    await writeFile(join(clone, '.taskcell', 'flows', 'new.hcl'), flow.replace('"mine"', '"new"'));
    await expect(assertFlowOnDefaultBranch('new', clone, 'o/r', gh)).rejects.toThrow(/is not committed on origin\/trunk/);
  });

  it('reports a labelled flow the checkout lacks as stale, and leaves an undeclared name to the caller', async () => {
    await rm(join(clone, '.taskcell', 'flows'), { recursive: true });
    await expect(assertFlowOnDefaultBranch('mine', clone, 'o/r', gh)).rejects.toThrow(/unknown flow "mine".*flow:.*may be stale/s);
    await expect(assertFlowOnDefaultBranch('nope', clone, 'o/r', gh)).resolves.toBeUndefined();
  });

  it.each([
    ['declared in two files', ['.taskcell/flows/a.hcl', '.taskcell/flows/b.hcl']],
    ['only in a shadowed .vanguard/flows', ['.vanguard/flows/other.hcl']],
    ['in a file with a non-conforming name', ['.taskcell/flows/Other.hcl']],
  ])('leaves a labelled flow %s to the caller: updating the checkout would not help', async (_case, files) => {
    await mkdir(join(origin, '.vanguard', 'flows'), { recursive: true });
    for (const file of files) await writeFile(join(origin, file), flow.replace('"mine"', '"other"'));
    await commitAll();
    await git(clone, 'pull');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(assertFlowOnDefaultBranch('other', clone, 'o/r', gh)).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('reads the root app.json for a subdirectory repoPath', async () => {
    await mkdir(join(clone, 'sub'));
    await expect(repoDefaultFlow(join(clone, 'sub'), 'o/r', gh)).rejects.toThrow(/"mine"/);
  });

  it('warns about a legacy app.json shadowed on the default branch', async () => {
    await mkdir(join(origin, '.vanguard'));
    await writeFile(join(origin, '.vanguard', 'app.json'), '{"flow":"old"}');
    await commitAll();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await repoDefaultFlow(clone, 'o/r', gh)).toMatchObject({ flow: 'mine' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('.vanguard/app.json there is ignored'));
    } finally {
      warn.mockRestore();
    }
  });

  it('checks the target of a ref stage, but not unrelated files', async () => {
    await writeFile(join(origin, '.taskcell', 'flows', 'mine.hcl'), flow.replace('name = "implementer"', 'name = "implementer"\n    ref = "stage.ts#s"'));
    await writeFile(join(origin, '.taskcell', 'stage.ts'), 'export const s = 1;\n');
    await writeFile(join(origin, 'helper.ts'), 'export const h = 1;\n');
    await commitAll();
    await git(clone, 'pull', '-q', '--ff-only');

    // The default branch moves on without touching the flow; the checkout is not updated.
    await writeFile(join(origin, 'helper.ts'), 'export const h = 2;\n');
    await writeFile(join(origin, 'package.json'), '{}\n');
    await commitAll();
    expect(await repoDefaultFlow(clone, 'o/r', gh)).toMatchObject({ flow: 'mine' });

    await writeFile(join(clone, '.taskcell', 'stage.ts'), 'export const s = 2;\n');
    await expect(repoDefaultFlow(clone, 'o/r', gh)).rejects.toThrow(/stage\.ts differs from the copy.*may be stale/);
  });

  it('tells an uncommitted or missing ref target from a different one, and returns the verified document', async () => {
    await writeFile(join(origin, '.taskcell', 'flows', 'mine.hcl'), flow.replace('name = "implementer"', 'name = "implementer"\n    ref = "stage.ts#s"'));
    await commitAll();
    await git(clone, 'pull', '-q', '--ff-only');
    await writeFile(join(clone, '.taskcell', 'stage.ts'), 'export const s = 1;\n');
    await expect(repoDefaultFlow(clone, 'o/r', gh)).rejects.toThrow(/stage\.ts is not committed on origin\/trunk/);

    await writeFile(join(origin, '.taskcell', 'stage.ts'), 'export const s = 1;\n');
    await commitAll();
    await git(clone, 'fetch', '-q');
    expect(await repoDefaultFlow(clone, 'o/r', gh)).toMatchObject({ flow: 'mine', doc: { name: 'mine' } });

    await rm(join(clone, '.taskcell', 'stage.ts'));
    await expect(repoDefaultFlow(clone, 'o/r', gh)).rejects.toThrow(/stage\.ts is missing in this checkout/);
  });

  it('fails on any git error other than an absent app.json', async () => {
    const blob = (await git(clone, 'rev-parse', 'origin/trunk:.taskcell/app.json')).stdout;
    await rm(join(clone, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    await expect(repoDefaultFlow(clone, 'o/r', gh)).rejects.toThrow(/git show/);
  });
});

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

  it('refuseFlowLabel posts one comment and adds needs info', async () => {
    const { gh, calls } = makeGh();
    await githubTracker(makeDeps(), gh).refuseFlowLabel!('owner/repo#7', task, 'unknown flow "nope" — choose one of: default, plan');
    const comments = calls.filter((c) => c[0] === 'issue' && c[1] === 'comment');
    expect(comments).toHaveLength(1);
    expect(comments[0]?.at(-1)).toContain('choose one of: default, plan');
    expect(calls.some((c) => c[0] === 'issue' && c[1] === 'edit' && c.includes('needs info'))).toBe(true);
  });

  it('trustedFlowLabels keeps only labels whose latest application was by a writer', async () => {
    const event = (name: string, login: string, at: string) => ({ event: 'labeled', created_at: at, label: { name }, actor: { login, type: 'User' } });
    const gh: GhRunner = async (args) => {
      const a = args.join(' ');
      if (a.includes('/timeline')) {
        return JSON.stringify([[
          event('flow:plan', 'maint', '2026-01-01T10:00:00Z'),
          event('flow:default', 'maint', '2026-01-01T10:00:00Z'),
          event('flow:default', 'triager', '2026-01-02T10:00:00Z'),
          event('flow:listed', 'Friend', '2026-01-01T10:00:00Z'),
          { ...event('flow:bot', 'maint', '2026-01-01T10:00:00Z'), actor: { login: 'maint', type: 'Bot' } },
        ]]);
      }
      return JSON.stringify({ permission: a.includes('/maint/') ? 'write' : 'read' });
    };
    const tracker = githubTracker({ ...makeDeps(), feedbackAuthors: ['friend'] }, gh);
    expect(await tracker.trustedFlowLabels!('owner/repo#7', ['flow:plan', 'flow:default', 'flow:listed', 'flow:bot'])).toEqual(['flow:plan', 'flow:listed']);
  });

  it.each([['write', true], ['read', false]])('issueHasFlowLabel with a label applied by a user with %s access: %s', async (permission, expected) => {
    const gh: GhRunner = async (args) => {
      const a = args.join(' ');
      if (a.startsWith('issue view')) return JSON.stringify({ number: 7, title: 't', body: '', labels: [{ name: 'flow:plan' }], comments: [] });
      if (a.includes('/timeline')) return JSON.stringify([[{ event: 'labeled', created_at: '2026-01-01T10:00:00Z', label: { name: 'flow:plan' }, actor: { login: 'u', type: 'User' } }]]);
      return JSON.stringify({ permission });
    };
    expect(await issueHasFlowLabel('owner/repo', 'owner/repo#7', gh)).toBe(expected);
  });

  it('signalFlowEnd comments, and logs a failed comment', async () => {
    const { gh, calls } = makeGh();
    await githubTracker(makeDeps(), gh).signalFlowEnd('owner/repo#7', task, 'the end');
    expect(calls[0]?.slice(0, 3)).toEqual(['issue', 'comment', '7']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(githubTracker(makeDeps(), makeGh(() => true).gh).signalFlowEnd('owner/repo#7', task, 'the end')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not post the end comment'));
    warn.mockRestore();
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

  it.each([
    ['App and PAT', 'app', 'pat', true],
    ['PAT only (PR opens as the human)', '', 'pat', false],
    ['App without PAT', 'app', '', false],
  ])('blockedHandoffReady: %s', (_name, app, pat, ready) => {
    vi.stubEnv('TASKCELL_APP_CLIENT_ID', app);
    vi.stubEnv('TASKCELL_APP_PRIVATE_KEY', app && 'key');
    vi.stubEnv('TASKCELL_PUSH_TOKEN', pat);
    vi.stubEnv('VANGUARD_PUSH_TOKEN', '');
    try {
      expect(githubReviewHost('/repo').blockedHandoffReady!()).toBe(ready);
    } finally {
      vi.unstubAllEnvs();
    }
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

describe('githubIssueWatchPrimitives assignment metrics', () => {
  it('a triage stop through the watch primitives writes one assigned and one stopped line with the issue number and trigger', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'vg-gh-assign-'));
    try {
      const gh: GhRunner = async (args) =>
        args[0] === 'issue' && args[1] === 'view'
          ? JSON.stringify({ number: 9, title: 't', body: '', labels: [], comments: [], author: { login: 'o' }, authorAssociation: 'MEMBER', state: 'OPEN' })
          : args[0] === 'api' && args[1]?.startsWith('repos/owner/repo/issues/9') === true
            ? JSON.stringify({ user: { login: 'o' }, author_association: 'MEMBER' })
            : '[]';
      const p = githubIssueWatchPrimitives({ deps: { repoPath: repo, repoSlug: 'owner/repo' }, label: 'ready for agent', claimedLabel: 'taskcell:running', reviewLabel: 'r', needsInfoLabel: 'needs info', gh } as never);
      await expect(p.runOne('owner/repo#9')).resolves.toEqual({ parked: true });
      const lines = (await readFile(join(repo, '.taskcell', 'runs', 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatchObject({ evt: 'assigned', taskId: 'owner/repo#9', issue: '9', trigger: 'ready for agent' });
      expect(lines[1]).toMatchObject({ evt: 'assignment_stopped', taskId: 'owner/repo#9', reason: 'triage needs info' });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

describe('githubIssueWatchPrimitives at a stage gate', () => {
  it('a run that still waits releases its claim and marks the issue with the configured needs-info label', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'vg-gh-gate-'));
    const issue = { title: 'Validate the config file', description: 'Reject a config without a name.\n\n## Acceptance Criteria\n- [ ] a config without a name exits 1 with a message\n- [ ] a valid config still loads' };
    const marker = renderGateComment({ flow: 'gated', stage: 'planner', kind: 'approve', hash: taskHash(issue), outcomes: [], diff: '', answers: [] });
    const task: Task = { id: 'owner/repo#9', ...issue, labels: [], children: [], author: 'o', comments: [{ author: 'github-actions', authorAssociation: 'NONE', body: marker }] };
    // The tracker talks to the default `gh`: the fetch is stubbed, and a fake CLI on PATH records the rest.
    const fetch = vi.spyOn(GitHubTaskFetcher.prototype, 'fetch').mockResolvedValue(task);
    const edits: string[][] = [];
    const gh: GhRunner = async (args) => {
      if (args[0] === 'issue' && args[1] === 'edit') edits.push(args);
      if (args[0] === 'issue' && args[1] === 'view') return JSON.stringify({ labels: [{ name: 'taskcell:running' }] });
      if (args[0] === 'api' && args[1]?.startsWith('repos/owner/repo/issues/9') === true) return JSON.stringify({ user: { login: 'o' }, author_association: 'MEMBER' });
      return '[]';
    };
    try {
      const bin = join(repo, 'bin');
      const cliLog = join(repo, 'gh.log');
      await mkdir(bin);
      await writeFile(join(bin, 'gh'), `#!/bin/sh\necho "$*" >> '${cliLog}'\n`, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
      await mkdir(join(repo, '.taskcell', 'flows'), { recursive: true });
      await writeFile(join(repo, '.taskcell', 'flows', 'gated.hcl'), 'flow "gated" {\n  label = "G"\n  stage {\n    name = "planner"\n    gate {\n      approve = true\n    }\n  }\n  stage {\n    name = "implementer"\n  }\n}\n');
      const p = githubIssueWatchPrimitives({ deps: { repoPath: repo, repoSlug: 'owner/repo', flow: 'gated' }, label: 'ready for agent', claimedLabel: 'taskcell:running', reviewLabel: 'r', needsInfoLabel: 'ask a human', gh } as never);
      await expect(p.runOne('owner/repo#9')).resolves.toMatchObject({ parked: true });
      expect(await readFile(cliLog, 'utf8')).toContain('issue edit 9 --repo owner/repo --add-label ask a human');
      expect(edits).toEqual([['issue', 'edit', '9', '--repo', 'owner/repo', '--remove-label', 'taskcell:running']]);
    } finally {
      vi.unstubAllEnvs();
      fetch.mockRestore();
      await rm(repo, { recursive: true, force: true });
    }
  });
});
