import { describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewPrCommand } from './review-pr.js';
import { revisionMarker } from '../runners/pr-feedback.js';
import type { GhRunner } from '../tasks/github.js';
import type { Command } from './args.js';
import type { ReviewPullRequestResult } from '../runners/pr-review.js';

const blocking = (file: string): string => `## Taskcell Review\n\nVerdict: BLOCKING\n\n## Blocking\n\n- [high] Broken in \`${file}\`\n`;

const result = (over: { author?: string; branch?: string; file?: string; verdict?: 'blocking' | 'clean' } = {}): ReviewPullRequestResult => ({
  pr: {
    repoSlug: 'o/r', number: 12, title: 't', body: '', url: 'https://github.com/o/r/pull/12', author: over.author ?? 'app/bot',
    headRefName: over.branch ?? 'chore/taskcell-gh-o-r-1-x', headRefOid: 'abc', baseRefName: 'main', isCrossRepository: false, headRepositoryOwner: 'o', diff: '',
    // The watcher's own claim is on the PR while the review runs.
    labels: ['taskcell:reviewing'],
  },
  commentBody: blocking(over.file ?? 'src/a.ts'),
  verdict: over.verdict ?? 'blocking',
});

const run = async (res: ReviewPullRequestResult, rounds = 0): Promise<string[][]> => {
  const edits: string[][] = [];
  const nodes = Array.from({ length: rounds }, (_, i) => ({ body: revisionMarker(`sha${i}`), author: { login: 'github-actions' }, createdAt: `2026-01-0${i + 1}T00:00:00Z`, authorAssociation: 'NONE' }));
  const gh: GhRunner = async (args) => {
    if (args[0] === 'api' && args[1] === 'graphql') return JSON.stringify({ data: { repository: { pullRequest: { headRefOid: 'abc', isDraft: false, reviews: { nodes: [] }, reviewThreads: { nodes: [] }, comments: { nodes } } } } });
    if (args[0] === 'pr' && args[1] === 'edit') edits.push(args);
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ labels: [] });
    if (args[0] === 'label') return '[]';
    return '';
  };
  vi.stubEnv('TASKCELL_PUSH_TOKEN', '');
  const repoPath = await mkdtemp(join(tmpdir(), 'vg-handoff-'));
  const cmd = { kind: 'review-pr', prRef: 'o/r#12', repoPath, egress: false } as Command & { kind: 'review-pr' };
  await reviewPrCommand(cmd, { gh, reviewer: vi.fn(), reviewPullRequest: async () => res, log: () => undefined });
  return edits;
};

describe('review-pr hand-off to revise', () => {
  it('labels a factory PR below the cap, even with the watcher claim on it', async () => {
    expect((await run(result())).flat()).toContain('needs revision');
  });
  it('does not label at the cap', async () => {
    expect(await run(result(), 2)).toEqual([]);
  });
  it('does not label when every blocking finding is on CI config', async () => {
    expect(await run(result({ file: '.github/workflows/ci.yml' }))).toEqual([]);
  });
  it('does not label a non-factory PR', async () => {
    expect(await run(result({ author: 'alice', branch: 'feature/x' }))).toEqual([]);
  });
  it('does not label a clean review', async () => {
    expect(await run(result({ verdict: 'clean' }))).toEqual([]);
  });
});
