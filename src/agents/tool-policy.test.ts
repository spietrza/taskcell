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

async function commands(provider: AgentProvider, toolPolicy: ToolPolicy): Promise<{ cmds: string[]; error?: unknown }> {
  const cmds: string[] = [];
  const sandbox = {
    exec: async (command: string) => {
      cmds.push(command);
      return { stdout: '', stderr: '', exitCode: 0 };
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
  it('read-only emits --tools with only Read, Grep, Glob', () => {
    const args = buildClaudeArgs({ toolPolicy: 'read-only' } as AgentRunInput);
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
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
        expect(cmds.join('\n')).toContain(policy === 'read-only' ? "'--tools' 'Read,Grep,Glob'" : "'--tools' ''");
      });
    }
  }

  it('codex read-only uses the read-only sandbox, never danger-full-access', async () => {
    const { cmds } = await commands(new CodexProvider(), 'read-only');
    const all = cmds.join('\n');
    expect(all).toContain("'--sandbox' 'read-only'");
    expect(all).not.toContain('danger-full-access');
  });

  it('cursor read-only writes no Shell or Write permission', async () => {
    const { cmds } = await commands(new CursorProvider(), 'read-only');
    const all = cmds.join('\n');
    expect(all).toContain('Read(**)');
    expect(all).not.toContain('Shell(*)');
    expect(all).not.toContain('Write(**)');
  });

  it('full keeps codex and cursor access', async () => {
    expect((await commands(new CodexProvider(), 'full')).cmds.join('\n')).toContain('danger-full-access');
    expect((await commands(new CursorProvider(), 'full')).cmds.join('\n')).toContain('Shell(*)');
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
