import { DockerSandboxProvider, sandboxImage } from '../sandbox/docker.js';
import { pnpmStoreConfig, sandboxNetworkConfig } from '../sandbox/limits.js';
import { llmProxySandboxEnv } from '../sandbox/egress-proxy.js';
import { startProviderProxies } from '../sandbox/llm-proxy.js';
import { authSecrets, subscriptionTokens } from '../agents/auth.js';
import { providerKeyEnvNames, selectAgents } from '../agents/registry.js';
import { prepareContext, disposeContext } from '../core/taskcell.js';
import { enforceUsageCap } from '../core/usage-cap.js';
import { forgetInjectedSecretValue, injectedSecretValues, registerInjectedSecretValue } from '../core/secret-scan.js';
import { cooldownUntil, entryKey, recordCooldown } from '../core/model-pool.js';
import type { AgentAuth } from '../agents/auth.js';
import type { ProviderChoice, SelectedAgents } from '../agents/registry.js';
import type { RunContext, PrepareOptions, RunDeps } from '../core/taskcell.js';
import type { IsolatedSandboxProvider } from '../sandbox/provider.js';
import { codexHomeIn, codexStartedIn } from '../agents/codex.js';
import { shellQuote } from '../agents/shell.js';
import { setClaudeBilling } from '../agents/claude-stream.js';
import type { ProviderProxyDeps } from '../sandbox/llm-proxy.js';
import type { SandboxWiring } from '../sandbox/sandbox-context.js';

type PoolEntry = { provider: string; model?: string };

/** The credentials one run reads its provider keys from and redacts, built once at run start. */
export interface RunCredentialContext {
  /** Which kind of credential funded the run; undefined outside the hub. */
  source: 'instance' | 'user' | undefined;
  /** Env every provider key is read from: a hub run's resolved credential env, else process.env. */
  env: NodeJS.ProcessEnv;
  /** Env var names of keys the static injected-secret list cannot know (a custom provider's `keyEnv`). */
  keyEnvNames: string[];
  /** Every credential value to mask: the run env's and the host's (a user run's env omits the host keys). */
  secretValues: () => string[];
}

/** What a run's credential context is built from. */
export type CredentialDeps = ProviderChoice & {
  /** Which kind of credential funded the run (hub per-user credentials). */
  credentialSource?: 'instance' | 'user';
  /** The user-given name of the stored credential that funds the run (never the value). */
  credentialName?: string;
  /** Hub: the API-key account the run moved onto (paid usage) after its subscription accounts cooled. */
  paidFallback?: string;
  /** Hub: rotation across the provider's stored accounts; a limit on one moves the run to the next. */
  credentialRotation?: { provider: string; hasNext(): Promise<boolean> };
  /** Hub: this run's account hit a limit that a stage fallback rescued — cool it until `until`. */
  onCredentialCooled?: (until: Date) => Promise<void>;
  /** Hub: hands the auth.json a direct-mode Codex run refreshed in its sandbox back to the stored credential (controller side, after the run). */
  codexWriteBack?: (authJson: string) => Promise<string | void>;
  /** Env the provider keys are read from (default process.env): a hub run's resolved credential env. */
  providerEnv?: NodeJS.ProcessEnv;
};

/** Build a run's {@link RunCredentialContext} from its deps. */
export function runCredentialContext(deps: CredentialDeps): RunCredentialContext {
  const env = deps.providerEnv ?? process.env;
  const keyEnvNames = providerKeyEnvNames(deps);
  return {
    source: deps.credentialSource,
    env,
    keyEnvNames,
    secretValues: () => [...new Set([...injectedSecretValues(env, keyEnvNames), ...injectedSecretValues(process.env, keyEnvNames)])],
  };
}

export interface AgentSessionOptions {
  /** Provider selection (provider, fallback, review provider, customs, credential source/env). */
  choice: CredentialDeps;
  /** Local repo: keys the pnpm store volume. */
  repoPath: string;
  auth?: AgentAuth;
  /** The egress enclave, llm-proxy sidecar and proxy mode from `startSandboxContext`; absent = direct mode. */
  sandboxContext?: SandboxWiring;
  /**
   * Where the usage cap is enforced. 'open' (default): refuse to open when the provider is capped, for
   * callers with one agent and no fallback. 'stages': leave it to runStages, which checks before each stage
   * and lets a fallback provider (or the next pool entry) take over for a capped primary.
   */
  usageCap?: 'open' | 'stages';
  /** `--pnpm-store` (TASKCELL_PNPM_STORE also enables it). */
  pnpmStore?: boolean;
  /** Extra sandbox secrets merged in before the agent's own (e.g. LINEAR_API_KEY). */
  secrets?: Record<string, string>;
  /** Selection override for tests: skips selectAgents (and its credential checks) and starts no sidecar. */
  agents?: SelectedAgents;
  /** Sandbox override for tests. */
  sandbox?: IsolatedSandboxProvider;
  /** Sandbox factory for tests; receives the secrets the real sandbox would get. */
  sandboxFactory?: (secrets: Record<string, string>) => IsolatedSandboxProvider;
}

/** An open agent session: selected agents, their sidecars and sandbox. Call {@link AgentSession.close} on every exit path. */
export interface AgentSession {
  agents: SelectedAgents;
  credentials: RunCredentialContext;
  sandbox: IsolatedSandboxProvider;
  /** Provision the worktree + sandbox for this session; the context is disposed by `close`. */
  prepare(opts: Omit<PrepareOptions, 'sandbox' | 'agentName'>, deps?: RunDeps): Promise<RunContext>;
  /** The context `prepare` returned, if it did. */
  readonly ctx: RunContext | undefined;
  /** Tear down the context (sandbox + worktree) and the provider sidecars. Idempotent. */
  close(): Promise<void>;
}

/** Build the sandbox for a session: Docker, with the session's secrets, env, network and pnpm store. */
export function buildSessionSandbox(
  opts: Pick<AgentSessionOptions, 'repoPath' | 'auth' | 'sandboxContext' | 'pnpmStore'>,
  secrets: Record<string, string>,
  providerProxies: ProviderProxyDeps,
  injectAnthropicAuth: boolean,
): IsolatedSandboxProvider {
  const env = llmProxySandboxEnv(opts.sandboxContext?.proxyUrl, opts.sandboxContext?.llmProxy, providerProxies);
  const pnpmStore = pnpmStoreConfig(opts.repoPath, opts.pnpmStore);
  return new DockerSandboxProvider({
    image: sandboxImage(),
    // In llm-proxy mode the real Claude secret stays in the sidecar — the sandbox gets only the nonce.
    secrets: {
      ...(opts.sandboxContext?.llmProxy === undefined && opts.auth !== undefined && injectAnthropicAuth ? authSecrets(opts.auth) : {}),
      ...secrets,
    },
    ...(env !== undefined ? { env } : {}),
    ...(pnpmStore !== undefined ? { pnpmStore } : {}),
    ...sandboxNetworkConfig(opts.sandboxContext?.network),
  });
}

/** Register an explicit `AgentAuth`'s values (never in process.env) so every mask, trace labels included, covers them. */
function holdExplicitAuth(auth: AgentAuth | undefined): () => void {
  const values = auth === undefined ? [] : Object.values(authSecrets(auth)).flatMap((v) => subscriptionTokens(v));
  for (const v of values) registerInjectedSecretValue(v);
  return () => {
    for (const v of values) forgetInjectedSecretValue(v);
  };
}

/**
 * Open an agent session: select the agents from one credential context, refuse when the provider is at
 * the usage cap (a new agent run is not started then), start the provider sidecars and build the sandbox.
 * Nothing leaks when a step throws: sidecars started so far are destroyed before the error propagates.
 */
export async function openAgentSession(opts: AgentSessionOptions): Promise<AgentSession> {
  const credentials = runCredentialContext(opts.choice);
  const agents: SelectedAgents =
    opts.agents ?? selectAgents(opts.choice, credentials.env, { proxyMode: opts.sandboxContext?.proxyMode === true });
  if (opts.usageCap !== 'stages') enforceUsageCap(agents.agent.name);

  // Per-run provider sidecars (e.g. OpenAI for Codex) hold the real key out of the sandbox.
  const providerProxies = await startProviderProxies({
    proxySecrets: agents.proxySecrets,
    // A hub user's stored credential: the rotation updates the run's own env and never a host auth
    // file. Any other run (an instance credential, desktop) reports against process.env, so later runs
    // of this process pick up the rotated token.
    ...(credentials.source === 'user' ? { env: credentials.env, storedCredential: true } : {}),
    ...(opts.sandboxContext?.network !== undefined ? { network: opts.sandboxContext.network } : {}),
  });
  let ctx: RunContext | undefined;
  let closed = false;
  const releaseAuth = holdExplicitAuth(opts.auth);
  try {
    const secrets = { ...(opts.secrets ?? {}), ...agents.secrets };
    const sandbox =
      opts.sandbox ??
      (opts.sandboxFactory !== undefined
        ? opts.sandboxFactory(secrets)
        : buildSessionSandbox(opts, secrets, providerProxies, agents.injectAnthropicAuth));
    if (opts.auth !== undefined && agents.injectAnthropicAuth) setClaudeBilling(sandbox, opts.auth.mode);
    return {
      agents,
      credentials,
      sandbox,
      get ctx() {
        return ctx;
      },
      async prepare(prepareOpts, deps) {
        if (ctx !== undefined) throw new Error('agent session already prepared');
        ctx = await prepareContext({ ...prepareOpts, sandbox, agentName: agents.agent.name }, deps);
        return ctx;
      },
      async close() {
        if (closed) return;
        closed = true;
        try {
          await writeBackCodexAuth(opts.choice.codexWriteBack, agents, sandbox, ctx?.home);
          if (ctx !== undefined) await disposeContext(ctx);
        } finally {
          releaseAuth();
          await providerProxies.destroy();
        }
      },
    };
  } catch (error) {
    releaseAuth();
    await providerProxies.destroy();
    throw error;
  }
}

const CODEX_AUTH_READ_TIMEOUT_MS = 10_000;

/**
 * Direct mode only (the sandbox holds the real CODEX_AUTH_JSON, so Codex may have refreshed it there): read the run's
 * auth.json from the Codex home and hand it to the controller-side write-back, which treats it as untrusted. Runs
 * on success and failure alike; Codex never launched by the controller, or no file or any error is a log line, never a failed run.
 * `home` is the run's login-shell $HOME (RunContext.home, the one Codex ran with): the `loginShell: false` exec swaps
 * $HOME for a fresh gate directory, so the default Codex home is spelled out from `home`, never read from $HOME.
 */
async function writeBackCodexAuth(writeBack: ((authJson: string) => Promise<string | void>) | undefined, agents: SelectedAgents, sandbox: IsolatedSandboxProvider, home: string | undefined): Promise<void> {
  const codexHome = codexHomeIn(sandbox);
  if (writeBack === undefined || (home === undefined && codexHome === undefined) || agents.secrets.CODEX_AUTH_JSON === undefined || !codexStartedIn(sandbox)) return;
  // The Codex home pinned at the first stage (seed and launch used it too); else the fallback below.
  const file = codexHome !== undefined ? `f=${shellQuote(`${codexHome}/auth.json`)}` : `h=${shellQuote(home ?? '')}; f="\${CODEX_HOME:-$h/.codex}/auth.json"`;
  // Bounded: the agent controls the file (a FIFO or a stalled mount must not hold close, and so dispose, open).
  // `head` opens the file inside `timeout` when the image has it; the exec deadline covers the rest.
  const read = `${file}; [ -f "$f" ] && [ ! -p "$f" ] && if command -v timeout >/dev/null 2>&1; then timeout 5 head -c 65536 "$f"; else head -c 65536 "$f"; fi`;
  const res = await sandbox.exec(read, { loginShell: false, timeoutMs: CODEX_AUTH_READ_TIMEOUT_MS }).catch(() => undefined);
  if (res === undefined || res.exitCode !== 0 || res.stdout === '') {
    console.warn('taskcell: Codex login not written back: the run left no readable auth.json.');
    return;
  }
  try {
    await writeBack(res.stdout);
  } catch (error) {
    console.warn(`taskcell: could not write the Codex login back: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Pool-entry retry bookkeeping: cool every entry that hit a provider limit (until the reset the error
 * names, else the default hour) so later runs skip it. Best effort: a failed write must not replace the
 * limit error the caller is about to throw. Returns the entry keys cooled.
 */
export async function coolPoolEntries(repoPath: string, entries: readonly PoolEntry[], error: unknown): Promise<string[]> {
  const until = cooldownUntil(error instanceof Error ? error.message : String(error));
  for (const entry of entries) await recordCooldown(repoPath, entry, until).catch(() => undefined);
  return entries.map(entryKey);
}
