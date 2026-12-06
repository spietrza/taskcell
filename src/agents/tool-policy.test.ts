import { describe, expect, it } from 'vitest';
import { buildClaudeArgs } from './claude-code.js';
import { ClaudeCodeProvider } from './claude-code.js';
import { CodexProvider } from './codex.js';
import { CursorProvider } from './cursor.js';
import { CustomProvider } from './custom.js';
import { MeridianProvider } from './meridian.js';
import { OpenRouterProvider } from './openrouter.js';
import { PiProvider } from './pi.js';
import { ZaiProvider } from './zai.js';
import { AgentError } from '../core/errors.js';
import type { AgentProvider, AgentRunInput, ToolPolicy } from './provider.js';
import type { IsolatedSandboxProvider } from '../sandbox/provider.js';

async function commands(provider: AgentProvider, toolPolicy: ToolPolicy, exitCode = 0): Promise<{ cmds: string[]; error?: unknown }> {
  const cmds: string[] = [];
  const sandbox = {
    exec: async (command: string) => {
      cmds.push(command);
      return { stdout: '', stderr: exitCode === 0 ? '' : 'EACCES', exitCode };
    },
  } as unknown as IsolatedSandboxProvider;
  const input: AgentRunInput = { prompt: 'p', sandbox, workdir: '/workspace', home: '/root', toolPolicy };
  try {
    for await (const turn of provider.run(input)) void turn;
  } catch (error) {
    return { cmds, error };
  }
  return { cmds };
}

const custom = new CustomProvider({ name: 'p', baseUrl: 'https://x.example.com' });

describe('buildClaudeArgs toolPolicy', () => {
  it('read-only emits --tools with only Read, Grep, Glob and Skill (no Bash, Write, Edit)', () => {
    const args = buildClaudeArgs({ toolPolicy: 'read-only' } as AgentRunInput);
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,Skill');
  });
  it('none emits an empty --tools; full emits none', () => {
    const none = buildClaudeArgs({ toolPolicy: 'none' } as AgentRunInput);
    expect(none[none.indexOf('--tools') + 1]).toBe('');
    expect(buildClaudeArgs({} as AgentRunInput)).not.toContain('--tools');
  });
});

describe('every agent enforces the tool policy or refuses before exec', () => {
  const claudeFamily: [string, AgentProvider][] = [
    ['claude-code', new ClaudeCodeProvider()],
    ['zai', new ZaiProvider()],
    ['openrouter', new OpenRouterProvider()],
    ['meridian', new MeridianProvider()],
    ['custom', custom],
  ];
  for (const policy of ['read-only', 'none'] as const) {
    for (const [name, provider] of claudeFamily) {
      it(`${name} passes --tools for ${policy}`, async () => {
        const { cmds } = await commands(provider, policy);
        expect(cmds.join('\n')).toContain(policy === 'read-only' ? "'--tools' 'Read,Grep,Glob,Skill'" : "'--tools' ''");
      });
    }
  }

  it('codex never runs --sandbox read-only (bwrap cannot create namespaces in the container)', async () => {
    for (const policy of ['full', 'read-only'] as const) {
      const all = (await commands(new CodexProvider(), policy)).cmds.join('\n');
      expect(all).toContain("'--sandbox' 'danger-full-access'");
      expect(all).not.toContain("'--sandbox' 'read-only'");
    }
  });

  it('cursor read-only allows only Read and denies Shell and Write', async () => {
    const setup = (await commands(new CursorProvider(), 'read-only')).cmds[0];
    expect(setup).toContain('allow:["Read(**)"],deny:["Shell(*)","Write(**)"]');
  });

  it('cursor read-only throws AgentError when its setup fails, before running the agent', async () => {
    const { cmds, error } = await commands(new CursorProvider(), 'read-only', 1);
    expect(error).toBeInstanceOf(AgentError);
    expect(String(error)).toMatch(/could not write its read-only permissions \(exit 1\)/);
    expect(cmds).toHaveLength(1);
  });

  it('cursor full keeps its setup best-effort: a failed setup still runs the agent', async () => {
    const { cmds } = await commands(new CursorProvider(), 'full', 1);
    expect(cmds).toHaveLength(2);
  });

  it('full keeps codex and cursor access', async () => {
    expect((await commands(new CodexProvider(), 'full')).cmds.join('\n')).toContain('danger-full-access');
    expect((await commands(new CursorProvider(), 'full')).cmds[0]).toContain('allow:["Shell(*)","Read(**)","Write(**)"],deny:[]');
  });

  const refusals: [string, AgentProvider, ToolPolicy][] = [
    ['codex none', new CodexProvider(), 'none'],
    ['cursor none', new CursorProvider(), 'none'],
    ['pi read-only', new PiProvider(), 'read-only'],
  ];
  for (const [name, provider, policy] of refusals) {
    it(`${name} throws AgentError before sandbox.exec`, async () => {
      const { cmds, error } = await commands(provider, policy);
      expect(error).toBeInstanceOf(AgentError);
      expect(cmds).toEqual([]);
    });
  }
});
