import { agentAuthFromEnv, authFromEnv, subscriptionTokens } from '../agents/auth.js';
import type { AgentAuth } from '../agents/auth.js';
import { AgentError, CliUsageError } from '../core/errors.js';
import { customEgressHosts, llmProxyNeedsNoPrimarySidecar, providerSecrets } from '../agents/registry.js';
import type { ProviderChoice } from '../agents/registry.js';
import { startSandboxContext } from '../sandbox/sandbox-context.js';
import type { SandboxContext } from '../sandbox/sandbox-context.js';
import { projectEgressHosts, recordEgressUse } from '../core/egress-hosts.js';
import type { PreflightCheck } from '../cli/preflight.js';

/** What a command asks of its run environment: the provider choice, the sandbox posture, and the one per-command difference. */
export interface RunEnvRequest {
  choice: ProviderChoice;
  egress: boolean;
  llmProxy: boolean;
  /** Review/research commands: under --llm-proxy a choice needing no primary sidecar (Codex-only) starts none instead of being refused. */
  reviewOnly?: boolean;
  env?: NodeJS.ProcessEnv;
  /** The project this run belongs to: its owner-approved egress hosts widen the sandbox allowlist for this project only, and their use is recorded when the sandbox closes. */
  repoPath?: string;
}

export interface RunEnvironment {
  auth?: AgentAuth;
  sandbox: SandboxContext;
  close(): Promise<void>;
}

/** Under --llm-proxy, does the run start (and so need a credential for) a primary sidecar? */
function primarySidecarNeeded(req: RunEnvRequest, env: NodeJS.ProcessEnv): boolean {
  return req.llmProxy && !(req.reviewOnly === true && llmProxyNeedsNoPrimarySidecar(req.choice, env));
}

/**
 * run/watch/spec/revise-pr always start the primary sidecar under --llm-proxy; skipping it for a choice
 * that needs none (Codex-only) is wired through the review commands only so far. Refuse that combination
 * up front with an accurate message instead of the generic "no sidecar fronts it" one.
 */
export function refuseLlmProxyWithoutPrimarySidecar(req: RunEnvRequest): void {
  const env = req.env ?? process.env;
  if (!req.llmProxy || req.reviewOnly === true || !llmProxyNeedsNoPrimarySidecar(req.choice, env)) return;
  throw new CliUsageError(`--llm-proxy with --provider ${req.choice.provider ?? 'claude'} is supported on review commands only for now`);
}

/**
 * The run request for a read-only (review) stage. Codex keeps its shell there (`--sandbox read-only` needs
 * bwrap namespaces the Taskcell container cannot create), so read-only is enforced instead by keeping the
 * model credential out of the sandbox: --llm-proxy is forced on and the credential goes to its sidecar (an
 * API key to the OpenAI sidecar, a ChatGPT-plan CODEX_AUTH_JSON to the chatgpt sidecar). Throws, naming the
 * reason, when no sidecar can hold it. Any other provider's request is returned unchanged.
 */
export function readOnlyRunEnvRequest(req: RunEnvRequest): RunEnvRequest {
  if (req.choice.provider !== 'codex') return req;
  let reason: string | undefined;
  try {
    const { sandboxSecrets } = providerSecrets(['codex'], req.env ?? process.env, { proxyMode: true });
    if (Object.keys(sandboxSecrets).length > 0) reason = 'CODEX_AUTH_JSON is not a ChatGPT-plan credential, so no sidecar can front it';
  } catch (error) {
    if (!(error instanceof AgentError)) throw error;
    reason = error.message;
  }
  if (reason !== undefined) {
    throw new CliUsageError(`A read-only codex review keeps its model credential in the LLM proxy, never in the sandbox, and the proxy cannot hold it: ${reason}`);
  }
  return { ...req, llmProxy: true, reviewOnly: true };
}

/** The run's auth, after the --llm-proxy refusal; throws a CliUsageError when a required credential is missing. */
export function resolveRunAuth(req: RunEnvRequest): AgentAuth | undefined {
  refuseLlmProxyWithoutPrimarySidecar(req);
  return agentAuthFromEnv(req.choice, req.env ?? process.env);
}

/** The auth-related preflight checks for a run request; stops exactly when `openRunEnvironment` would. Pure. */
export function checkRunEnvironment(req: RunEnvRequest): PreflightCheck[] {
  const env = req.env ?? process.env;
  let llmAuthPresent: boolean;
  try {
    const auth = agentAuthFromEnv(req.choice, env);
    // Codex/Cursor-only consumes no Anthropic credential in direct mode (#391); --llm-proxy still needs one for the primary sidecar.
    llmAuthPresent = auth !== undefined || !primarySidecarNeeded(req, env) || authFromEnv(env) !== undefined;
  } catch {
    llmAuthPresent = false; // missing key, or an unknown/broken provider name — the 'provider combo' check reports the why
  }
  const checks: PreflightCheck[] = [llmAuthPresent ? { name: 'llm auth', ok: true } : { name: 'llm auth', ok: false, reason: 'missing' }];
  // CLAUDE_CODE_OAUTH_TOKEN may hold several tokens, one per line: check each (by number, never the value), over the same
  // de-duped list the run uses so a repeated token is fine. Whitespace inside a line is a malformed separator (`A B`, a lone
  // \r, U+2028) that would join two tokens into one, so it is flagged even in a single-line value.
  const tokens = subscriptionTokens(env['CLAUDE_CODE_OAUTH_TOKEN']);
  const lines = (env['CLAUDE_CODE_OAUTH_TOKEN'] ?? '').split('\n').filter((t) => t.trim() !== '').length;
  const bad = tokens.flatMap((t, i) => (/\s/.test(t) ? [`token ${i + 1} contains whitespace (one token per line)`] : []));
  if (bad.length > 0) checks.push({ name: 'llm auth tokens', ok: false, reason: bad.join('; ') });
  else if (lines > 1) checks.push({ name: `llm auth tokens (${tokens.length})`, ok: true });
  return checks;
}

/**
 * Start the sandbox (egress enclave / llm-proxy sidecar as requested, plus the choice's custom egress hosts) for an
 * already-resolved auth. For callers that must act between resolving auth and starting the sandbox (the hub sidecar
 * decides --llm-proxy from the auth); everyone else uses `openRunEnvironment`.
 */
export async function startRunSandbox(req: RunEnvRequest, auth: AgentAuth | undefined): Promise<SandboxContext> {
  const env = req.env ?? process.env;
  const extraEgressHosts = customEgressHosts(req.choice);
  const projectHosts = req.repoPath !== undefined && (req.egress || req.llmProxy) ? await projectEgressHosts(req.repoPath) : [];
  const sandbox = await startSandboxContext({
    egress: req.egress,
    llmProxy: req.llmProxy,
    ...(req.reviewOnly === true ? { skipPrimarySidecar: req.llmProxy && llmProxyNeedsNoPrimarySidecar(req.choice, env) } : {}),
    ...(auth !== undefined ? { auth } : {}),
    ...(req.choice.provider !== undefined ? { provider: req.choice.provider } : {}),
    ...(extraEgressHosts.length > 0 ? { extraEgressHosts } : {}),
    ...(projectHosts.length > 0 ? { projectEgressHosts: projectHosts } : {}),
  });
  const { repoPath } = req;
  if (repoPath === undefined || sandbox.egressReport === undefined || projectHosts.length === 0) return sandbox;
  // Stamp the project hosts the run used, so the hub can tell which are unused. Best-effort: never blocks teardown.
  const destroy = sandbox.destroy;
  return {
    ...sandbox,
    destroy: async (): Promise<void> => {
      try {
        await recordEgressUse(repoPath, await sandbox.egressReport!());
      } catch {
        /* usage is an audit aid */
      }
      await destroy();
    },
  };
}

/** Resolve auth, start the sandbox (egress enclave / llm-proxy sidecar as requested) and return it with its teardown. */
export async function openRunEnvironment(req: RunEnvRequest): Promise<RunEnvironment> {
  const auth = resolveRunAuth(req);
  const sandbox = await startRunSandbox(req, auth);
  return { ...(auth !== undefined ? { auth } : {}), sandbox, close: () => sandbox.destroy() };
}
