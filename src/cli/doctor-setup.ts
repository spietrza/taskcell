import { lookup as dnsLookup } from 'node:dns/promises';
import { resolveSandboxImage, sandboxImage } from '../sandbox/docker.js';
import { CliUsageError } from '../core/errors.js';
import { defaultJiraRequest, jiraProjectFromEnv } from '../tasks/jira.js';
import type { JiraConfig, JiraRequest } from '../tasks/jira.js';
import { jiraSetupChecks } from '../tasks/jira-doctor.js';
import type { JiraDoctorOptions } from '../tasks/jira-doctor.js';
import { defaultRunner, type PreflightRunner } from './preflight.js';

export interface SetupCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SetupOptions {
  /** Tracker whose CLI must be signed in; omitted skips that check (the Hub board needs none). */
  source?: 'github' | 'gitlab' | 'linear' | 'jira';
  /** Hosted hub to probe (Path B): DNS, the sign-in redirect and the unauthenticated RPC. */
  hubUrl?: string;
  /** (with hubUrl) The server's IP: the hub's name must resolve to it. */
  hubIp?: string;
  fetch?: (url: string, init: { redirect: 'manual'; method?: string }) => Promise<{ status: number; headers: { get(name: string): string | null } }>;
  /** Every address the host resolves to. */
  lookup?: (host: string) => Promise<string[]>;
  nodeVersion?: string;
  run?: PreflightRunner;
  env?: NodeJS.ProcessEnv;
  /** (jira) Injected request function; default talks to JIRA_SITE_URL with JIRA_EMAIL + JIRA_API_TOKEN. */
  jiraRequest?: JiraRequest;
  /** (jira) Project key and trigger label/status/transitions to check. */
  jira?: JiraDoctorOptions;
  log?: (line: string) => void;
}

const MIN_NODE_MAJOR = 24;
const TRACKER_AUTH: Record<Exclude<NonNullable<SetupOptions['source']>, 'jira'>, [string, string[]]> = {
  github: ['gh', ['auth', 'status']],
  gitlab: ['glab', ['auth', 'status']],
  linear: ['linear', ['auth', 'token']],
};

/** The deterministic checks of the setup guide, one result per check; never throws for a failed check. */
export async function runSetupChecks(repoPath: string, opts: SetupOptions = {}): Promise<SetupCheck[]> {
  const run = opts.run ?? defaultRunner;
  const probe = async (name: string, cmd: string, args: string[], detail?: (out: string) => string | undefined): Promise<SetupCheck> => {
    try {
      const { stdout } = await run(cmd, args, { cwd: repoPath, timeoutMs: 30_000, ...(opts.env !== undefined ? { env: opts.env } : {}) });
      return { name, ok: true, detail: detail?.(stdout) ?? stdout.trim().split('\n')[0] ?? 'ok' };
    } catch (e: unknown) {
      return { name, ok: false, detail: `${cmd} ${args[0] ?? ''} failed: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`.trim() };
    }
  };

  const imageCheck = async (): Promise<SetupCheck> => {
    try {
      const image = await resolveSandboxImage(sandboxImage(opts.env ?? process.env), (img) =>
        run('docker', ['image', 'inspect', img], { cwd: repoPath }).then(() => true, () => false),
      );
      await run('docker', ['image', 'inspect', image], { cwd: repoPath });
      return { name: 'sandbox image', ok: true, detail: image };
    } catch (e: unknown) {
      return { name: 'sandbox image', ok: false, detail: e instanceof Error ? e.message.split('\n')[0] ?? 'missing' : String(e) };
    }
  };

  const nodeVersion = (opts.nodeVersion ?? process.version).replace(/^v/, '');
  const major = Number(nodeVersion.split('.')[0]);
  const checks: SetupCheck[] = [
    major >= MIN_NODE_MAJOR
      ? { name: 'node', ok: true, detail: nodeVersion }
      : { name: 'node', ok: false, detail: `${nodeVersion} is older than ${MIN_NODE_MAJOR}` },
    await probe('pnpm', 'pnpm', ['--version']),
    await probe('git', 'git', ['--version']),
    await probe('docker', 'docker', ['info', '--format', '{{.ServerVersion}}']),
    await imageCheck(),
  ];
  if (opts.source === 'jira') {
    const env = opts.env ?? process.env;
    const config: Partial<JiraConfig> = {
      siteUrl: (env['JIRA_SITE_URL'] ?? '').trim().replace(/\/+$/, ''),
      email: (env['JIRA_EMAIL'] ?? '').trim(),
      apiToken: (env['JIRA_API_TOKEN'] ?? '').trim(),
    };
    const request = opts.jiraRequest ?? defaultJiraRequest(config as JiraConfig);
    const project = jiraProjectFromEnv(env);
    checks.push(...(await jiraSetupChecks(config, request, { ...(project !== undefined ? { project } : {}), ...opts.jira })));
  } else if (opts.source !== undefined) {
    const [cmd, args] = TRACKER_AUTH[opts.source];
    // Linear also accepts LINEAR_API_KEY in place of a CLI login (src/tasks/linear-cli.ts).
    const keyed = opts.source === 'linear' && ((opts.env ?? process.env)['LINEAR_API_KEY'] ?? '').trim() !== '';
    checks.push(keyed ? { name: 'linear signed in', ok: true, detail: 'LINEAR_API_KEY set' } : await probe(`${cmd} signed in`, cmd, args, () => 'ok'));
  }
  if (opts.hubUrl !== undefined) checks.push(...(await hubChecks(opts)));
  return checks;
}

/** `taskcell doctor --setup`: one `ok|FAIL` line per check; throws (non-zero exit) when any failed. */
export async function doctorSetupCommand(repoPath: string, opts: SetupOptions = {}): Promise<void> {
  const log = opts.log ?? console.log;
  const checks = await runSetupChecks(repoPath, opts);
  for (const c of checks) log(`setup: ${c.name} ${c.ok ? 'ok' : 'FAIL'} (${c.detail})`);
  if (checks.some((c) => !c.ok)) throw new CliUsageError('setup checks failed; fix the failing checks above and re-run');
}

/** Path B checks: the hub's name resolves (to --hub-ip when given), `/` sends visitors to /sign-in, the RPC refuses a bare request. */
async function hubChecks(opts: SetupOptions): Promise<SetupCheck[]> {
  const base = (opts.hubUrl ?? '').replace(/\/+$/, '');
  let host: string;
  try {
    const url = new URL(base);
    // The hub serves sign-in and session cookies; a plain-HTTP probe would pass against a misconfigured proxy.
    if (url.protocol !== 'https:') return [{ name: 'hub url', ok: false, detail: `not https: ${base}` }];
    host = url.hostname;
  } catch {
    return [{ name: 'hub url', ok: false, detail: `not a URL: ${base}` }];
  }
  const doFetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const fail = (e: unknown): string => (e instanceof Error ? e.message.split('\n')[0] ?? 'failed' : String(e));
  const checks: SetupCheck[] = [];
  try {
    const addrs = await (opts.lookup ?? ((h: string) => dnsLookup(h, { all: true }).then((a) => a.map((x) => x.address))))(host);
    const want = opts.hubIp?.trim();
    const ok = want === undefined || want === '' || addrs.includes(want);
    checks.push({ name: 'hub dns', ok, detail: ok ? `${host} -> ${addrs.join(', ')}` : `${host} -> ${addrs.join(', ') || 'nothing'}, expected ${want}` });
    if (!ok) return checks;
  } catch (e: unknown) {
    checks.push({ name: 'hub dns', ok: false, detail: `${host} does not resolve: ${fail(e)}` });
    return checks;
  }
  try {
    const r = await doFetch(`${base}/`, { redirect: 'manual' });
    const to = r.headers.get('location') ?? '';
    checks.push({ name: 'hub sign-in redirect', ok: r.status === 302 && to.includes('/sign-in'), detail: `status ${r.status}${to === '' ? '' : ` to ${to}`}` });
  } catch (e: unknown) {
    checks.push({ name: 'hub sign-in redirect', ok: false, detail: fail(e) });
  }
  try {
    const r = await doFetch(`${base}/rpc/list_projects`, { redirect: 'manual', method: 'POST' });
    checks.push({ name: 'hub rpc auth', ok: r.status === 401, detail: `status ${r.status}` });
  } catch (e: unknown) {
    checks.push({ name: 'hub rpc auth', ok: false, detail: fail(e) });
  }
  return checks;
}
