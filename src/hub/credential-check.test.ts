import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkClaudeCredential } from './credential-check.js';

const stub = (impl: () => Promise<Response>) => vi.stubGlobal('fetch', vi.fn(impl));
afterEach(() => vi.unstubAllGlobals());

describe('checkClaudeCredential', () => {
  it('accepts a token Anthropic lets through, with the scheme for its type', async () => {
    stub(async () => new Response('{}', { status: 200 }));
    expect(await checkClaudeCredential('api-key', 'k')).toBe('accepted');
    expect(await checkClaudeCredential('subscription', 't')).toBe('accepted');
    const calls = vi.mocked(fetch).mock.calls;
    for (const c of calls) {
      expect(c[0]).toBe('https://api.anthropic.com/v1/messages/count_tokens');
      expect(c[1]!.method).toBe('POST');
      expect(c[1]!.redirect).toBe('error');
    }
    expect((calls[0]![1]!.headers as Record<string, string>)['x-api-key']).toBe('k');
    expect((calls[1]![1]!.headers as Record<string, string>).authorization).toBe('Bearer t');
  });
  it('refuses on 401', async () => {
    stub(async () => new Response('{}', { status: 401 }));
    expect(await checkClaudeCredential('subscription', 'bad')).toBe('refused');
  });
  it('treats a 403 (permission), 404 or 400 as inconclusive, not accepted', async () => {
    stub(async () => new Response('{}', { status: 403 }));
    expect(await checkClaudeCredential('api-key', 'k')).toBe('unreachable');
    stub(async () => new Response('{}', { status: 404 }));
    expect(await checkClaudeCredential('api-key', 'k')).toBe('unreachable');
    stub(async () => new Response('{}', { status: 400 }));
    expect(await checkClaudeCredential('api-key', 'k')).toBe('unreachable');
  });
  it('is unreachable on a network error or 5xx', async () => {
    stub(async () => { throw new Error('offline'); });
    expect(await checkClaudeCredential('api-key', 'k')).toBe('unreachable');
    stub(async () => new Response('', { status: 503 }));
    expect(await checkClaudeCredential('api-key', 'k')).toBe('unreachable');
  });
});
