// The hub's own GitHub credential for the Local hub's PR loop. With a GitHub App configured: a fresh installation token
// per call (they expire after 1 hour; see src/core/push-token.ts), scoped to the one repo, revoked when the call returns.
// Else the hub's TASKCELL_PUSH_TOKEN, else whatever `gh` is signed in as. The token only rides that call's environment.
import { readEnv } from '../core/env.js';
import { appSlug, pushToken, releaseToken } from '../core/push-token.js';
import { defaultGhRunner, type GhRunner } from '../tasks/github.js';

/** Issue pick-up and the resume sweep also edit issue labels and comments: more than the documented App grants (no Issues). */
const ISSUE_PERMISSIONS = { issues: 'write', pull_requests: 'write' };

const appConfigured = (env: NodeJS.ProcessEnv): boolean => (env.TASKCELL_APP_CLIENT_ID ?? '') !== '';

/**
 * PR calls (default): the App token with the push permissions the documented App has (Contents and Pull requests), else
 * TASKCELL_PUSH_TOKEN, else the ambient login. `issues`: an App token with Issues access when the App has it, else
 * TASKCELL_PUSH_TOKEN (when it carries Issues access), else the ambient `gh` login.
 */
export function hubGhRunner(repoSlug: string, env: NodeJS.ProcessEnv = process.env, base: GhRunner = defaultGhRunner, opts: { issues?: boolean; permissions?: Record<string, string> } = {}): GhRunner {
  const issues = opts.issues === true;
  // An App that cannot grant Issues is not asked again on every call of this runner (one sweep).
  let noAppIssues = false;
  return async (args, extraEnv, runOpts) => {
    let token: string | undefined;
    if (issues) {
      const pat = readEnv('TASKCELL_PUSH_TOKEN', env) || undefined;
      if (!appConfigured(env) || noAppIssues) {
        token = pat;
      } else {
        // pushToken itself falls back to the PAT when the mint fails, and throws without one (then: the ambient login).
        token = (await pushToken(repoSlug, { env, permissions: ISSUE_PERMISSIONS, warn: () => undefined }).catch(() => undefined)) ?? pat;
        if (token === pat) noAppIssues = true;
      }
    } else {
      token = await pushToken(repoSlug, { env, warn: () => undefined, ...(opts.permissions !== undefined ? { permissions: opts.permissions } : {}) });
    }
    try {
      return await base(args, token !== undefined ? { ...extraEnv, GH_TOKEN: token } : extraEnv, runOpts);
    } finally {
      await releaseToken(token);
    }
  };
}

/** The CI watch as the App: it posts the comment and label (Pull requests write) and reads required checks (Checks and Commit statuses read). */
export const CI_WATCH_PERMISSIONS = { pull_requests: 'write', checks: 'read', statuses: 'read' };

/**
 * A user identity for the CI watch, whose `needs revision` the reviser only trusts from a person: TASKCELL_PUSH_TOKEN
 * when set, else the ambient `gh` login. Never the App token (a bot's request would be ignored).
 */
export function userGhRunner(env: NodeJS.ProcessEnv = process.env, base: GhRunner = defaultGhRunner): GhRunner {
  const pat = readEnv('TASKCELL_PUSH_TOKEN', env);
  return (args, extraEnv, opts) => base(args, pat ? { ...extraEnv, GH_TOKEN: pat } : extraEnv, opts);
}

/** App slugs resolved from `GET /app`, per client id: they do not change while the hub runs. */
const resolvedSlugs = new Map<string, string>();

/**
 * The login the hub posts as through {@link hubGhRunner}: `<slug>[bot]` for an App (TASKCELL_APP_SLUG, else resolved from
 * the App's own credentials and cached), else the token's user. Undefined when no user is known; throws when an App is
 * configured but its slug cannot be resolved (the caller must not treat the App's own PRs as strangers').
 */
export async function hubIdentity(gh: GhRunner, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (appConfigured(env)) {
    const configured = readEnv('TASKCELL_APP_SLUG', env)?.trim();
    if (configured) return `${configured}[bot]`;
    const clientId = env.TASKCELL_APP_CLIENT_ID!;
    const slug = resolvedSlugs.get(clientId) ?? (await appSlug({ env }));
    resolvedSlugs.set(clientId, slug);
    return `${slug}[bot]`;
  }
  const login = (await gh(['api', 'user', '--jq', '.login']).catch(() => '')).trim();
  return login !== '' ? login : undefined;
}
