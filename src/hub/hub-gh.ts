// The hub's own GitHub credential for the Local hub's PR loop. With a GitHub App configured: a fresh installation token
// per call (they expire after 1 hour; see src/core/push-token.ts), scoped to the one repo, revoked when the call returns.
// Else the hub's TASKCELL_PUSH_TOKEN, else whatever `gh` is signed in as. The token only rides that call's environment.
import { readEnv } from '../core/env.js';
import { pushToken, releaseToken } from '../core/push-token.js';
import { defaultGhRunner, type GhRunner } from '../tasks/github.js';

/** Issue pick-up and the resume sweep also edit issue labels and comments: more than the documented App grants (no Issues). */
const ISSUE_PERMISSIONS = { issues: 'write', pull_requests: 'write' };
/** The CI watch on the App: required checks (check runs and commit statuses) besides commenting and labelling PRs. */
const CI_PERMISSIONS = { pull_requests: 'write', checks: 'read', statuses: 'read' };

const appConfigured = (env: NodeJS.ProcessEnv): boolean => (env.TASKCELL_APP_CLIENT_ID ?? '') !== '';

/**
 * PR calls (default): the App token with the push permissions the documented App has (Contents and Pull requests), else
 * TASKCELL_PUSH_TOKEN, else the ambient login. `issues`: an App token with Issues access when the App has it, else the
 * ambient `gh` login, as `taskcell watch` (neither the documented App nor the documented PAT carries Issues access).
 * `ci`: the App token with Checks and Commit statuses read (the CI watch when the hub has no user identity).
 */
export function hubGhRunner(repoSlug: string, env: NodeJS.ProcessEnv = process.env, base: GhRunner = defaultGhRunner, opts: { issues?: boolean; ci?: boolean } = {}): GhRunner {
  const issues = opts.issues === true;
  // An issue-side mint the App cannot grant is not retried on every call of this runner (one sweep).
  let ambient = issues && !appConfigured(env);
  return async (args, extraEnv, runOpts) => {
    let token: string | undefined;
    if (!ambient) {
      try {
        const permissions = issues ? ISSUE_PERMISSIONS : opts.ci === true ? CI_PERMISSIONS : undefined;
        token = await pushToken(repoSlug, { env, ...(permissions !== undefined ? { permissions } : {}), warn: () => undefined });
      } catch (e) {
        if (!issues) throw e;
      }
      // For issues, a PAT fallback is no better than the ambient login (it has no Issues access either).
      if (issues && (token === undefined || token === readEnv('TASKCELL_PUSH_TOKEN', env))) {
        ambient = true;
        token = undefined;
      }
    }
    try {
      return await base(args, token !== undefined ? { ...extraEnv, GH_TOKEN: token } : extraEnv, runOpts);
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
