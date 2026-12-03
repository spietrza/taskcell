import { describe, it, expect } from 'vitest';
import { LIBRARY_DOCS_CLAUSE } from './library-docs.js';
import { fastStages, implementReviewSimplifyStages, planImplementReviewStages, STAGE } from '../pipeline/pipeline.js';
import { buildRevisionPrompt } from '../runners/pr-feedback.js';
import { buildPullRequestReviewPrompt } from '../runners/pr-review.js';
import { buildMergeRequestReviewPrompt } from '../runners/mr-review.js';

describe('library docs instruction', () => {
  it('names node_modules and forbids relying on memory', () => {
    expect(LIBRARY_DOCS_CLAUSE).toContain('node_modules/<pkg>');
    expect(LIBRARY_DOCS_CLAUSE).toContain('do not rely on memory');
  });

  it('is in every implementer template and the revise prompt', () => {
    for (const stages of [fastStages(), implementReviewSimplifyStages(), planImplementReviewStages()]) {
      expect(stages.find((s) => s.name === STAGE.IMPLEMENTER)?.promptTemplate).toContain(LIBRARY_DOCS_CLAUSE);
    }
    const pr = { repoSlug: 'o/r', number: 1, headRefOid: 'abc', title: 't', diff: '' };
    expect(buildRevisionPrompt(pr, [])).toContain(LIBRARY_DOCS_CLAUSE);
  });
});

describe('library-api review category', () => {
  const contract = 'wrong, deprecated or non-existent third-party API, option or config key, or wrong claim about library or runtime behaviour';
  it('is in the PR and MR review prompts', () => {
    const pr = { repoSlug: 'o/r', number: 1, title: '', body: '', url: '', author: '', headRefName: '', headRefOid: '', baseRefName: '', isCrossRepository: false, headRepositoryOwner: '', diff: '', labels: [] };
    const mr = { description: '', webUrl: '', author: '', sourceBranch: '', sha: '', targetBranch: '', diff: '', labels: [], title: '', iid: 1, projectPath: 'o/r' };
    for (const p of [buildPullRequestReviewPrompt(pr as never), buildMergeRequestReviewPrompt(mr as never)]) {
      expect(p).toContain('`library-api`');
      expect(p).toContain(contract);
    }
  });
});
