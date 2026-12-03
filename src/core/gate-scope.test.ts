import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { changedFiles, gateChangedFilesEnv, GATE_CHANGED_FILES_ENV, gateScope, resolveGateScope, type Git } from './gate-scope.js';

describe('gateScope', () => {
  it('skips both apps for changes outside src, packages and the apps', () => {
    expect(gateScope(['README.md', 'docs/x.md', 'scripts/other.ts'])).toEqual({ desktop: false, mobile: false });
  });
  it('selects only the touched app', () => {
    expect(gateScope(['apps/desktop/src/App.tsx'])).toEqual({ desktop: true, mobile: false });
    expect(gateScope(['apps/mobile/app.json'])).toEqual({ desktop: false, mobile: true });
  });
  it('selects both for shared code', () => {
    for (const f of ['packages/hub-client/src/a.ts', 'packages/other/x.ts', 'pnpm-lock.yaml', 'package.json',
      'scripts/gen-desktop-wire.ts', 'scripts/verify-gate.ts', 'src/core/gate-scope.ts']) {
      expect(gateScope([f])).toEqual({ desktop: true, mobile: true });
    }
  });
  it('selects desktop for any root src change', () => {
    for (const f of ['src/hub/server.ts', 'src/runners/x.ts', 'src/cli/index.ts', 'src/wire.ts', 'src/hub-wire.ts']) {
      expect(gateScope([f])).toEqual({ desktop: true, mobile: false });
    }
  });
  it('selects both for root toolchain config', () => {
    for (const f of ['tsconfig.json', 'tsconfig.build.json', 'vitest.config.ts', 'eslint.config.js', '.npmrc', 'pnpm-workspace.yaml', '.nvmrc']) {
      expect(gateScope([f])).toEqual({ desktop: true, mobile: true });
    }
  });
  it('does not treat nested config files as root config', () => {
    expect(gateScope(['docs/tsconfig.json', 'examples/vitest.config.ts'])).toEqual({ desktop: false, mobile: false });
  });
  it('counts both sides of a move out of or into an app dir', () => {
    expect(gateScope(['apps/desktop/src/a.ts', 'docs/a.ts'])).toEqual({ desktop: true, mobile: false });
    expect(gateScope(['docs/b.ts', 'apps/mobile/src/b.ts'])).toEqual({ desktop: false, mobile: true });
  });
  it('does not treat a nested package.json as the root manifest', () => {
    expect(gateScope(['docs/package.json'])).toEqual({ desktop: false, mobile: false });
  });
  it('selects nothing for an empty diff', () => {
    expect(gateScope([])).toEqual({ desktop: false, mobile: false });
  });
});

type Reply = { exitCode: number; stdout: string };
const ok = (stdout = ''): Reply => ({ exitCode: 0, stdout });
const fail: Reply = { exitCode: 128, stdout: '' };

function fakeGit(replies: Record<string, Reply>): Git & { calls: string[][] } {
  const calls: string[][] = [];
  const git = async (args: readonly string[]): Promise<Reply> => {
    calls.push([...args]);
    return replies[args.join(' ')] ?? fail;
  };
  return Object.assign(git, { calls });
}

const FULL = {
  'rev-parse --is-shallow-repository': ok('false\n'),
  'merge-base origin/main HEAD': ok('abc\n'),
  'diff --name-only --no-renames -z abc': ok('README.md\0apps/mobile/a.ts\0'),
  'ls-files --others --exclude-standard -z': ok('docs/new.md\0'),
};

describe('changedFiles', () => {
  it('diffs against the origin/main merge base without rename detection, plus untracked files', async () => {
    const git = fakeGit(FULL);
    expect(await changedFiles(git)).toEqual(['README.md', 'apps/mobile/a.ts', 'docs/new.md']);
    expect(git.calls).toContainEqual(['diff', '--name-only', '--no-renames', '-z', 'abc']);
  });
  it('does not fall back to a local main', async () => {
    const git = fakeGit({ ...FULL, 'merge-base origin/main HEAD': fail, 'merge-base main HEAD': ok('abc\n') });
    expect(await changedFiles(git)).toBeUndefined();
  });
  it('returns undefined when no base ref resolves', async () => {
    expect(await changedFiles(fakeGit({ ...FULL, 'merge-base origin/main HEAD': fail }))).toBeUndefined();
  });
  it('returns undefined in a shallow clone', async () => {
    expect(await changedFiles(fakeGit({ ...FULL, 'rev-parse --is-shallow-repository': ok('true\n') }))).toBeUndefined();
  });
  it('returns undefined when the diff or untracked listing fails', async () => {
    expect(await changedFiles(fakeGit({ ...FULL, 'diff --name-only --no-renames -z abc': fail }))).toBeUndefined();
    expect(await changedFiles(fakeGit({ ...FULL, 'ls-files --others --exclude-standard -z': fail }))).toBeUndefined();
  });
  it('returns undefined when git throws', async () => {
    expect(await changedFiles(async () => { throw new Error('spawn git ENOENT'); })).toBeUndefined();
  });
});

describe('resolveGateScope', () => {
  it('scopes to the diff when a base resolves', async () => {
    expect(await resolveGateScope(fakeGit(FULL))).toEqual({ desktop: false, mobile: true });
  });
  it('runs both apps when the diff cannot be determined', async () => {
    expect(await resolveGateScope(fakeGit({}))).toEqual({ desktop: true, mobile: true });
    expect(await resolveGateScope(fakeGit({ ...FULL, 'rev-parse --is-shallow-repository': ok('true\n') })))
      .toEqual({ desktop: true, mobile: true });
  });
});

describe('changedFiles against a real repo', () => {
  const sh = (cwd: string): Git => async (args) => {
    const r = await execa('git', [...args], { cwd, reject: false });
    return { exitCode: r.exitCode ?? 1, stdout: r.stdout };
  };
  it('lists both paths of a rename and unquoted non-ASCII names', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-scope-'));
    try {
      const run = async (...a: string[]): Promise<void> => { await execa('git', a, { cwd: dir }); };
      await run('init', '-q', '-b', 'main');
      await run('config', 'user.email', 't@t'); await run('config', 'user.name', 't'); await run('config', 'commit.gpgsign', 'false');
      mkdirSync(join(dir, 'apps/desktop'), { recursive: true });
      writeFileSync(join(dir, 'apps/desktop/a.ts'), 'export const a = 1;\n'.repeat(20));
      await run('add', '.'); await run('commit', '-qm', 'base');
      await run('update-ref', 'refs/remotes/origin/main', 'HEAD');
      await run('checkout', '-q', '-b', 'feat');
      mkdirSync(join(dir, 'docs'));
      await run('mv', 'apps/desktop/a.ts', 'docs/a.ts');
      mkdirSync(join(dir, 'apps/mobile'), { recursive: true });
      writeFileSync(join(dir, 'apps/mobile/caf\u00e9.ts'), 'x');
      const changed = await changedFiles(sh(dir));
      expect(changed).toEqual(expect.arrayContaining(['apps/desktop/a.ts', 'docs/a.ts', 'apps/mobile/caf\u00e9.ts']));
      expect(await resolveGateScope(sh(dir))).toEqual({ desktop: true, mobile: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each(['main', 'master'])('runs both apps in a one-commit repo with no origin (branch %s)', async (branch) => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-scope-'));
    try {
      const run = async (...a: string[]): Promise<void> => { await execa('git', a, { cwd: dir }); };
      await run('init', '-q', '-b', branch);
      await run('config', 'user.email', 't@t'); await run('config', 'user.name', 't'); await run('config', 'commit.gpgsign', 'false');
      writeFileSync(join(dir, 'README.md'), 'x');
      await run('add', '.'); await run('commit', '-qm', 'baseline');
      mkdirSync(join(dir, 'apps/desktop'), { recursive: true });
      writeFileSync(join(dir, 'apps/desktop/a.ts'), 'x');
      await run('add', '.'); await run('commit', '-qm', 'agent change');
      expect(await resolveGateScope(sh(dir))).toEqual({ desktop: true, mobile: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveGateScope with a host-provided list', () => {
  const both = { desktop: true, mobile: true };
  it('uses the list instead of the checkout git', async () => {
    const git = fakeGit({});
    expect(await resolveGateScope(git, JSON.stringify(['docs/a.md']))).toEqual({ desktop: false, mobile: false });
    expect(await resolveGateScope(git, JSON.stringify(['apps/desktop/a.ts']))).toEqual({ desktop: true, mobile: false });
    expect(git.calls).toEqual([]);
  });
  it('runs both apps for an empty or unreadable list', async () => {
    for (const raw of ['[]', '', 'not json', '{"a":1}', '[1]', '[""]']) expect(await resolveGateScope(fakeGit(FULL), raw)).toEqual(both);
  });
  it('without a list behaves as before', async () => {
    expect(await resolveGateScope(fakeGit(FULL), undefined)).toEqual({ desktop: false, mobile: true });
  });
});

describe('gateChangedFilesEnv', () => {
  const setup = async (): Promise<{ dir: string; run: (...a: string[]) => Promise<void> }> => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-env-'));
    const run = async (...a: string[]): Promise<void> => { await execa('git', a, { cwd: dir }); };
    await run('init', '-q', '-b', 'main');
    await run('config', 'user.email', 't@t'); await run('config', 'user.name', 't'); await run('config', 'commit.gpgsign', 'false');
    writeFileSync(join(dir, 'a.txt'), 'x\n');
    await run('add', '.'); await run('commit', '-qm', 'base');
    return { dir, run };
  };
  it('lists renames (both paths), deletions, untracked and non-ASCII files against origin/<base>', async () => {
    const { dir, run } = await setup();
    try {
      await run('update-ref', 'refs/remotes/origin/main', 'HEAD');
      await run('mv', 'a.txt', 'b.txt');
      writeFileSync(join(dir, 'café.md'), 'x');
      const env = await gateChangedFilesEnv(dir, 'main');
      expect(JSON.parse(env[GATE_CHANGED_FILES_ENV]!)).toEqual(expect.arrayContaining(['a.txt', 'b.txt', 'café.md']));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('is empty (fail-safe) with no origin ref, no changes, or a non-repo', async () => {
    const { dir, run } = await setup();
    try {
      expect(await gateChangedFilesEnv(dir, 'main')).toEqual({});
      await run('update-ref', 'refs/remotes/origin/main', 'HEAD');
      expect(await gateChangedFilesEnv(dir, 'main')).toEqual({});
      expect(await gateChangedFilesEnv(join(dir, 'missing'), 'main')).toEqual({});
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
