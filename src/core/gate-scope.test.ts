import { describe, expect, it } from 'vitest';
import { changedFiles, gateScope, resolveGateScope, type Git } from './gate-scope.js';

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
  'diff --name-only --no-renames abc': ok('README.md\napps/mobile/a.ts\n'),
  'ls-files --others --exclude-standard': ok('docs/new.md\n'),
};

describe('changedFiles', () => {
  it('diffs against the origin/main merge base without rename detection, plus untracked files', async () => {
    const git = fakeGit(FULL);
    expect(await changedFiles(git)).toEqual(['README.md', 'apps/mobile/a.ts', 'docs/new.md']);
    expect(git.calls).toContainEqual(['diff', '--name-only', '--no-renames', 'abc']);
  });
  it('falls back to local main when origin/main is missing', async () => {
    const git = fakeGit({
      ...FULL,
      'merge-base origin/main HEAD': fail,
      'merge-base main HEAD': ok('abc\n'),
    });
    expect(await changedFiles(git)).toEqual(['README.md', 'apps/mobile/a.ts', 'docs/new.md']);
  });
  it('returns undefined when no base ref resolves', async () => {
    expect(await changedFiles(fakeGit({ ...FULL, 'merge-base origin/main HEAD': fail }))).toBeUndefined();
  });
  it('returns undefined in a shallow clone', async () => {
    expect(await changedFiles(fakeGit({ ...FULL, 'rev-parse --is-shallow-repository': ok('true\n') }))).toBeUndefined();
  });
  it('returns undefined when the diff or untracked listing fails', async () => {
    expect(await changedFiles(fakeGit({ ...FULL, 'diff --name-only --no-renames abc': fail }))).toBeUndefined();
    expect(await changedFiles(fakeGit({ ...FULL, 'ls-files --others --exclude-standard': fail }))).toBeUndefined();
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
