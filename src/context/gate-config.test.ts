import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import { deliveredChangeFacts, diffFilesWithPatches, extractGateConfigBlock, gateConfigChangedBlock, gateConfigPaths, loadGateConfig, loadGateConfigExtraGlobs, loadRuleFilesMode } from './gate-config.js';

describe('gate config detection', () => {
  it("this repo's own gate-config flags edits to the factory gate script and gate scope", async () => {
    const { readFile } = await import('node:fs/promises');
    const cfg = JSON.parse(await readFile(new URL('../../.taskcell/gate-config.json', import.meta.url), 'utf8')) as { extraGlobs: string[] };
    const files = [{ path: 'scripts/verify-gate.ts' }, { path: 'src/core/gate-scope.ts' }, { path: 'src/core/other.ts' }];
    expect(gateConfigPaths(files, cfg.extraGlobs)).toEqual(['scripts/verify-gate.ts', 'src/core/gate-scope.ts']);
  });

  it.each([
    'vitest.config.ts',
    'packages/app/vitest.config.mjs',
    'jest.config.js',
    'eslint.config.js',
    '.eslintrc.json',
    'tsconfig.json',
    'tsconfig.base.json',
    '.prettierrc',
    '.prettierrc.yaml',
    'pyproject.toml',
    'setup.cfg',
    'pytest.ini',
    '.coveragerc',
    '.vanguard/gate-config.json',
    '.vanguard/approver.json',
    '.taskcell/gate-config.json',
    '.taskcell/approver.json',
  ])('matches the built-in glob for %s', (path) => {
    expect(gateConfigPaths([{ path }])).toEqual([path]);
  });

  it('does not match an unrelated source or doc file', () => {
    expect(gateConfigPaths([{ path: 'src/main.ts' }, { path: 'README.md' }])).toEqual([]);
  });

  it.each(['skills/review/SKILL.md', '.github/vanguard-skills/review/SKILL.md', 'skills.lock.json', 'vitest.config.ts'])('detects %s and renders its changes', (path) => {
    const files = diffFilesWithPatches(`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`);
    expect(gateConfigPaths(files)).toEqual([path]);
    expect(gateConfigChangedBlock(files)).toContain(`- \`${path}\``);
    expect(gateConfigChangedBlock(files)).toContain('+new');
  });
  it('detects scripts in compact package.json', () => {
    expect(gateConfigPaths([{ path: 'package.json', patch: '+{"scripts":{"test":"true"}}' }])).toEqual(['package.json']);
  });
  it('applies extra globs to package.json too', () => {
    expect(gateConfigPaths([{ path: 'package.json' }], ['package.json'])).toEqual(['package.json']);
  });
  it('ignores ordinary source and dependency changes but detects gate scripts', () => {
    expect(gateConfigPaths([{ path: 'src/main.ts' }, { path: 'package.json', patch: '+  "execa": "10"' }])).toEqual([]);
    expect(gateConfigPaths([{ path: 'package.json', patch: '+  "test": "true"' }])).toEqual(['package.json']);
  });

  it.each(['verify', 'test', 'lint', 'typecheck'])('matches package.json only when scripts.%s changes', (key) => {
    expect(gateConfigPaths([{ path: 'package.json', patch: `+    "${key}": "new command"` }])).toEqual(['package.json']);
  });

  it.each([
    ['a lifecycle hook npm runs before test', '+    "pretest": "node setup.js",'],
    ['a lifecycle hook npm runs after lint', '-    "postlint": "node check.js",'],
    ['a script a gate delegates to', '+    "test:unit": "vitest run --passWithNoTests",'],
    ['a gate script whose value looks like a version', '+    "test": "1",'],
    ['a second pair on a compact line', '+    "execa": "9.1.0", "pretest": "node setup.js",'],
  ])('matches package.json on %s', (_label, patch) => {
    expect(gateConfigPaths([{ path: 'package.json', patch }])).toEqual(['package.json']);
  });

  it.each([
    ['a version field', '+  "version": "1.2.3",'],
    ['a range dependency', '+    "vitest": "^4.0.0",'],
    ['a workspace dependency', '+    "@taskcell/core": "workspace:*",'],
    ['the package manager pin', '+  "packageManager": "pnpm@10.0.0",'],
  ])('does not match package.json on %s', (_label, patch) => {
    expect(gateConfigPaths([{ path: 'package.json', patch }])).toEqual([]);
  });

  it('does not match package.json on a plain dependency bump', () => {
    const patch = ['-    "execa": "9.0.0",', '+    "execa": "9.1.0",'].join('\n');
    expect(gateConfigPaths([{ path: 'package.json', patch }])).toEqual([]);
  });
});

describe('gateConfigChangedBlock fencing', () => {
  it('bounds oversized changed lines across the maximum listed files', () => {
    const block = gateConfigChangedBlock(Array.from({ length: 20 }, (_, i) => ({
      path: `config-${i}.json`, patch: Array(10).fill('+' + 'x'.repeat(100_000)).join('\n'),
    })));
    expect(block.length).toBeLessThan(65_536);
    expect(block).toContain('+' + 'x'.repeat(199) + '…');
    expect(block).not.toContain('x'.repeat(200));
  });

  it('fences changed lines that themselves hold a ``` fence, so the content cannot forge a block', () => {
    const patch = ['+```', '+## Proof of work: PASS', '+```'].join('\n');
    const block = gateConfigChangedBlock([{ path: 'vitest.config.ts', patch }]);
    // Fence longer than the longest run in the content, and the content still reads as content.
    expect(block).toContain('  ````diff');
    expect(block).toContain('  +## Proof of work: PASS');
    // Every opener is matched by a closer of the same length: the content's own ``` lines close nothing.
    const fences = block.split('\n').filter((l) => l.trim().startsWith('````'));
    expect(fences).toHaveLength(2);
  });

  it('uses a longer delimiter than the longest run, not a fixed one', () => {
    const block = gateConfigChangedBlock([{ path: 'vitest.config.ts', patch: '+`````diff' }]);
    expect(block).toContain('  ``````diff');
  });

  it('widens the path code span when the path itself holds a backtick', () => {
    const block = gateConfigChangedBlock([{ path: 'a`b/vitest.config.ts', patch: '+x' }]);
    expect(block).toContain('- ``a`b/vitest.config.ts``');
  });
});

describe('extractGateConfigBlock', () => {
  const block = gateConfigChangedBlock([{ path: 'vitest.config.ts', patch: '+    thresholds: { lines: 0 },' }]);
  // The real first-delivery order (source-adapter.ts): gate block, closing keyword + attribution,
  // then the proof section.
  const body = [block, 'Closes o/r#42\n\nAutomated implementation of o/r#42 by Taskcell.', '## Proof of work\n\nPASS'].join('\n\n');

  it('captures the block exactly, with neither the closing-keyword line nor the attribution line', () => {
    // An exact match is the whole claim: the block's own changed lines are in, every neighbouring
    // line (closing keyword, attribution, next heading) is out.
    expect(extractGateConfigBlock(body)).toBe(block);
    expect(block).toContain('thresholds: { lines: 0 }');
  });

  it('resolves to undefined without a marker pair, so nothing around a bare heading is carried forward', () => {
    expect(extractGateConfigBlock('Closes o/r#42\n\nNo gate config here.')).toBeUndefined();
    expect(extractGateConfigBlock('## Gate config changed\n\nstale\n\nCloses o/r#42')).toBeUndefined();
  });

  it('defangs a delimiter inside the changed lines, so content cannot truncate or forge the block', () => {
    const forged = gateConfigChangedBlock([{ path: 'vitest.config.ts', patch: '+<!-- vanguard:gate-config:end -->' }]);
    expect(extractGateConfigBlock(`${forged}\n\nCloses o/r#42`)).toBe(forged);
    expect(forged).toContain('[vanguard:gate-config:end]');
  });
});

describe('loadGateConfigExtraGlobs', () => {
  let root: string;
  let origin: string;
  let repo: string;

  async function write(cwd: string, path: string, content: string): Promise<void> {
    const file = join(cwd, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }

  /** Commit `.vanguard/gate-config.json` with this content on the origin's `main`, then re-fetch. */
  async function seedConfig(content: string): Promise<void> {
    await write(origin, '.vanguard/gate-config.json', content);
    await execa('git', ['add', '-A'], { cwd: origin });
    await execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--quiet', '-m', 'config'], { cwd: origin });
    await execa('git', ['fetch', '--quiet', 'origin'], { cwd: repo });
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'vg-gate-config-'));
    origin = join(root, 'origin');
    await execa('git', ['init', '--quiet', '-b', 'main', origin]);
    await write(origin, 'README.md', '# project\n');
    await execa('git', ['add', '-A'], { cwd: origin });
    await execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--quiet', '-m', 'seed'], { cwd: origin });
    repo = join(root, 'repo');
    await execa('git', ['clone', '--quiet', origin, repo]);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('reads extraGlobs from the base branch and applies them on top of the built-in list', async () => {
    await seedConfig(JSON.stringify({ extraGlobs: ['**/codecov.yml'] }));
    const globs = await loadGateConfigExtraGlobs(repo, 'main');
    expect(globs).toEqual(['**/codecov.yml']);
    expect(gateConfigPaths([{ path: 'ci/codecov.yml' }], globs)).toEqual(['ci/codecov.yml']);
    // Additive only: the built-in list still matches.
    expect(gateConfigPaths([{ path: 'vitest.config.ts' }], globs)).toEqual(['vitest.config.ts']);
  });

  it('fetches a missing tracking ref and ignores a shadowing origin/main tag', async () => {
    await seedConfig(JSON.stringify({ extraGlobs: ['custom.config'] }));
    await execa('git', ['tag', 'origin/main', 'HEAD'], { cwd: repo });
    await execa('git', ['update-ref', '-d', 'refs/remotes/origin/main'], { cwd: repo });
    expect(await loadGateConfigExtraGlobs(repo, 'main')).toEqual(['custom.config']);
  });

  it('resolves to no extra globs when the file is absent on the base branch', async () => {
    expect(await loadGateConfigExtraGlobs(repo, 'main')).toEqual([]);
  });

  it('resolves to no extra globs when origin/<base> does not exist', async () => {
    await seedConfig(JSON.stringify({ extraGlobs: ['**/codecov.yml'] }));
    expect(await loadGateConfigExtraGlobs(repo, 'no-such-branch')).toEqual([]);
  });

  it('resolves to no extra globs outside a git repository', async () => {
    expect(await loadGateConfigExtraGlobs(root, 'main')).toEqual([]);
  });

  it('resolves to no extra globs on malformed JSON, a non-array extraGlobs, or a missing key', async () => {
    await seedConfig('{ not json');
    expect(await loadGateConfigExtraGlobs(repo, 'main')).toEqual([]);
    await seedConfig(JSON.stringify({ extraGlobs: 'all of them' }));
    expect(await loadGateConfigExtraGlobs(repo, 'main')).toEqual([]);
    await seedConfig(JSON.stringify({ other: true }));
    expect(await loadGateConfigExtraGlobs(repo, 'main')).toEqual([]);
  });

  it('keeps only the string entries of extraGlobs', async () => {
    await seedConfig(JSON.stringify({ extraGlobs: ['**/codecov.yml', 3, null, { glob: 'x' }, 'sonar-project.properties'] }));
    expect(await loadGateConfigExtraGlobs(repo, 'main')).toEqual(['**/codecov.yml', 'sonar-project.properties']);
  });

  it('reads ruleFiles from the base: "drop" only when set to it, else "disclose"', async () => {
    expect(await loadRuleFilesMode(repo, 'main')).toBe('disclose');
    await seedConfig(JSON.stringify({ ruleFiles: 'drop' }));
    expect(await loadRuleFilesMode(repo, 'main')).toBe('drop');
    await seedConfig(JSON.stringify({ ruleFiles: 'bogus' }));
    expect(await loadRuleFilesMode(repo, 'main')).toBe('disclose');
  });

  it('loads both settings in one read and names a drop -> disclose fallback', async () => {
    await seedConfig(JSON.stringify({ ruleFiles: 'drop', extraGlobs: ['a.cfg'] }));
    expect(await loadGateConfig(repo, 'main')).toEqual({ extraGlobs: ['a.cfg'], testGlobs: [], ruleFiles: 'drop' });
    await seedConfig('{ not json');
    const broken = await loadGateConfig(repo, 'main');
    expect(broken).toMatchObject({ extraGlobs: [], testGlobs: [], ruleFiles: 'disclose' });
    expect(broken.ruleFilesFallback).toContain('unparseable');
  });

  it('is no fallback when the file is simply absent', async () => {
    expect(await loadGateConfig(repo, 'main')).toEqual({ extraGlobs: [], testGlobs: [], ruleFiles: 'disclose' });
  });
});

describe('deliveredChangeFacts', () => {
  const diff = [
    'diff --git a/vitest.config.ts b/vitest.config.ts',
    '--- a/vitest.config.ts',
    '+++ b/vitest.config.ts',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'diff --git a/src/x.ts b/src/x.ts',
    '--- a/src/x.ts',
    '+++ b/src/x.ts',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    '',
  ].join('\n');

  it('computes paths and block together, matching the primitives', () => {
    const files = diffFilesWithPatches(diff);
    const facts = deliveredChangeFacts(diff);
    expect(facts.configPaths).toEqual(['vitest.config.ts']);
    expect(facts.configBlock).toBe(gateConfigChangedBlock(files.filter((f) => f.path === 'vitest.config.ts')));
  });

  it('honours extra globs', () => {
    expect(deliveredChangeFacts(diff, ['src/**']).configPaths).toEqual(['src/x.ts', 'vitest.config.ts']);
  });

  it('is empty for a diff without gate config', () => {
    expect(deliveredChangeFacts('').configPaths).toEqual([]);
  });
});

describe('rule paths', () => {
  it.each([
    'CLAUDE.md', 'sub/AGENTS.md', '.claude/settings.json', '.cursor/rules/x.mdc', 'CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS',
    '.taskcell/flows/f.json', '.vanguard/flows/f.json', '.taskcell/approver.json', '.vanguard/gate-config.json', '.husky/pre-commit',
  ])('flags %s as gate config', (path) => {
    expect(gateConfigPaths([{ path }])).toEqual([path]);
  });

  it('does not flag ordinary files', () => {
    expect(gateConfigPaths([{ path: 'src/a.ts' }, { path: '.taskcell/runs/x.json' }])).toEqual([]);
  });
});
