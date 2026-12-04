import { mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { IsolatedSandboxProvider } from '../sandbox/provider.js';
import { CAPTURE_USER, demoCaptureUrl, gitHostScreens, sandboxCapture, screensForFiles, screensSection, SCREENS_BRANCH, type CapturedImage, type ScreensDeps } from './ui-screens.js';

const png = (side: 'before' | 'after', screen: string, width: number): CapturedImage => ({ side, screen, width, path: '/tmp/x.png' });

const deps = (over: Partial<ScreensDeps> = {}): ScreensDeps => ({
  headDir: '/head',
  baseCheckout: async () => ({ dir: '/base', cleanup: async () => {} }),
  capture: async (_d, screens) => screens.flatMap((s) => [1000, 1600].map((w) => png('after', s.screen, w))),
  host: async (imgs) => Object.fromEntries(imgs.map((i) => [`${i.side}-${i.screen}-${i.width}.png`, `https://x/${i.side}-${i.screen}-${i.width}.png`])),
  ...over,
});

describe('screensForFiles', () => {
  it('maps feature folders to screens', () => {
    expect(screensForFiles(['apps/desktop/src/features/fleet/Runs.tsx', 'apps/desktop/src/features/board/a.tsx', 'src/x.ts'])).toEqual([{ screen: 'board' }, { screen: 'runs' }]);
    // features/task renders on the task screen (Inspector's TaskDraftScreen), not the board.
    expect(screensForFiles(['apps/desktop/src/features/task/TaskDraft.tsx'])).toEqual([{ screen: 'task' }]);
  });
  it('falls back to Home for shared UI and none for non-UI', () => {
    expect(screensForFiles(['apps/desktop/src/ui/Button.tsx'])).toEqual([{ screen: 'home' }]);
    expect(screensForFiles(['src/core/a.ts', 'README.md'])).toEqual([]);
  });
});

describe('demoCaptureUrl', () => {
  it('only opens the local dev server in demo mode', () => {
    expect(demoCaptureUrl('http://127.0.0.1:1420/', 'runs')).toBe('http://127.0.0.1:1420/?demo=1&screen=runs');
    expect(demoCaptureUrl('http://localhost:1420/', 'home')).toBe('http://localhost:1420/?demo=1');
  });
  it('never points at a non-demo hub', () => {
    for (const u of ['https://hub.example.com/', 'http://10.0.0.5:7777/', 'http://localhost.evil.com/', 'http://127.0.0.1:7777/#token=abc', 'http://user:pw@localhost/']) {
      expect(() => demoCaptureUrl(u, 'home')).toThrow(/non-demo/);
    }
  });
});

describe('screensSection', () => {
  it('is undefined, and captures nothing, without UI changes', async () => {
    const capture = vi.fn();
    expect(await screensSection(['src/a.ts'], deps({ capture }))).toBeUndefined();
    expect(capture).not.toHaveBeenCalled();
  });
  it('renders before/after rows', async () => {
    const out = (await screensSection(['apps/desktop/src/features/fleet/a.tsx'], deps()))!;
    expect(out).toContain('## Screens');
    expect(out).toContain('runs 1000px');
    expect(out).toContain('![before runs 1600px](https://x/before-runs-1600.png)');
    expect(out).toContain('![after runs 1000px](https://x/after-runs-1000.png)');
  });
  it('reports a failed capture instead of throwing', async () => {
    const out = await screensSection(['apps/desktop/src/App.tsx'], deps({ capture: async () => { throw new Error('chromium missing'); } }));
    expect(out).toBe('## Screens\n\nScreenshots unavailable: chromium missing');
  });
});

describe('sandboxCapture', () => {
  it('runs the dev server and Playwright inside the sandbox, only on demo URLs', async () => {
    const execs: { command: string; input?: string; loginShell?: boolean; user?: string }[] = [];
    const sandbox = {
      exec: async (command: string, o?: { input?: string; loginShell?: boolean; user?: string }) => { execs.push({ command, ...o }); return { stdout: '', stderr: '', exitCode: 0 }; },
      copyFileOut: async () => {},
    } as unknown as IsolatedSandboxProvider;
    const imgs = await sandboxCapture(sandbox)('/workspace', [{ screen: 'runs' }, { screen: 'home' }]);
    expect(imgs).toHaveLength(4);
    expect(execs).toHaveLength(1);
    const urls = [...execs[0]!.command.matchAll(/http:\/\/[^"\\]+/g)].map((m) => m[0]);
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) {
      const url = new URL(u);
      expect(url.hostname).toBe('127.0.0.1');
      expect(url.searchParams.get('demo')).toBe('1');
    }
    // The script waits for the server before the first goto.
    expect(execs[0]!.input).toContain('the dev server never came up');
    // PR code runs without the secrets wrap (non-login shell) and with a scrubbed environment.
    expect(execs[0]!.loginShell).toBe(false);
    expect(execs[0]!.command).toMatch(/^exec env -i PATH="\$PATH" HOME=\/tmp\/taskcell-capture\/home sh -c /);
    // ...as a user other than the run user, so the secrets file is unreadable; and it refuses to run if not.
    expect(execs[0]!.user).toBe(CAPTURE_USER);
    expect(CAPTURE_USER).toBe('65534:65534');
    expect(execs[0]!.command).toContain('if [ -r /run/vanguard/secrets.env ] || [ -r /proc/1/environ ]; then');
    // Vite keeps its cache outside the run user's tree, and loads the config without a temp file in it.
    expect(execs[0]!.command).toContain('configLoader: "runner"');
    expect(execs[0]!.command).toContain('/tmp/taskcell-capture/vite-cache');
    // Drives the browser the sandbox image installs.
    expect(execs[0]!.input).toContain("executablePath: '/usr/bin/chromium'");
    expect(await readFile(new URL('../../docker/Dockerfile', import.meta.url), 'utf8')).toMatch(/apt-get install[^\n]* chromium /);
  });
  it('turns a failing sandbox command into an error carrying its last line', async () => {
    const sandbox = { exec: async () => ({ stdout: '', stderr: 'a\nno chromium', exitCode: 1 }), copyFileOut: async () => {} } as unknown as IsolatedSandboxProvider;
    await expect(sandboxCapture(sandbox)('/workspace', [{ screen: 'home' }])).rejects.toThrow('no chromium');
  });
});

describe('gitHostScreens', () => {
  it('pushes one branch with the push token and links by commit SHA', async () => {
    const calls: { args: string[]; env?: Record<string, string> }[] = [];
    const run = async (_f: string, args: string[], _c: string, env?: Record<string, string>): Promise<string> => {
      calls.push({ args, ...(env !== undefined ? { env } : {}) });
      if (args[0] === 'fetch') throw new Error('no branch yet');
      if (args[0] === 'remote') return 'https://github.com/o/r.git\n';
      return 'abc123\n';
    };
    const img = join(await mkdtemp(join(tmpdir(), 'shots-')), 'a.png');
    await writeFile(img, 'png');
    const urls = await gitHostScreens({ repoDir: '/r', runId: 'o/r#7', tokenProvider: async () => 'TOK', run })([{ side: 'after', screen: 'home', width: 1000, path: img }]);
    expect(urls['after-home-1000.png']).toBe('https://github.com/o/r/blob/abc123/o-r-7/after-home-1000.png?raw=true');
    const push = calls.find((c) => c.args[0] === 'push')!;
    expect(push.args).toContain(`abc123:refs/heads/${SCREENS_BRANCH}`);
    expect(calls.find((c) => c.args[0] === 'hash-object')!.args).toContain(img);
    expect(Object.values(push.env ?? {})).toContain(`AUTHORIZATION: basic ${Buffer.from('x-access-token:TOK').toString('base64')}`);
  });
  it('refuses a symlinked screenshot before hashing or pushing anything', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shots-'));
    await writeFile(join(dir, 'secret'), 'host secret');
    await symlink(join(dir, 'secret'), join(dir, 'home-1000.png'));
    const run = vi.fn(async () => '');
    await expect(gitHostScreens({ repoDir: '/r', runId: 'r', run })([{ side: 'after', screen: 'home', width: 1000, path: join(dir, 'home-1000.png') }])).rejects.toThrow(/not a regular file/);
    expect(run).not.toHaveBeenCalled();
  });
});
