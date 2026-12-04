import { describe, expect, it } from 'vitest';
import { CliUsageError } from '../core/errors.js';
import { agentAuthFromEnv } from '../agents/auth.js';
import { checkRunEnvironment, openRunEnvironment, refuseLlmProxyWithoutPrimarySidecar } from './run-environment.js';
import type { RunEnvRequest } from './run-environment.js';

const req = (over: Partial<RunEnvRequest> & Pick<RunEnvRequest, 'choice'>): RunEnvRequest => ({ egress: false, llmProxy: false, ...over });

describe('refuseLlmProxyWithoutPrimarySidecar', () => {
  const env = { CODEX_API_KEY: 'k' };
  it('refuses a codex-only choice under --llm-proxy with the review-commands-only message', () => {
    expect(() => refuseLlmProxyWithoutPrimarySidecar(req({ choice: { provider: 'codex' }, llmProxy: true, env }))).toThrow(
      new CliUsageError('--llm-proxy with --provider codex is supported on review commands only for now'),
    );
  });

  it('passes without --llm-proxy, on review commands, or when a primary sidecar runs', () => {
    expect(() => refuseLlmProxyWithoutPrimarySidecar(req({ choice: { provider: 'codex' }, env }))).not.toThrow();
    expect(() => refuseLlmProxyWithoutPrimarySidecar(req({ choice: { provider: 'codex' }, llmProxy: true, reviewOnly: true, env }))).not.toThrow();
    expect(() => refuseLlmProxyWithoutPrimarySidecar(req({ choice: { provider: 'codex', reviewProvider: 'claude' }, llmProxy: true, env }))).not.toThrow();
  });
});

describe('openRunEnvironment', () => {
  it('direct mode: resolves auth and a no-op sandbox', async () => {
    const env = { CLAUDE_CODE_OAUTH_TOKEN: 't' };
    const opened = await openRunEnvironment(req({ choice: {}, env }));
    expect(opened.auth).toEqual({ mode: 'subscription', token: 't' });
    expect(opened.sandbox.proxyMode).toBe(false);
    await opened.close();
  });

  it('throws on a missing credential and on a refused --llm-proxy choice', async () => {
    await expect(openRunEnvironment(req({ choice: {}, env: {} }))).rejects.toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
    await expect(openRunEnvironment(req({ choice: { provider: 'codex' }, llmProxy: true, env: { CODEX_API_KEY: 'k' } }))).rejects.toThrow(/review commands only/);
  });
});

describe('checkRunEnvironment', () => {
  const find = (checks: ReturnType<typeof checkRunEnvironment>, name: string): boolean | undefined => checks.find((c) => c.name.startsWith(name))?.ok;

  it('llm auth follows the credential the run needs', () => {
    expect(find(checkRunEnvironment(req({ choice: {}, env: {} })), 'llm auth')).toBe(false);
    expect(find(checkRunEnvironment(req({ choice: {}, env: { ANTHROPIC_API_KEY: 'k' } })), 'llm auth')).toBe(true);
    expect(find(checkRunEnvironment(req({ choice: { provider: 'codex' }, env: {} })), 'llm auth')).toBe(true);
    expect(find(checkRunEnvironment(req({ choice: { provider: 'codex' }, llmProxy: true, env: {} })), 'llm auth')).toBe(false);
    expect(find(checkRunEnvironment(req({ choice: { provider: 'codex' }, llmProxy: true, reviewOnly: true, env: { CODEX_API_KEY: 'k' } })), 'llm auth')).toBe(true);
    expect(find(checkRunEnvironment(req({ choice: { provider: 'zai' }, env: {} })), 'llm auth')).toBe(false);
  });

  it('agrees with the run on a repeated subscription token', () => {
    // The count preflight reports must be the number of tokens the run rotates through.
    const runTokens = (env: NodeJS.ProcessEnv): number => {
      const auth = agentAuthFromEnv({}, env);
      return auth?.mode === 'subscription' ? (auth.tokens ?? [auth.token]).length : 0;
    };
    const reported = (env: NodeJS.ProcessEnv): string[] => checkRunEnvironment(req({ choice: {}, env })).map((c) => `${c.name}|${c.ok}`);
    const repeated = { CLAUDE_CODE_OAUTH_TOKEN: 'a\na\n' };
    expect(runTokens(repeated)).toBe(1);
    expect(reported(repeated)).toEqual(['llm auth|true', 'llm auth tokens (1)|true']);
    const mixed = { CLAUDE_CODE_OAUTH_TOKEN: 'a\nb\na' };
    expect(runTokens(mixed)).toBe(2);
    expect(reported(mixed)).toEqual(['llm auth|true', 'llm auth tokens (2)|true']);
  });

  it('flags whitespace inside a token and counts distinct tokens', () => {
    expect(checkRunEnvironment(req({ choice: {}, env: { CLAUDE_CODE_OAUTH_TOKEN: 'a b' } })).find((c) => c.name === 'llm auth tokens')?.ok).toBe(false);
    expect(find(checkRunEnvironment(req({ choice: {}, env: { CLAUDE_CODE_OAUTH_TOKEN: 'a\nb' } })), 'llm auth tokens (2)')).toBe(true);
  });
});
