import { describe, expect, it } from 'vitest';
import { CliUsageError } from '../core/errors.js';
import { agentAuthFromEnv } from '../agents/auth.js';
import { selectAgents } from '../agents/registry.js';
import { checkRunEnvironment, openRunEnvironment, readOnlyRunEnvRequest, refuseLlmProxyWithoutPrimarySidecar } from './run-environment.js';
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

/** A JWT-shaped id_token carrying `claims` — only the payload is read. */
const idToken = (claims: unknown): string => `e30.${Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')}.sig`;
const chatgptAuthJson = JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: { access_token: 'real-access', refresh_token: 'real-refresh', account_id: 'acct-1', id_token: idToken({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' } }) },
});

describe('readOnlyRunEnvRequest', () => {
  it.each([
    ['an API key', { CODEX_API_KEY: 'sk-real' }, 'sk-real'],
    ['a ChatGPT-plan auth.json', { CODEX_AUTH_JSON: chatgptAuthJson }, 'real-access'],
  ])('codex on %s: forces the LLM proxy, and the sandbox gets no real credential', (_n, env, secret) => {
    const forced = readOnlyRunEnvRequest(req({ choice: { provider: 'codex' }, env }));
    expect(forced).toMatchObject({ llmProxy: true, reviewOnly: true });
    // What the session then injects into the sandbox under that proxy mode.
    const { secrets, proxySecrets } = selectAgents(forced.choice, env, { proxyMode: forced.llmProxy });
    expect(secrets['CODEX_AUTH_JSON']).toBeUndefined();
    expect(secrets['OPENAI_API_KEY']).toBeUndefined();
    expect(JSON.stringify(secrets)).not.toContain(secret);
    expect(JSON.stringify(proxySecrets)).toContain(secret);
  });

  it.each([
    ['a non-ChatGPT auth.json', { CODEX_AUTH_JSON: '{"OPENAI_API_KEY":"sk"}' }, /not a ChatGPT-plan credential/],
    ['no credential', {}, /needs CODEX_API_KEY or OPENAI_API_KEY/],
  ])('codex on %s: throws, naming the reason, before any sandbox starts', (_n, env, reason) => {
    expect(() => readOnlyRunEnvRequest(req({ choice: { provider: 'codex' }, env }))).toThrow(CliUsageError);
    expect(() => readOnlyRunEnvRequest(req({ choice: { provider: 'codex' }, env }))).toThrow(reason);
  });

  it('leaves every other provider unchanged', () => {
    for (const provider of [undefined, 'claude', 'cursor', 'zai']) {
      const r = req({ choice: provider !== undefined ? { provider } : {}, env: {} });
      expect(readOnlyRunEnvRequest(r)).toBe(r);
    }
  });
});
