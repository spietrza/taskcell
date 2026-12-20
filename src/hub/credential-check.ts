// One-shot check of a Claude credential against Anthropic at save time. Uses count_tokens: authenticated, free, no generation.
import type { AccountType } from '../wire.js';

export type CredentialCheck = 'accepted' | 'refused' | 'unreachable';
export type CheckClaudeCredential = (type: AccountType, value: string) => Promise<CredentialCheck>;

const URL = 'https://api.anthropic.com/v1/messages/count_tokens';
/** Mirrors OAUTH_BETA in src/sandbox/llm-proxy-rewrite.mjs. */
const OAUTH_BETA = 'oauth-2025-04-20';

/** `refused` only on a 401/403 from Anthropic; any other outcome (network error, 5xx, 429, a gateway type we cannot reach) never blocks a save. */
export const checkClaudeCredential: CheckClaudeCredential = async (type, value) => {
  if (type === 'auth-token') return 'unreachable';
  const auth: Record<string, string> = type === 'subscription' ? { authorization: `Bearer ${value}`, 'anthropic-beta': OAUTH_BETA } : { 'x-api-key': value };
  try {
    const res = await fetch(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...auth },
      body: JSON.stringify({ model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hi' }] }),
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 401 || res.status === 403) return 'refused';

    return res.ok ? 'accepted' : 'unreachable';
  } catch {
    return 'unreachable';
  }
};
