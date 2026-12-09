// The hub's own GitHub credential for the Local hub's PR loop. With a GitHub App configured: a fresh installation token
// per call (they expire after 1 hour; see src/core/push-token.ts), scoped to the one repo, revoked when the call returns.
// Else the hub's TASKCELL_PUSH_TOKEN, else whatever `gh` is signed in as. The token only rides that call's environment.
import { readEnv } from '../core/env.js';
import { pushToken, releaseToken } from '../core/push-token.js';
import { defaultGhRunner, type GhRunner } from '../tasks/github.js';

/** What the loop does with the token: PR review/revise/labels, and issue labels and comments for the resume sweep. */
const LOOP_PERMISSIONS = { contents: 'write', pull_requests: 'write', issues: 'write' };

const appConfigured = (env: NodeJS.ProcessEnv): boolean => (env.TASKCELL_APP_CLIENT_ID ?? '') !== '';

export function hubGhRunner(repoSlug: string, env: NodeJS.ProcessEnv = process.env, base: GhRunner = defaultGhRunner): GhRunner {
  return async (args, extraEnv, opts) => {
    const token = await pushToken(repoSlug, { env, permissions: LOOP_PERMISSIONS, warn: () => undefined });
    try {
      return await base(args, token !== undefined ? { ...extraEnv, GH_TOKEN: token } : extraEnv, opts);
    } finally {
      await releaseToken(token);
    }
  };
}

/**
 * A user identity for the CI watch, whose `needs revision` the reviser only trusts from a person: TASKCELL_PUSH_TOKEN
 * when set, else the ambient `gh` login. Never the App token (a bot's request would be ignored).
 */
export function userGhRunner(env: NodeJS.ProcessEnv = process.env, base: GhRunner = defaultGhRunner): GhRunner {
  const pat = readEnv('TASKCELL_PUSH_TOKEN', env);
  return (args, extraEnv, opts) => base(args, pat ? { ...extraEnv, GH_TOKEN: pat } : extraEnv, opts);
}

/** The login the hub posts as through {@link hubGhRunner}: `<slug>[bot]` for an App (TASKCELL_APP_SLUG), else the token's user. Undefined when unknown. */
export async function hubIdentity(gh: GhRunner, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (appConfigured(env)) {
    const slug = readEnv('TASKCELL_APP_SLUG', env)?.trim();
    return slug ? `${slug}[bot]` : undefined;
  }
  const login = (await gh(['api', 'user', '--jq', '.login']).catch(() => '')).trim();
  return login !== '' ? login : undefined;
}
