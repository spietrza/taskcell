import { describe, expect, it } from 'vitest';
import { AgentError } from './errors.js';
import { classifyPrimaryFailure, emitFallbackWarning, fallbackReviewNote, primaryFailureReason, outcomeFallbackNote } from './primary-failure.js';

const CODEX_REFRESH = 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';

describe('classifyPrimaryFailure', () => {
  it('a Codex refresh-token failure is a credential problem', () => {
    expect(classifyPrimaryFailure(new AgentError(CODEX_REFRESH))).toBe('auth');
    expect(classifyPrimaryFailure(new AgentError('unexpected status 401 Unauthorized'))).toBe('auth');
  });
  it('a limit and an outage stay distinct', () => {
    expect(classifyPrimaryFailure(new AgentError('429 Too Many Requests'))).toBe('limit');
    expect(classifyPrimaryFailure(new AgentError('connection reset'))).toBe('error');
  });
});

describe('fallbackReviewNote', () => {
  it('names the failed provider and the Codex fix for an auth failure', () => {
    const note = fallbackReviewNote({ provider: 'codex', kind: 'auth' }, 'claude');
    expect(note).toContain('codex');
    expect(note).toContain('claude');
    expect(note).toContain('`codex login`');
    expect(note).toContain('`CODEX_AUTH_JSON`');
  });
  it('gives a generic reason for a non-auth failure', () => {
    const note = fallbackReviewNote({ provider: 'codex', kind: 'error' }, 'claude');
    expect(note).toContain('codex failed');
    expect(note).not.toContain('codex login');
    expect(primaryFailureReason({ provider: 'codex', kind: 'limit' })).toContain('limit');
  });
});

describe('emitFallbackWarning', () => {
  it('prints a single-line ::warning:: annotation', () => {
    const lines: string[] = [];
    emitFallbackWarning('a\nb 100%', (l) => lines.push(l));
    expect(lines).toEqual(['::warning::a%0Ab 100%25']);
  });
});

describe('credential wording variants', () => {
  it.each([
    'codex: refresh token expired, sign in again',
    'error: refresh_token was revoked',
    'POST https://chatgpt.com/backend-api/codex/responses failed: HTTP 401 Unauthorized',
    'HTTP/1.1 401 Unauthorized',
  ])('classifies %s as a credential problem', (m) => expect(classifyPrimaryFailure(new AgentError(m))).toBe('auth'));
  it('a gh 401 or a test assertion is not one', () => {
    expect(classifyPrimaryFailure(new AgentError('gh: HTTP 401: Bad credentials'))).toBe('error');
    expect(classifyPrimaryFailure(new AgentError('fetch failed: 401 Unauthorized from the test server'))).toBe('error');
  });
});

describe('the run summary line', () => {
  it('is the exact note the review comment carries, for an auth failure too', async () => {
    const { renderStepSummary } = await import('./step-summary.js');
    const result = { taskId: 't', finalText: '', completed: true, turns: 1, durationMs: 1 } as never;
    const md = renderStepSummary({ taskId: 't', flow: 'f', provider: 'codex', exit: 'completed', outcomes: [{ name: 'reviewer', result, providerName: 'claude', primaryFailed: 'codex', primaryAuthRefused: 'codex' }] });
    const note = fallbackReviewNote({ provider: 'codex', kind: 'auth' }, 'claude');
    expect(md).toContain(`- Notice: ${note}`);
    expect(md.split('\n').filter((l) => l.startsWith('- Notice:'))).toHaveLength(1);
  });
});

describe('a fallback that failed after a skipped primary', () => {
  it('is named as the cause of an error', () => {
    const note = outcomeFallbackNote({ primaryFailed: 'claude', providerName: 'codex', fallbackErrored: true });
    expect(note).toContain('codex failed (outage');
    expect(note).not.toContain('claude failed (outage');
  });
});
