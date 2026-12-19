import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import { collectDiffFacts, emptyDiffFacts } from './diff-facts.js';
import { readFileSync } from 'node:fs';
import { approverPolicySchema } from './policy.js';
import { decide } from './rules.js';
import { cleanFacts } from './facts.fixture.js';
import type { ApproverPolicy, DiffFacts } from './types.js';

/** Makes one git subcommand exit 128 (an error, not a "no match"/conflict exit 1) so a failure can be injected after the fetch. */
const gitFault = vi.hoisted(() => ({ subcommand: undefined as string | undefined, only: undefined as ((args: readonly string[]) => boolean) | undefined, signal: false }));
vi.mock('execa', async (importOriginal) => {
  const real = await importOriginal<typeof import('execa')>();
  const execa = (file: string, args?: readonly string[], options?: Record<string, unknown>): unknown =>
    file === 'git' && args?.[0] !== undefined && args[0] === gitFault.subcommand && (gitFault.only === undefined || gitFault.only(args))
      ? real.execa('sh', ['-c', gitFault.signal ? 'kill -TERM $$' : 'exit 128'], options)
      : real.execa(file, args, options);
  return { ...real, execa: execa as typeof real.execa };
});

const policy: ApproverPolicy = {
  schemaVersion: 1,
  enabled: true,
  factoryBranchPrefix: 'chore/vanguard-',
  requiredChecks: [],
  reviewAuthors: ['github-actions'],
  testGlobs: ['**/*.test.ts'],
  pathRules: {},
  shape: { maxLines: 150, maxFiles: 5 },
  ledger: { windowDays: 7, maxLines: 300 },
  auditSample: { p: 0 },
};

let root: string;
let origin: string;
let repo: string;
let work: string;

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execa('git', args, { cwd })).stdout.trim();
}

async function write(cwd: string, path: string, content: string): Promise<void> {
  const file = join(cwd, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function commitAll(cwd: string, message: string): Promise<string> {
  await git(cwd, ['add', '-A']);
  await git(cwd, ['commit', '--quiet', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

const TEST_FILE = "import { it } from 'vitest';\nit('a', () => {});\nit('b', () => {});\n";

/** A head commit on `work`, pushed to the origin's `refs/pull/1/head`, starting from the base tip. */
async function pushHead(mutate: (cwd: string) => Promise<void>): Promise<string> {
  await git(work, ['checkout', '--quiet', '-B', 'chore/vanguard-1', 'main']);
  await mutate(work);
  const sha = await commitAll(work, 'head');
  await git(work, ['push', '--quiet', '--force', origin, 'chore/vanguard-1:refs/pull/1/head']);
  return sha;
}

async function collect(apiHeadSha: string, reviewedSha: string | null = null): Promise<DiffFacts> {
  return collectDiffFacts({ repoPath: repo, prNumber: 1, baseRefName: 'main', apiHeadSha, reviewedSha, policy });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vg-diff-facts-'));
  origin = join(root, 'origin.git');
  await execa('git', ['init', '--quiet', '--bare', origin]);
  work = join(root, 'work');
  await execa('git', ['init', '--quiet', '-b', 'main', work]);
  await git(work, ['config', 'user.email', 't@t']);
  await git(work, ['config', 'user.name', 't']);
  await write(work, 'package.json', JSON.stringify({ name: 'x', dependencies: { execa: '^10.0.0' } }, null, 2));
  await write(work, 'src/a.ts', 'export const a = 1;\nexport const b = 2;\n');
  await write(work, 'src/a.test.ts', TEST_FILE);
  await write(work, 'src/user.ts', "import { a } from './a.js';\nexport const u = a;\n");
  await write(work, 'src/other.test.ts', "import { a } from './a.js';\nit('x', () => a);\n");
  await write(work, 'docs/a.md', "import { a } from '../src/a.js'\n");
  await write(work, 'src/unrelated.ts', "import { execa } from 'execa'; // mentions a.js only in a comment\n");
  await write(work, 'src/fixture.ts', "export { a } from './a.test.js';\n"); // non-test importer of a test file: test files are never targets
  await write(work, 'apps/desktop/src/A.tsx', 'export const A = 1;\n');
  await write(work, 'apps/desktop/src/A.test.tsx', TEST_FILE);
  await commitAll(work, 'seed');
  await git(work, ['push', '--quiet', origin, 'main']);

  repo = join(root, 'repo');
  await execa('git', ['clone', '--quiet', origin, repo]);
  await git(repo, ['config', 'user.email', 't@t']);
  await git(repo, ['config', 'user.name', 't']);
});

afterEach(async () => {
  gitFault.subcommand = undefined;
  gitFault.only = undefined;
  gitFault.signal = false;
  await rm(root, { recursive: true, force: true });
});

describe('collectDiffFacts', () => {
  it('suppressionsAdded counts only added suppressions, incl. quoted non-ASCII paths; unchanged base ones and generated files do not count', async () => {
    await write(work, 'src/old.ts', 'export const o = 1; // @ts-ignore\n');
    await write(work, 'src/swallow.ts', 'export function f(): void {\n  try {\n    g();\n  } catch (e) {\n    report(e);\n  }\n}\n');
    await commitAll(work, 'base suppressions'); await git(work, ['push', '--quiet', origin, 'main']); await git(repo, ['pull', '--quiet', 'origin', 'main']);
    const head = await pushHead(async (cwd) => {
      await write(cwd, 'src/old.ts', 'export const o = 2; // @ts-ignore\n'); // unchanged suppression, edited line context
      await write(cwd, 'src/café.ts', '// @ts-ignore\nexport const c = 1;\n');
      await write(cwd, 'src/swallow.ts', 'export function f(): void {\n  try {\n    g();\n  } catch (e) {\n    // ignored\n  }\n}\n');
      await write(cwd, 'src/gen.ts', '// GENERATED — do not edit\n// @ts-ignore\n');
      await write(cwd, 'docs/x.md', '// eslint-disable\n');
    });
    // old.ts: same directive, only the code next to it changed (0); café.ts (1), swallow.ts (1)
    expect((await collect(head, head)).suppressionsAdded).toBe(2);
    expect(decide(cleanFacts({ diff: await collect(head, head) }), policy, 's').rulesFired).toContain('suppressions-added');
    const same = await pushHead(async (cwd) => { await write(cwd, 'src/user.ts', 'export const u = 2;\n'); });
    expect((await collect(same, same)).suppressionsAdded).toBe(0);
  });

  it('an excluded path is not read, so its unreadable blob does not make suppressionsAdded unknown', async () => {
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/a.ts', '// @ts-ignore\n'); });
    gitFault.subcommand = 'show'; gitFault.only = (args) => args.join(' ').includes(':src/a.ts');
    policy.suppressions = { max: 0, excludeGlobs: ['src/a.ts'] };
    try {
      expect(await collect(head, head)).toMatchObject({ suppressionsAdded: 0 });
    } finally {
      delete policy.suppressions;
    }
  });

  it('suppressionsAdded is unknown when a blob cannot be read, never 0', async () => {
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/a.ts', '// @ts-ignore\n'); });
    gitFault.subcommand = 'show'; gitFault.only = (args) => args.join(' ').includes(':src/a.ts');
    expect(await collect(head, head)).toMatchObject({ gitFactsFailed: false, suppressionsAdded: null });
  });

  it('counts direct non-test TS importers of a changed file; test importers and non-TS files are ignored', async () => {
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/a.ts', 'export const a = 2;\n'); });
    expect((await collect(head, head)).dependentsOfChanged).toBe(1);
  });

  it('counts a direct importer that is itself changed, and an `@/` alias importer', async () => {
    await write(work, 'apps/desktop/src/x/c.ts', "import { a } from '@/lib/a';\n");
    await write(work, 'apps/desktop/src/lib/a.ts', 'export const a = 1;\n');
    await git(work, ['add', '-A']); await git(work, ['commit', '--quiet', '-m', 'alias']); await git(work, ['push', '--quiet', origin, 'main']); await git(repo, ['pull', '--quiet', 'origin', 'main']);
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/a.ts', 'export const a = 2;\n'); await write(cwd, 'src/user.ts', "import { a } from './a.js';\nexport const u = a + 1;\n"); await write(cwd, 'apps/desktop/src/lib/a.ts', 'export const a = 2;\n'); });
    expect((await collect(head, head)).dependentsOfChanged).toBe(2);
  });

  it('counts no dependents when only a leaf or a test file changes', async () => {
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/user.ts', 'export const u = 2;\n'); await write(cwd, 'src/a.test.ts', `${TEST_FILE}it('c', () => {});\n`); });
    expect((await collect(head, head)).dependentsOfChanged).toBe(0);
  });

  it('counts importers of a changed directory entry point (`dir/index.ts`) reached as `@/dir` or `./dir`', async () => {
    await write(work, 'apps/desktop/src/ui/index.ts', 'export const Ui = 1;\n');
    await write(work, 'apps/desktop/src/features/S.tsx', "import { Ui } from '@/ui';\nexport const S = Ui;\n");
    await write(work, 'apps/desktop/src/main.ts', "import { Ui } from './ui';\nexport const M = Ui;\n");
    await commitAll(work, 'ui'); await git(work, ['push', '--quiet', origin, 'main']);
    const head = await pushHead(async (cwd) => { await write(cwd, 'apps/desktop/src/ui/index.ts', 'export const Ui = 2;\n'); });
    expect((await collect(head, head)).dependentsOfChanged).toBe(2);
  });

  it('a dependent scan that fails after a successful fetch is unknown and escalates with facts-unknown', async () => {
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/a.ts', 'export const a = 2;\n'); });
    gitFault.subcommand = 'grep';
    const diff = await collect(head, head);
    expect(diff).toMatchObject({ gitFactsFailed: false, dependentsOfChanged: null });
    expect(decide(cleanFacts({ diff }), policy, 's').rulesFired).toContain('facts-unknown');
  });

  it('a dependent scan killed by a signal is unknown, not zero dependents', async () => {
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/a.ts', 'export const a = 2;\n'); });
    gitFault.subcommand = 'grep';
    gitFault.signal = true;
    const diff = await collect(head, head);
    expect(diff).toMatchObject({ gitFactsFailed: false, dependentsOfChanged: null });
    expect(decide(cleanFacts({ diff }), policy, 's').rulesFired).toContain('facts-unknown');
  });

  it('a merge-tree error other than a conflict escalates with facts-unknown', async () => {
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/b.ts', 'export const c = 3;\n'); });
    gitFault.subcommand = 'merge-tree';
    const diff = await collect(head, head);
    expect(diff).toMatchObject({ gitFactsFailed: false, mergeTreeHeadClean: undefined, factsUnknown: true });
    expect(decide(cleanFacts({ diff }), policy, 's').rulesFired).toContain('facts-unknown');
  });

  it('a failed head-tree rev-parse escalates with facts-unknown, including on the same-SHA review path', async () => {
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/b.ts', 'export const c = 3;\n'); });
    gitFault.subcommand = 'rev-parse';
    gitFault.only = (args) => args.some((a) => a.endsWith('^{tree}'));
    const diff = await collect(head, head);
    expect(diff).toMatchObject({ gitFactsFailed: false, factsUnknown: true });
    expect(diff.headTree).toBeUndefined();
    expect(decide(cleanFacts({ diff }), policy, 's').rulesFired).toContain('facts-unknown');
  });

  it('a failed patch-id command escalates with facts-unknown (head and reviewed)', async () => {
    const reviewed = await pushHead(async (cwd) => { await write(cwd, 'src/b.ts', 'export const c = 3;\n'); });
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/b.ts', 'export const c = 4;\n'); });
    gitFault.subcommand = 'patch-id';
    const diff = await collect(head, reviewed);
    expect(diff).toMatchObject({ gitFactsFailed: false, factsUnknown: true, headPatchId: undefined, reviewedPatchId: undefined });
    expect(decide(cleanFacts({ diff }), policy, 's').rulesFired).toContain('facts-unknown');
  });

  it('a failed patch-id diff escalates with facts-unknown; a successful empty diff does not', async () => {
    await git(work, ['push', '--quiet', '--force', origin, 'main:refs/pull/1/head']); // head = base tip: an empty diff
    const empty = await git(work, ['rev-parse', 'main']);
    const emptyDiff = await collect(empty, empty);
    expect(emptyDiff.headPatchId).toBeUndefined();
    expect(emptyDiff.factsUnknown).toBeUndefined();
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/b.ts', 'export const c = 3;\n'); });
    gitFault.subcommand = 'diff';
    gitFault.only = (args) => args.includes('--full-index');
    const diff = await collect(head, head);
    expect(diff).toMatchObject({ gitFactsFailed: false, factsUnknown: true, headPatchId: undefined });
  });

  it('fails closed (git facts failed, unknown) when the PR head cannot be fetched', async () => {
    await rm(origin, { recursive: true, force: true });
    const facts = await collect('deadbeef');
    expect(facts).toMatchObject({ gitFactsFailed: true, dependentsOfChanged: null, existingTestsModified: null });
  });

  it('has unknown dependents when the diff facts could not be computed', () => {
    expect(emptyDiffFacts('h').dependentsOfChanged).toBeNull();
  });

  it('diffs against the remote base even outside CI, where a local base that is ahead would otherwise win', async () => {
    vi.stubEnv('CI', '');
    try {
      const head = await pushHead(async (cwd) => { await write(cwd, 'src/b.ts', 'export const c = 3;\n'); });
      // A local `main` fast-forwarded onto the PR head is ahead of origin/main; used as the base, the
      // merge base would be the head itself and the diff would shrink to nothing.
      await git(repo, ['fetch', '--quiet', 'origin', 'refs/pull/1/head']);
      await git(repo, ['checkout', '--quiet', 'main']);
      await git(repo, ['merge', '--quiet', '--ff-only', 'FETCH_HEAD']);
      const facts = await collect(head, head);
      expect(facts).toMatchObject({ files: 1, paths: ['src/b.ts'] });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['skills/review/SKILL.md', '.github/vanguard-skills/review/SKILL.md', 'skills.lock.json'])('collects protected config %s from git', async (path) => {
    const head = await pushHead(async (cwd) => { await write(cwd, path, 'changed\n'); });
    expect((await collect(head, head)).gateConfigPaths).toEqual([path]);
  });

  it('counts files, lines and paths against the merge base, and resolves a same-SHA review', async () => {
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/b.ts', 'export const c = 3;\n'); });
    const facts = await collect(head, head);
    expect(facts).toMatchObject({
      files: 1,
      lines: 1,
      paths: ['src/b.ts'],
      headSha: head,
      headMoved: false,
      gitFactsFailed: false,
      mergeTreeHeadClean: true,
      reviewedIsAncestor: true,
      reviewedPatchId: undefined,
      mergeTreeReviewedClean: undefined,
    });
    expect(facts.headPatchId).toBeTypeOf('string');
    expect(facts.mergeBase).toBe(facts.baseSha);
  });

  it('flags headMoved when the fetched head is not the SHA the API reported', async () => {
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/b.ts', 'export const c = 3;\n'); });
    const facts = await collect('0000000000000000000000000000000000000000');
    expect(facts).toMatchObject({ headSha: head, headMoved: true, gitFactsFailed: false });
  });

  it('counts a deleted test file and the test cases it took with it', async () => {
    const head = await pushHead(async (cwd) => { await rm(join(cwd, 'src/a.test.ts')); });
    expect(await collect(head)).toMatchObject({ testFilesDeleted: 1, testCasesDelta: -2 });
  });

  it('counts added test cases as a positive delta and deletes none', async () => {
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/a.test.ts', `${TEST_FILE}it.each([1])('c', () => {});\n`); });
    expect(await collect(head)).toMatchObject({ testFilesDeleted: 0, testCasesDelta: 1 });
  });

  it('existingTestsModified: new test file and added-only lines do not count; changed lines do', async () => {
    const added = await pushHead(async (cwd) => { await write(cwd, 'src/a.test.ts', `${TEST_FILE}it('c', () => {});\n`); await write(cwd, 'src/n.test.ts', TEST_FILE); });
    expect(await collect(added)).toMatchObject({ existingTestsModified: 0 });
    const changed = await pushHead(async (cwd) => { await write(cwd, 'src/a.test.ts', TEST_FILE.replace(/'a'/, "'renamed'")); });
    expect(await collect(changed)).toMatchObject({ existingTestsModified: 1 });
  });

  it('existing-tests-modified: collected under the shipped policy, a changed .test.tsx next to its component counts toward max', async () => {
    const shipped = approverPolicySchema.parse(JSON.parse(readFileSync('.taskcell/approver.json', 'utf8'))) as ApproverPolicy;
    const head = await pushHead(async (cwd) => {
      await write(cwd, 'apps/desktop/src/A.tsx', 'export const A = 2;\n');
      await write(cwd, 'apps/desktop/src/A.test.tsx', TEST_FILE.replace(/'a'/, "'renamed'"));
    });
    const diff = await collectDiffFacts({ repoPath: repo, prNumber: 1, baseRefName: 'main', apiHeadSha: head, reviewedSha: null, policy: shipped });
    expect(diff).toMatchObject({ existingTestsModified: 1 });
    // The shipped policy allows up to 3 changed existing tests; a stricter max escalates the same diff.
    expect(decide(cleanFacts({ diff }), { ...shipped, auditSample: { p: 0 } }, 's').rulesFired).not.toContain('existing-tests-modified');
    const strict = { ...shipped, auditSample: { p: 0 }, existingTestsModified: { ...shipped.existingTestsModified!, max: 0 } };
    expect(decide(cleanFacts({ diff }), strict, 's').rulesFired).toContain('existing-tests-modified');
  });

  it('existingTestsModified: a test file with a tab in its name is still found', async () => {
    const name = 'src/t\tab.test.ts';
    await write(work, name, TEST_FILE);
    await commitAll(work, 'tab');
    await git(work, ['push', '--quiet', origin, 'main']);
    const head = await pushHead(async (cwd) => { await write(cwd, name, TEST_FILE.replace(/'a'/, "'renamed'")); });
    expect(await collect(head)).toMatchObject({ existingTestsModified: 1 });
  });

  it('counts removed exports in source files only, never in test files', async () => {
    const head = await pushHead(async (cwd) => {
      await write(cwd, 'src/a.ts', 'export const a = 1;\n');
      await write(cwd, 'src/a.test.ts', "import { it } from 'vitest';\nit('a', () => {});\nit('b', () => {});\nexport const helper = 1;\n");
    });
    expect(await collect(head)).toMatchObject({ exportsRemoved: 1 });

    const withTestExportRemoved = await pushHead(async (cwd) => {
      await write(cwd, 'src/a.test.ts', "import { it } from 'vitest';\nit('a', () => {});\n");
    });
    expect(await collect(withTestExportRemoved)).toMatchObject({ exportsRemoved: 0 });
  });

  it('detects a new manifest dependency, and ignores a version bump of an existing one', async () => {
    const added = await pushHead(async (cwd) => {
      await write(cwd, 'package.json', JSON.stringify({ name: 'x', dependencies: { execa: '^10.0.0', zod: '^4.0.0' } }, null, 2));
    });
    expect(await collect(added)).toMatchObject({ newDependency: true });

    const bumped = await pushHead(async (cwd) => {
      await write(cwd, 'package.json', JSON.stringify({ name: 'x', dependencies: { execa: '^10.1.1' } }, null, 2));
    });
    expect(await collect(bumped)).toMatchObject({ newDependency: false });
  });

  it('fails closed to newDependency and facts-unknown on an unparseable or empty manifest', async () => {
    for (const text of ['{ not json', '']) {
      const head = await pushHead(async (cwd) => { await write(cwd, 'package.json', text); });
      const diff = await collect(head, head);
      expect(diff).toMatchObject({ newDependency: true, factsUnknown: true, gitFactsFailed: false });
      expect(decide(cleanFacts({ diff }), policy, 's').rulesFired).toEqual(expect.arrayContaining(['new-dependency', 'facts-unknown']));
    }
  });

  it('computes the reviewed patch id and ancestry when the review is for an earlier commit', async () => {
    await git(work, ['checkout', '--quiet', '-B', 'chore/vanguard-1', 'main']);
    await write(work, 'src/b.ts', 'export const c = 3;\n');
    const reviewed = await commitAll(work, 'first');
    await write(work, 'src/c.ts', 'export const d = 4;\n');
    const head = await commitAll(work, 'second');
    await git(work, ['push', '--quiet', '--force', origin, 'chore/vanguard-1:refs/pull/1/head']);

    const facts = await collect(head, reviewed);
    expect(facts.reviewedIsAncestor).toBe(true);
    expect(facts.mergeTreeReviewedClean).toBe(true);
    expect(facts.reviewedPatchId).toBeTypeOf('string');
    expect(facts.reviewedPatchId).not.toBe(facts.headPatchId);
  });

  it('reports a merge conflict against the moved base', async () => {
    const head = await pushHead(async (cwd) => { await write(cwd, 'src/a.ts', 'export const a = 100;\nexport const b = 2;\n'); });
    await git(work, ['checkout', '--quiet', 'main']);
    await write(work, 'src/a.ts', 'export const a = 999;\nexport const b = 2;\n');
    await commitAll(work, 'base moves');
    await git(work, ['push', '--quiet', origin, 'main']);

    expect(await collect(head)).toMatchObject({ mergeTreeHeadClean: false, gitFactsFailed: false });
  });

  it('fails closed when the PR head ref cannot be fetched', async () => {
    const facts = await collectDiffFacts({ repoPath: repo, prNumber: 999, baseRefName: 'main', apiHeadSha: 'abc', reviewedSha: null, policy });
    expect(facts).toMatchObject({ gitFactsFailed: true, headSha: 'abc', files: 0, lines: 0, paths: [], existingTestsModified: null });
    expect(facts.baseSha).not.toBe('');
  });

  it('fails closed when the base ref cannot be resolved', async () => {
    const facts = await collectDiffFacts({ repoPath: repo, prNumber: 1, baseRefName: '../evil', apiHeadSha: 'abc', reviewedSha: null, policy });
    expect(facts).toEqual(emptyDiffFacts('abc'));
  });
});

describe('emptyDiffFacts', () => {
  it('zeroes every signal and marks the facts failed', () => {
    expect(emptyDiffFacts('head', 'base', 'mb')).toMatchObject({
      files: 0, lines: 0, paths: [], testFilesDeleted: 0, testCasesDelta: 0, existingTestsModified: null, exportsRemoved: 0,
      newDependency: false, baseSha: 'base', headSha: 'head', mergeBase: 'mb', headMoved: false, gitFactsFailed: true,
    });
  });
});
