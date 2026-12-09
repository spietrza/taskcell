// Hub commands: per-project egress allowances. One module per feature — contract, validation and handler live here;
// `pnpm gen:wire` derives Commands, COMMAND_NAMES and dispatch from it (see CONTRIBUTING.md).
import { BadRequestError } from '../../sidecar/sidecar.js';
import { allowProjectHost, listProjectHosts, normalizeEgressHost, removeProjectHost, INVALID_HOST_MARKER, TooManyProjectHostsError } from '../../sandbox/project-hosts.js';
import type { EgressHostEntry } from '../../wire.js';
import { defineCommands, optionalString, repoTarget, requireString, type AuditSpec } from '../command-kit.js';

export interface EgressHostsCommands {
  /** The repository's allowed egress hosts, with last use and a stale flag. */
  list_egress_hosts: { args: { repoPath: string }; result: EgressHostEntry[] };
  /** Owner only: allow a host the egress proxy refused, for this repository's runs only. */
  allow_egress_host: { args: { repoPath: string; host: string }; result: EgressHostEntry[] };
  /** Owner only: withdraw an allowance. */
  remove_egress_host: { args: { repoPath: string; host: string }; result: EgressHostEntry[] };
}

/** `<repoPath>:<validated host>`: the audited host is the normalized one, or a fixed marker for input that fails validation — raw input never reaches the log. */
const hostTarget: AuditSpec['target'] = (a) => `${repoTarget(a) ?? ''}:${normalizeEgressHost(optionalString(a, 'host')) ?? INVALID_HOST_MARKER}`;

const validHost = (raw: string): string => {
  const host = normalizeEgressHost(raw);
  if (host === undefined) throw new BadRequestError('host must be a plain hostname (no wildcard, credentials, port, path or private address)');
  return host;
};

export const commands = defineCommands<EgressHostsCommands>({
  list_egress_hosts: async ({ ctx, args, allow }) => listProjectHosts(ctx.configDir, await allow(requireString(args, 'repoPath'))),
  allow_egress_host: async ({ ctx, args, caller, allow }) => {
    const repo = await allow(requireString(args, 'repoPath'));
    try {
      await allowProjectHost(ctx.configDir, repo, validHost(requireString(args, 'host')), caller.user.name);
    } catch (e) {
      if (e instanceof TooManyProjectHostsError) throw new BadRequestError(e.message);
      throw e;
    }
    return listProjectHosts(ctx.configDir, repo);
  },
  remove_egress_host: async ({ ctx, args, allow }) => {
    const repo = await allow(requireString(args, 'repoPath'));
    await removeProjectHost(ctx.configDir, repo, validHost(requireString(args, 'host')));
    return listProjectHosts(ctx.configDir, repo);
  },
}, {
  list_egress_hosts: { write: false, repo: 'repoPath' },
  allow_egress_host: { write: true, owner: true, repo: 'repoPath' },
  remove_egress_host: { write: true, owner: true, repo: 'repoPath' },
}, {
  allow_egress_host: { action: 'egress-host-allow', target: hostTarget },
  remove_egress_host: { action: 'egress-host-remove', target: hostTarget },
});
