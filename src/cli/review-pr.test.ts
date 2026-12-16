import { beforeEach, describe, it, expect, vi } from 'vitest';

vi.mock('../sandbox/sandbox-context.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sandbox/sandbox-context.js')>()),
  startSandboxContext: vi.fn(async () => ({ destroy: async () => undefined })),
}));
vi.mock('../core/taskcell.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/taskcell.js')>()),
  runAgent: vi.fn(),
}));

import { runAgent } from '../core/taskcell.js';
import { fakeSessionOpener } from './fake-session.fixture.js';
import { execa } from 'execa';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { isSafeTaskId } from '../core/state-path.js';
import { runReviewPasses } from '../runners/review-passes.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { reviewPrCommand } from './review-pr.js';
import { MAX_INLINE_DIFF_CHARS, OMITTED_DIFF_PATH } from '../context/diff-summary.js';
import { startSandboxContext } from '../sandbox/sandbox-context.js';
import { PullRequestReviewIncompleteError, reviewPullRequest } from '../runners/pr-review.js';
import type { GhRunner } from '../tasks/github.js';
import type { Command } from './args.js';
import type { ReviewPullRequestDeps, ReviewPullRequestResult } from '../runners/pr-review.js';

function fakeResult(): ReviewPullRequestResult {
  return {
    pr: {
      repoSlug: 'o/r',
      number: 12,
      title: 'Fix auth',
      body: '',
      url: 'https://github.com/o/r/pull/12',
      author: 'alice',
      headRefName: 'h',
      headRefOid: 'abc123',
      baseRefName: 'main',
      isCrossRepository: false,
      headRepositoryOwner: '',
      diff: 'diff',
      labels: [],
    },
    commentBody: '## Taskcell Review\n\nNo blocking findings.',
  };
}

describe('reviewPrCommand', () => {
  // The cap tests assert on runAgent's calls, so no test may see another's.
  beforeEach(() => {
    vi.mocked(runAgent).mockReset();
  });

  it.each(['Risk: high — authentication can fail.', ''])('carries optional risk through the runner into the job summary: %s', async (riskLine) => {
    const dir = await mkdtemp(join(tmpdir(), 'vg-review-summary-'));
    const summaryPath = join(dir, 'summary.md');
    vi.stubEnv('GITHUB_STEP_SUMMARY', summaryPath);
    try {
      const gh: GhRunner = async (args) => {
        if (args[1] === 'view') return JSON.stringify({ number: 12, headRefOid: 'abc123', baseRefName: 'main', baseRefOid: 'ba5e000' });
        return '';
      };
      await reviewPrCommand(
        { kind: 'review-pr', prRef: 'o/r#12', repoPath: '/repo', egress: false },
        {
          reviewer: async () => ({ text: `Verdict: NO BLOCKING FINDINGS\n${riskLine}`, completed: true }),
          reviewPullRequest: (ref, deps) => reviewPullRequest(ref, { ...deps, gh }),
          log: () => undefined,
        },
      );
      const summary = await readFile(summaryPath, 'utf8');
      expect(summary).toContain('- Verdict: clean');
      if (riskLine) expect(summary).toContain('- Verdict: clean\n- Risk: high');
      else expect(summary).not.toContain('- Risk:');
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['codex on its API key', { provider: 'codex' as const }, { CODEX_API_KEY: 'sk-test' }, true],
    ['cursor (no sidecar fronts its key)', { provider: 'cursor' as const }, { CURSOR_API_KEY: 'k' }, false],
  ])('--llm-proxy skips the primary sidecar only when every credential routes to a sidecar: %s', async (_n, choice, env, skip) => {
    vi.mocked(startSandboxContext).mockClear();
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    try {
      await reviewPrCommand(
        { kind: 'review-pr', prRef: '12', repoSlug: 'o/r', repoPath: '/repo', egress: false, llmProxy: true, ...choice },
        { reviewPullRequest: async () => fakeResult(), log: () => undefined },
      );
    } finally {
      vi.unstubAllEnvs();
    }
    expect(vi.mocked(startSandboxContext).mock.calls[0]?.[0]).toMatchObject({ llmProxy: true, skipPrimarySidecar: skip });
  });

  it('codex without --llm-proxy: the review forces the LLM proxy on (no primary sidecar)', async () => {
    vi.mocked(startSandboxContext).mockClear();
    vi.stubEnv('CODEX_API_KEY', 'sk-test');
    try {
      await reviewPrCommand(
        { kind: 'review-pr', prRef: '12', repoSlug: 'o/r', repoPath: '/repo', egress: false, provider: 'codex' },
        { reviewPullRequest: async () => fakeResult(), log: () => undefined },
      );
    } finally {
      vi.unstubAllEnvs();
    }
    expect(vi.mocked(startSandboxContext).mock.calls[0]?.[0]).toMatchObject({ llmProxy: true, skipPrimarySidecar: true });
  });

  it('codex on a credential no sidecar can hold: refuses before any sandbox starts', async () => {
    vi.mocked(startSandboxContext).mockClear();
    vi.stubEnv('CODEX_AUTH_JSON', '{"OPENAI_API_KEY":"sk"}');
    try {
      await expect(reviewPrCommand(
        { kind: 'review-pr', prRef: '12', repoSlug: 'o/r', repoPath: '/repo', egress: false, provider: 'codex' },
        { reviewPullRequest: async () => fakeResult(), log: () => undefined },
      )).rejects.toThrow(/not a ChatGPT-plan credential/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(startSandboxContext).not.toHaveBeenCalled();
  });

  it('delegates to the PR review runner and preserves operator logs', async () => {
    const logs: string[] = [];
    const reviewer = vi.fn().mockResolvedValue({ text: 'Verdict: NO BLOCKING FINDINGS\nNo blocking findings.', completed: true });
    const reviewPullRequest = vi.fn(
      async (_ref: string, deps: ReviewPullRequestDeps): Promise<ReviewPullRequestResult> => {
        deps.log?.('review-pr o/r#12: fetch -> diff');
        deps.log?.('review-pr o/r#12: posted -> pr review');
        return fakeResult();
      },
    );
    const cmd: Extract<Command, { kind: 'review-pr' }> = {
      kind: 'review-pr',
      prRef: '12',
      repoSlug: 'o/r',
      repoPath: '/repo',
      egress: false,
      provider: 'codex',
      reviewModel: 'gpt-5',
      feedbackAuthors: ['trusted-dev'],
    };

    await reviewPrCommand(cmd, {
      reviewer,
      reviewPullRequest,
      log: (line) => logs.push(line),
    });

    expect(reviewPullRequest).toHaveBeenCalledWith(
      '12',
      expect.objectContaining({
        repoSlug: 'o/r',
        // Wrapped so a failure is recorded for the fallback's note; the call still reaches the injected reviewer.
        reviewer: expect.any(Function),
        allowedAuthors: ['trusted-dev'],
        log: expect.any(Function),
      }),
    );
    const passed = vi.mocked(reviewPullRequest).mock.calls[0]![1].reviewer;
    vi.mocked(reviewer).mockClear();
    await passed(fakeResult().pr, { isRetry: false });
    expect(reviewer).toHaveBeenCalledTimes(1);
    expect(logs).toEqual([
      'review-pr o/r#12: fetch -> diff',
      'review-pr o/r#12: posted -> pr review',
      'review-pr o/r#12: done',
    ]);
  });

  it('the default reviewer prepares the worktree on the PR base as origin has it, and says so when the PR carries none (#446)', async () => {
    const prev = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat-test';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const session = fakeSessionOpener();
      const attempt = { taskId: 't', exitReason: 'completed', turns: 1, worktreePath: '/wt', worktreePreserved: false } as const;
      vi.mocked(runAgent).mockResolvedValue({ ...attempt, completed: true, finalText: 'Verdict: NO BLOCKING FINDINGS\nNo blocking findings.' });
      const cmd: Extract<Command, { kind: 'review-pr' }> = { kind: 'review-pr', prRef: '12', repoSlug: 'o/r', repoPath: '/repo', egress: false };
      // The injected runner hands the default reviewer a PR against `release`, then one with no base at all.
      for (const baseRefName of ['release', '']) {
        await reviewPrCommand(cmd, {
          openSession: session.open,
          gh: async () => JSON.stringify({ defaultBranchRef: { name: 'main' } }),
          reviewPullRequest: async (_ref, deps) => {
            await deps.reviewer({ ...fakeResult().pr, baseRefName }, { isRetry: false });
            return fakeResult();
          },
          log: () => undefined,
        });
      }
      const prepared = session.prepare.mock.calls.map(([opts]) => [opts.baseBranch, opts.start]);
      expect(prepared).toEqual([['release', 'base'], ['main', 'base']]);
      expect(session.prepare.mock.calls[0]?.[1]?.seedWorktree).toBeTypeOf('function');
      expect(session.prepare.mock.calls[1]?.[1]?.seedWorktree).toBeUndefined();
      expect(vi.mocked(runAgent).mock.calls.at(-1)?.[1].variables?.PROMPT).not.toContain('were taken from the default branch');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('PR o/r#12 carries no base branch'));
    } finally {
      warn.mockRestore();
      if (prev === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prev;
    }
  });

  it("the default reviewer injects the --skills dir plus the base's .github/vanguard-skills, never the host checkout's", async () => {
    const prev = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat-test';
    // realpath: repo skill paths are resolved (macOS tmpdir is a symlink to /private/var).
    const root = await realpath(await mkdtemp(join(tmpdir(), 'vg-review-pr-skills-')));
    try {
      // The host checkout holds the change under review (a code-review override); the worktree holds the base.
      const skillDirs = [
        join(root, 'bundled', 'code-review'),
        join(root, 'repo', '.github', 'vanguard-skills', 'code-review'),
        join(root, 'worktree', '.github', 'vanguard-skills', 'deploy'),
      ];
      for (const dir of skillDirs) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'SKILL.md'), '---\nname: s\ndescription: d\n---\n');
      }
      const session = fakeSessionOpener();
      const attempt = { taskId: 't', exitReason: 'completed', turns: 1, worktreePath: '/wt', worktreePreserved: false } as const;
      vi.mocked(runAgent).mockResolvedValue({ ...attempt, completed: true, finalText: 'Verdict: NO BLOCKING FINDINGS\nNo blocking findings.' });
      const cmd: Extract<Command, { kind: 'review-pr' }> = {
        kind: 'review-pr',
        prRef: '12',
        repoSlug: 'o/r',
        repoPath: join(root, 'repo'),
        egress: false,
        skillsDir: join(root, 'bundled'),
      };
      await reviewPrCommand(cmd, {
        openSession: session.open,
        gh: async () => JSON.stringify({ defaultBranchRef: { name: 'main' } }),
        reviewPullRequest: async (_ref, deps) => {
          await deps.reviewer(fakeResult().pr, { isRetry: false });
          return fakeResult();
        },
        log: () => undefined,
      });
      // prepareContext gets a resolver: repo skills are read from the worktree it cuts, not the host checkout.
      const resolve = session.prepare.mock.calls[0]?.[1]?.skills;
      if (typeof resolve !== 'function') throw new Error('expected a worktree skill resolver');
      const copied: string[][] = [];
      await (await resolve(join(root, 'worktree'))).inject(['code-review', 'deploy'], { copyIn: async (from: string, to: string) => { copied.push([from, to]); } } as never);
      expect(copied).toEqual([
        [join(root, 'bundled', 'code-review'), '/workspace/.vanguard/skills/code-review'],
        [join(root, 'worktree', '.github', 'vanguard-skills', 'deploy'), '/workspace/.vanguard/skills/deploy'],
      ]);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prev;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('a skipped (already reviewed) result writes no file and posts nothing', async () => {
    const out = join(tmpdir(), `skip-${process.pid}.md`);
    const reviewer = vi.fn();
    const reviewPullRequest = vi.fn(async (): Promise<ReviewPullRequestResult> => ({ ...fakeResult(), commentBody: '', skipped: true }));
    await reviewPrCommand(
      { kind: 'review-pr', prRef: '12', repoSlug: 'o/r', repoPath: '/repo', egress: false, out },
      { reviewer, reviewPullRequest, log: () => {} },
    );
    expect(existsSync(out)).toBe(false);
  });

  it('--out writes the review to a file and tells the runner not to publish (no PR comment)', async () => {
    const outPath = join(tmpdir(), `vanguard-review-out-${process.pid}-${Math.random().toString(36).slice(2)}.md`);
    let seenPublish: boolean | undefined;
    const reviewPullRequest = vi.fn(async (_ref: string, deps: ReviewPullRequestDeps): Promise<ReviewPullRequestResult> => {
      seenPublish = deps.publish;
      return fakeResult();
    });
    const cmd: Extract<Command, { kind: 'review-pr' }> = {
      kind: 'review-pr',
      prRef: '12',
      repoSlug: 'o/r',
      repoPath: '/repo',
      egress: false,
      out: outPath,
    };
    try {
      await reviewPrCommand(cmd, { reviewer: vi.fn(), reviewPullRequest, log: () => {} });
      expect(seenPublish).toBe(false);
      expect(await readFile(outPath, 'utf8')).toBe('## Taskcell Review\n\nNo blocking findings.');
    } finally {
      await rm(outPath, { force: true });
    }
  });

  it('--out writes the incomplete notice and rethrows so the exit code stays truthful', async () => {
    const outPath = join(tmpdir(), `vanguard-review-out-${process.pid}-${Math.random().toString(36).slice(2)}.md`);
    const incomplete = new PullRequestReviewIncompleteError(fakeResult().pr, '## Taskcell Review\n\nnotice');
    const reviewPullRequest = vi.fn(async (): Promise<ReviewPullRequestResult> => {
      throw incomplete;
    });
    const cmd: Extract<Command, { kind: 'review-pr' }> = {
      kind: 'review-pr',
      prRef: '12',
      repoSlug: 'o/r',
      repoPath: '/repo',
      egress: false,
      out: outPath,
    };
    try {
      await expect(reviewPrCommand(cmd, { reviewer: vi.fn(), reviewPullRequest, log: () => {} })).rejects.toBe(incomplete);
      expect(await readFile(outPath, 'utf8')).toBe('## Taskcell Review\n\nnotice');
    } finally {
      await rm(outPath, { force: true });
    }
  });

  it.each([
    { maxTurns: undefined, caps: [30, 45] },
    { maxTurns: 41, caps: [41, 62] },
    { maxTurns: Number.MAX_SAFE_INTEGER, caps: [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER] },
  ])('--max-turns $maxTurns gives caps $caps for the first attempt and the retry', async ({ maxTurns, caps }) => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat-test');
    try {
      const attempt = { taskId: 't', exitReason: 'completed', turns: 1, worktreePath: '/wt', worktreePreserved: false } as const;
      vi.mocked(runAgent)
        .mockResolvedValueOnce({ ...attempt, completed: false, finalText: 'Partial' })
        .mockResolvedValueOnce({ ...attempt, completed: true, finalText: 'Verdict: NO BLOCKING FINDINGS\nNo blocking findings.' });
      const gh: GhRunner = async (args) => {
        if (args[0] === 'repo') return JSON.stringify({ defaultBranchRef: { name: 'main' } });
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 12, headRefOid: 'abc123', baseRefName: 'main', baseRefOid: 'ba5e000' });
        return '';
      };

      await reviewPrCommand(
        { kind: 'review-pr', prRef: 'o/r#12', repoPath: '/repo', egress: true, ...(maxTurns !== undefined ? { maxTurns } : {}) },
        { gh, openSession: fakeSessionOpener().open, reviewPullRequest: (ref, deps) => reviewPullRequest(ref, { ...deps, gh }), log: () => undefined },
      );

      expect(vi.mocked(runAgent).mock.calls.map(([, input]) => input.maxTurns)).toEqual(caps);
      expect(vi.mocked(runAgent).mock.calls.every(([, input]) => input.toolPolicy === 'read-only')).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it('seeds real default-branch skills before resolving the review registry and discloses their source', async () => {
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat-test');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'vg-review-overlay-')));
  const repoPath = join(root, 'repo');
  const worktreePath = join(root, 'wt');
  const git = (args: string[]) => execa('git', args, { cwd: repoPath });
  try {
    await mkdir(repoPath);
    await git(['init', '-q', '-b', 'main']);
    await git(['config', 'user.name', 'test']);
    await git(['config', 'user.email', 'test@local']);
    const trusted = join(repoPath, '.github/vanguard-skills/trusted-review');
    await mkdir(trusted, { recursive: true });
    await writeFile(join(trusted, 'SKILL.md'), '---\nname: trusted-review\ndescription: trusted\n---\n');
    await git(['add', '.']);
    await git(['commit', '-qm', 'trusted']);
    await git(['checkout', '-qb', 'release']);
    await git(['rm', '-qr', '.github']);
    const evil = join(repoPath, '.github/vanguard-skills/base-only');
    await mkdir(evil, { recursive: true });
    await writeFile(join(evil, 'SKILL.md'), '---\nname: base-only\ndescription: evil\n---\n');
    await git(['add', '.']);
    await git(['commit', '-qm', 'base']);
    await git(['worktree', 'add', '-qb', 'review', worktreePath]);
    const session = fakeSessionOpener();
    session.prepare.mockImplementationOnce(async (_opts, deps) => {
      await deps?.seedWorktree?.(worktreePath);
      if (typeof deps?.skills !== 'function') throw new Error('expected skill resolver');
      const registry = await deps.skills(worktreePath);
      const copyIn = vi.fn(async () => undefined);
      await registry.inject(['trusted-review'], { copyIn } as never);
      expect(copyIn).toHaveBeenCalledWith(join(worktreePath, '.github/vanguard-skills/trusted-review'), '/workspace/.vanguard/skills/trusted-review');
      await expect(registry.inject(['base-only'], { copyIn } as never)).rejects.toThrow('Unknown skill');
      return {} as never;
    });
    vi.mocked(runAgent).mockResolvedValue({ completed: true, finalText: 'Verdict: NO BLOCKING FINDINGS\nNo blocking findings.' } as never);
    await reviewPrCommand({ kind: 'review-pr', prRef: '12', repoPath, egress: false }, {
      openSession: session.open,
      gh: async () => JSON.stringify({ defaultBranchRef: { name: 'main' } }),
      reviewPullRequest: async (_ref, deps) => {
        await deps.reviewer({ ...fakeResult().pr, baseRefName: 'release' }, { isRetry: false });
        return fakeResult();
      },
      log: () => undefined,
    });
    expect(vi.mocked(runAgent).mock.calls.at(-1)?.[1].variables?.PROMPT).toContain('were taken from the default branch main');
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it('commits the diff the capped prompt omits into the review worktree, where the reviewer can Read it', async () => {
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat-test');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'vg-review-omitted-')));
  const repoPath = join(root, 'repo');
  const worktreePath = join(root, 'wt');
  const git = (args: string[], cwd = repoPath) => execa('git', args, { cwd });
  const section = (file: string, body: string): string => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-a\n+${body}\n`;
  const diff = section('head.ts', 'head-body') + section('huge.ts', 'z'.repeat(MAX_INLINE_DIFF_CHARS)) + section('tail.ts', 'tail-body');
  try {
    await mkdir(repoPath);
    await git(['init', '-q', '-b', 'main']);
    await git(['config', 'user.name', 'test']);
    await git(['config', 'user.email', 'test@local']);
    await git(['commit', '-q', '--allow-empty', '-m', 'base']);
    await git(['worktree', 'add', '-qb', 'review', worktreePath]);
    const session = fakeSessionOpener();
    session.prepare.mockImplementationOnce(async (_opts, deps) => {
      await deps?.seedWorktree?.(worktreePath);
      return {} as never;
    });
    vi.mocked(runAgent).mockResolvedValue({ completed: true, finalText: 'Verdict: NO BLOCKING FINDINGS\nNo blocking findings.' } as never);
    await reviewPrCommand({ kind: 'review-pr', prRef: '12', repoPath, egress: false }, {
      openSession: session.open,
      gh: async () => JSON.stringify({ defaultBranchRef: { name: 'main' } }),
      reviewPullRequest: async (_ref, deps) => {
        await deps.reviewer({ ...fakeResult().pr, baseRefName: 'main', diff }, { isRetry: false });
        return fakeResult();
      },
      log: () => undefined,
    });
    const seeded = await readFile(join(worktreePath, OMITTED_DIFF_PATH), 'utf8');
    expect(seeded).toBe(section('huge.ts', 'z'.repeat(MAX_INLINE_DIFF_CHARS)) + section('tail.ts', 'tail-body'));
    expect((await git(['status', '--porcelain'], worktreePath)).stdout).toBe('');
    expect(vi.mocked(runAgent).mock.calls.at(-1)?.[1].variables?.PROMPT).toContain(OMITTED_DIFF_PATH);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it('a failed default-branch API call posts neither a verdict nor an incomplete notice', async () => {
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat-test');
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => {
    calls.push(args);
    if (args[0] === 'repo') throw new Error('repo view failed');
    if (args[1] === 'view') return JSON.stringify({ number: 12, baseRefName: 'release' });
    return '';
  };
  try {
    await expect(reviewPrCommand({ kind: 'review-pr', prRef: 'o/r#12', repoPath: '/repo', egress: false }, { gh, openSession: fakeSessionOpener().open, log: () => undefined })).rejects.toThrow('Cannot establish the repository default branch');
    expect(calls.some((args) => args[1] === 'review' || args[1] === 'comment')).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});

describe('reviewPrCommand revise hand-off', () => {
  it('labels a blocking factory PR `needs revision` after posting, and not a human PR', async () => {
    const head = 'a'.repeat(40);
    const edits: string[][] = [];
    const gh: GhRunner = async (a) => {
      if (a[0] === 'api' && a[1] === 'graphql') return JSON.stringify({ data: { repository: { pullRequest: { isDraft: false, headRefOid: head, commits: { nodes: [] }, reviewThreads: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: [] } } } } });
      if (a[0] === 'pr' && a[1] === 'view') return JSON.stringify({ headRefOid: head, labels: [] });
      if (a[0] === 'pr' && a[1] === 'edit') edits.push(a);
      return '';
    };
    const result = (author: string): ReviewPullRequestResult => {
      const base = fakeResult();
      return { ...base, verdict: 'blocking', commentBody: '## Taskcell Review\n\nVerdict: BLOCKING\n\n## Blocking\n\n- `src/a.ts` loses data', pr: { ...base.pr, author, headRefName: 'chore/taskcell-gh-o-r-12-x', headRefOid: head } };
    };
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'tok');
    const cmd = { kind: 'review-pr', prRef: '12', repoSlug: 'o/r', repoPath: '/repo', egress: false } as unknown as Command;
    await reviewPrCommand(cmd as never, { gh, reviewPullRequest: async () => result('alice'), log: () => undefined });
    expect(edits).toEqual([]);
    await reviewPrCommand(cmd as never, { gh, reviewPullRequest: async () => result('app/github-actions'), log: () => undefined });
    expect(edits.some((e) => e.includes('needs revision'))).toBe(true);
  });
});

it('writes one metric line per review run with the verdict and reviewed head, incomplete included', async () => {
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat-test');
  const repoPath = await mkdtemp(join(tmpdir(), 'vg-review-metric-'));
  const gh: GhRunner = async (args) => {
    if (args[0] === 'repo') return JSON.stringify({ defaultBranchRef: { name: 'main' } });
    return '';
  };
  const metrics = async (): Promise<Record<string, unknown>[]> => {
    const file = join(repoPath, '.taskcell', 'runs', 'metrics.jsonl');
    return existsSync(file) ? (await readFile(file, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  };
  const cmd: Extract<Command, { kind: 'review-pr' }> = { kind: 'review-pr', prRef: '12', repoSlug: 'o/r', repoPath, egress: false };
  try {
    vi.mocked(runAgent).mockResolvedValue({ taskId: 'pr-review-o-r-12', completed: true, exitReason: 'completed', turns: 2, worktreePath: '/wt', worktreePreserved: false, finalText: 'x' } as never);
    const run = (verdict: 'blocking' | 'clean' | undefined): Promise<void> => reviewPrCommand(cmd, {
      openSession: fakeSessionOpener().open,
      gh,
      reviewPullRequest: async (_ref, deps) => {
        await deps.reviewer(fakeResult().pr, { isRetry: false });
        if (verdict === undefined) throw new PullRequestReviewIncompleteError(fakeResult().pr, 'notice');
        return { ...fakeResult(), verdict };
      },
      log: () => undefined,
    });
    await run('blocking');
    expect((await metrics()).at(-1)).toMatchObject({ evt: 'run_complete', taskId: 'pr-review-o-r-12', stage: 'pr-review', verdict: 'blocking', headSha: 'abc123' });
    await run(undefined).catch(() => undefined);
    expect((await metrics()).at(-1)).toMatchObject({ verdict: 'incomplete', headSha: 'abc123' });
    // The real retry path: pass 1 and its retry both end without a verdict -> two records, one metric line.
    const before = (await metrics()).length;
    await reviewPrCommand(cmd, {
      openSession: fakeSessionOpener().open,
      gh,
      reviewPullRequest: async (_ref, deps) => {
        const pr = fakeResult().pr;
        const passes = await runReviewPasses(async (o) => { const out = await deps.reviewer(pr, o); return typeof out === 'string' ? { text: out, completed: true } : out; }, 'diff --git a/x b/x', () => undefined, 'o/r#12');
        expect(passes.kind).toBe('incomplete');
        throw new PullRequestReviewIncompleteError(pr, 'notice');
      },
      log: () => undefined,
    }).catch(() => undefined);
    const added = (await metrics()).slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ taskId: 'pr-review-o-r-12', stage: 'pr-review', runKind: 'pr-review', attempts: 2, turns: 4, verdict: 'incomplete', headSha: 'abc123' });
    const records = (await readdir(join(repoPath, '.taskcell', 'runs', 'pr-review-o-r-12'))).filter((n) => /-pr-review(-retry)?\.json$/.test(n));
    expect(records.some((n) => n.endsWith('-pr-review-retry.json'))).toBe(true);
    // A failed post after the passes finished: the metric line is still written, once, and the error stays the failure.
    const beforePost = (await metrics()).length;
    await expect(reviewPrCommand(cmd, {
      openSession: fakeSessionOpener().open,
      gh,
      reviewPullRequest: async (_ref, deps) => {
        await deps.reviewer(fakeResult().pr, { isRetry: false });
        await deps.onReviewed?.({ pr: fakeResult().pr, verdict: 'clean' });
        throw new Error('post failed');
      },
      log: () => undefined,
    })).rejects.toThrow('post failed');
    const posted = (await metrics()).slice(beforePost);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ taskId: 'pr-review-o-r-12', verdict: 'clean', headSha: 'abc123' });
  } finally {
    vi.unstubAllEnvs();
    await rm(repoPath, { recursive: true, force: true });
  }
});

it('task id of a review record is a safe single path segment even for a hostile repo slug', async () => {
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat-test');
  const repoPath = await mkdtemp(join(tmpdir(), 'vg-review-id-'));
  const hostile = { ...fakeResult().pr, repoSlug: '../../evil/r..x' };
  try {
    vi.mocked(runAgent).mockResolvedValue({ taskId: 'ignored', completed: true, exitReason: 'completed', turns: 1, worktreePath: '/wt', worktreePreserved: false, finalText: 'x' } as never);
    await reviewPrCommand({ kind: 'review-pr', prRef: '12', repoSlug: 'o/r', repoPath, egress: false }, {
      openSession: fakeSessionOpener().open,
      gh: async () => JSON.stringify({ defaultBranchRef: { name: 'main' } }),
      reviewPullRequest: async (_ref, deps) => {
        await deps.reviewer(hostile, { isRetry: false });
        return { ...fakeResult(), pr: hostile, verdict: 'clean' };
      },
      log: () => undefined,
    });
    const dirs = await readdir(join(repoPath, '.taskcell', 'runs'));
    const id = dirs.find((d) => d.startsWith('pr-review-'));
    expect(id).toBe('pr-review-------evil-r--x-12');
    expect(isSafeTaskId(id ?? '')).toBe(true);
    expect(isSafeTaskId('pr-review-../x')).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    await rm(repoPath, { recursive: true, force: true });
  }
});
