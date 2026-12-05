import type { SetupCheck } from '../cli/doctor-setup.js';
import { jiraLabel } from './jira.js';
import type { JiraConfig, JiraRequest } from './jira.js';

export interface JiraDoctorOptions {
  project?: string;
  /** Trigger label (e.g. `ready for agent`), checked as usable in JQL in the form watch stores it (`jiraLabel`). */
  label?: string;
  /** Trigger status name, must exist in the project. */
  status?: string;
  /** Transition targets Taskcell will use (in progress, in review, needs info); each must be a status of the project's workflow. */
  transitions?: string[];
}

const msg = (e: unknown): string => (e instanceof Error ? e.message.split('\n')[0] ?? 'failed' : String(e));

/** `taskcell doctor --setup --source jira`: site URL, credentials, project access, trigger and transitions. One check each; never throws. */
export async function jiraSetupChecks(config: Partial<JiraConfig>, request: JiraRequest, opts: JiraDoctorOptions = {}): Promise<SetupCheck[]> {
  const checks: SetupCheck[] = [];
  try {
    const url = new URL(config.siteUrl ?? '');
    if (url.protocol !== 'https:') throw new Error('not https');
    checks.push({ name: 'jira site url', ok: true, detail: url.origin });
  } catch {
    return [{ name: 'jira site url', ok: false, detail: `not an https URL: ${config.siteUrl ?? '(JIRA_SITE_URL unset)'}` }];
  }
  if ((config.email ?? '') === '' || (config.apiToken ?? '') === '') {
    return [...checks, { name: 'jira credentials', ok: false, detail: 'JIRA_EMAIL and JIRA_API_TOKEN must both be set' }];
  }
  try {
    const me = (await request('GET', '/rest/api/3/myself')) as { accountId?: string; displayName?: string };
    checks.push({ name: 'jira credentials', ok: true, detail: me.displayName ?? me.accountId ?? 'ok' });
  } catch (e) {
    return [...checks, { name: 'jira credentials', ok: false, detail: msg(e) }];
  }
  // The label check needs no project; JIRA_PROJECT is optional and only scopes it.
  const labelCheck = async (): Promise<void> => {
    if (opts.label === undefined) return;
    const label = jiraLabel(opts.label);
    const scope = opts.project !== undefined ? `project = "${opts.project}" AND ` : '';
    try {
      await request('POST', '/rest/api/3/search/jql', { jql: `${scope}labels = "${label.replaceAll('"', '')}"`, maxResults: 1 });
      checks.push({ name: 'jira trigger label', ok: true, detail: label });
    } catch (e) {
      checks.push({ name: 'jira trigger label', ok: false, detail: msg(e) });
    }
  };
  if (opts.project === undefined) {
    await labelCheck();
    return checks;
  }
  const project = encodeURIComponent(opts.project);
  try {
    await request('GET', `/rest/api/3/project/${project}`);
    checks.push({ name: 'jira project access', ok: true, detail: opts.project });
  } catch (e) {
    return [...checks, { name: 'jira project access', ok: false, detail: msg(e) }];
  }
  // One read of the project's workflow statuses serves both the trigger-status and transition checks.
  let statusNames: Set<string> | undefined;
  if (opts.status !== undefined || (opts.transitions ?? []).length > 0) {
    try {
      const statuses = (await request('GET', `/rest/api/3/project/${project}/statuses`)) as Array<{ statuses?: Array<{ name: string }> }>;
      statusNames = new Set(statuses.flatMap((t) => t.statuses ?? []).map((st) => st.name.toLowerCase()));
    } catch (e) {
      checks.push({ name: 'jira workflow', ok: false, detail: msg(e) });
    }
  }
  if (opts.status !== undefined && statusNames !== undefined) {
    const ok = statusNames.has(opts.status.toLowerCase());
    checks.push({ name: 'jira trigger status', ok, detail: ok ? opts.status : `"${opts.status}" is not a status in ${opts.project}` });
  }
  await labelCheck();
  if (statusNames !== undefined && (opts.transitions ?? []).length > 0) {
    // A transition needs a target status in the project's workflow; whether it is reachable from an issue's
    // current status depends on the workflow, and a disallowed move fails at run time with the offered list.
    const missing = (opts.transitions ?? []).filter((t) => !statusNames.has(t.toLowerCase()));
    checks.push({ name: 'jira transitions', ok: missing.length === 0, detail: missing.length === 0 ? `target statuses exist: ${(opts.transitions ?? []).join(', ')}` : `not a status in ${opts.project}'s workflow: ${missing.join(', ')}` });
  }
  return checks;
}
