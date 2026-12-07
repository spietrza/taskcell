// Hub commands: a project's own egress extension. One module per feature — contract, validation and handler live here;
// `pnpm gen:wire` derives Commands, COMMAND_NAMES and dispatch from it (see CONTRIBUTING.md).
import { BadRequestError } from '../../sidecar/sidecar.js';
import { addEgressHost, DEFAULT_EGRESS_UNUSED_DAYS, describeEgressHosts, parseEgressHost, removeEgressHost } from '../../core/egress-hosts.js';
import type { ProjectEgressHosts } from '../../wire.js';
import { readAppConfig } from '../app-config.js';
import { defineCommands, optionalString, repoTarget, requireString } from '../command-kit.js';
import type { Args } from '../command-kit.js';

export interface EgressCommands {
  /** HUB_ONLY, read-only: the repository's own egress hosts (the owner-approved extension of the default allowlist), each flagged unused when no run used it for `egressUnusedDays` (app.json, default 30). */
  list_egress_hosts: { args: { repoPath: string }; result: ProjectEgressHosts };
  /** HUB_ONLY, owner-only (403 otherwise): allow a hostname (no wildcard, credentials or private IP) for this repository's next runs and no other repository's. Audited. */
  allow_egress_host: { args: { repoPath: string; host: string }; result: void };
  /** HUB_ONLY, owner-only (403 otherwise): remove a host from the repository's egress extension. Audited. Nothing is ever removed automatically. */
  remove_egress_host: { args: { repoPath: string; host: string }; result: void };
}

const hostTarget = (a: Args): string | undefined => `${repoTarget(a) ?? ''}:${optionalString(a, 'host') ?? ''}`;

const requireHost = (args: Args): string => {
  const parsed = parseEgressHost(args.host);
  if ('error' in parsed) throw new BadRequestError(parsed.error);
  return parsed.host;
};

export const commands = defineCommands<EgressCommands>({
  list_egress_hosts: async ({ args, allow }) => {
    const real = await allow(requireString(args, 'repoPath'));
    const days = (await readAppConfig(real)).egressUnusedDays;
    return describeEgressHosts(real, typeof days === 'number' && Number.isFinite(days) && days > 0 ? days : DEFAULT_EGRESS_UNUSED_DAYS);
  },
  allow_egress_host: async ({ args, allow, caller }) => {
    const real = await allow(requireString(args, 'repoPath'));
    await addEgressHost(real, requireHost(args), caller.user.email);
    return null;
  },
  remove_egress_host: async ({ args, allow }) => {
    const real = await allow(requireString(args, 'repoPath'));
    await removeEgressHost(real, requireHost(args));
    return null;
  },
}, {
  list_egress_hosts: { write: false, repo: 'repoPath' },
  allow_egress_host: { write: true, owner: true, repo: 'repoPath' },
  remove_egress_host: { write: true, owner: true, repo: 'repoPath' },
}, {
  allow_egress_host: { action: 'egress-allow', target: hostTarget },
  remove_egress_host: { action: 'egress-remove', target: hostTarget },
});
