// Hub commands: instance and per-user provider credentials, and the credential policy. One module per feature — contract, validation and handler live here;
// `pnpm gen:wire` derives Commands, COMMAND_NAMES and dispatch from it (see CONTRIBUTING.md).
import { BadRequestError } from '../../sidecar/sidecar.js';
import { USER_SCOPE, CREDENTIAL_NAMES, termsWarningFor, CREDENTIAL_POLICIES, ACCOUNT_PROVIDERS, ACCOUNT_TYPES, parseCredentialInput, parseCredentialName, cleanSecret, type AccountInput, type CredentialService, type HubUser } from '../credentials.js';
import type { AccountType, CredentialAccountView, CredentialPolicy } from '../../wire.js';
import type { RpcContext } from '../rpc.js';
import { usageCapPct } from '../../core/usage-cap.js';
import { checkClaudeCredential } from '../credential-check.js';
import { defineCommands, type AuditSpec } from '../command-kit.js';

export interface CredentialsCommands {
  /** HUB_ONLY, hub owner or admin only (403 otherwise — one gate for the switch and every instance-credential RPC): the `per-user credentials` switch. */
  get_credential_policy: { args: undefined; result: { policy: CredentialPolicy } };
  set_credential_policy: { args: { policy: CredentialPolicy }; result: void };
  /** HUB_ONLY, hub owner or admin only: instance provider credentials. Write-only — status lists names, never values. */
  instance_credentials_status: { args: undefined; result: { names: string[]; reason?: string; accounts: CredentialAccountView[]; termsWarning?: string } };
  /** HUB_ONLY, hub owner or admin only: the instance's Claude accounts (up to 20, tried in list order; a limited one cools until its reset). `value` is required to create and optional to rename or switch one; it is never returned. A second enabled subscription token needs `acknowledgeTerms` (see docs/hub.md). */
  save_instance_account: { args: { id?: string; provider: 'claude'; name: string; type: AccountType; value?: string; enabled?: boolean; acknowledgeTerms?: boolean }; result: { id: string; accepted?: true; warning?: string } };
  delete_instance_account: { args: { id: string }; result: void };
  reorder_instance_accounts: { args: { ids: string[] }; result: void };
  save_instance_credential: { args: { name: string; value: string }; result: void };
  delete_instance_credential: { args: { name: string }; result: void };
  /** HUB_ONLY: the signed-in user's OWN credentials (no RPC takes a user id). Write-only. */
  user_credentials_status: { args: undefined; result: { enabled: boolean; admin: boolean; names: string[]; accounts: CredentialAccountView[]; termsWarning?: string; writeBackIssue?: string } };
  /** HUB_ONLY: per-account plan usage for the top bar: the instance accounts (owner or admin only) and the caller's OWN accounts, with the usage cap (`TASKCELL_USAGE_CAP_PCT`) when set. Never a value. */
  account_usage: { args: undefined; result: { accounts: CredentialAccountView[]; capPct?: number } };
  /** HUB_ONLY: the signed-in user's OWN Claude accounts. A second enabled subscription token needs `acknowledgeTerms`, as on the instance (see docs/hub.md). */
  save_user_account: { args: { id?: string; provider: 'claude'; name: string; type: AccountType; value?: string; enabled?: boolean; acknowledgeTerms?: boolean }; result: { id: string; accepted?: true; warning?: string } };
  delete_user_account: { args: { id: string }; result: void };
  reorder_user_accounts: { args: { ids: string[] }; result: void };
  save_user_credential: { args: { name: string; value: string }; result: void };
  delete_user_credential: { args: { name: string }; result: void };
}

function requireCredentials(ctx: RpcContext): CredentialService {
  if (ctx.userCredentials === undefined) throw new BadRequestError('per-user credentials are not configured on this hub');
  return ctx.userCredentials;
}

/** Credential RPCs act on the CALLER's own scope only — no RPC takes a user id, so there is no way to
 * name another user's credentials. */
function requireUser(ctx: RpcContext): HubUser {
  if (ctx.user === undefined) throw new BadRequestError('Sign in to the hub first — per-user credentials need to know who you are.');
  return ctx.user;
}

/** Validate an account save. `value` has all whitespace removed, is non-blank when present, and required when `id` is absent. Unknown keys are ignored. */
export function parseAccountInput(args: Record<string, unknown>): AccountInput & { provider: 'claude'; name: string; type: AccountType } {
  const { id, provider, name, type, value, enabled, acknowledgeTerms } = args;
  if (id !== undefined && typeof id !== 'string') throw new BadRequestError('id must be a string');
  if (!(ACCOUNT_PROVIDERS as readonly unknown[]).includes(provider)) throw new BadRequestError(`provider must be one of: ${ACCOUNT_PROVIDERS.join(', ')}`);
  if (typeof name !== 'string' || name.trim() === '') throw new BadRequestError('name is required');
  if (!(ACCOUNT_TYPES as readonly unknown[]).includes(type)) throw new BadRequestError(`type must be one of: ${ACCOUNT_TYPES.join(', ')}`);
  if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) throw new BadRequestError('value must be a non-blank string');
  if (value === undefined && id === undefined) throw new BadRequestError('value is required for a new credential');
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new BadRequestError('enabled must be a boolean');
  return {
    ...(id !== undefined ? { id } : {}),
    provider: 'claude',
    name: name.trim(),
    type: type as AccountType,
    ...(value !== undefined ? { value: cleanSecret('CLAUDE_CODE_OAUTH_TOKEN', value as string) } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(acknowledgeTerms === true ? { acknowledgeTerms: true } : {}),
  };
}

/** Per-scope tail of account saves: the probe is a slow network call, so without this a slower earlier save could land after a later one. */
/** `applied`: per account and field, the submission number of the latest metadata edit that wrote it while replacements were pending. */
const saveTails = new Map<string, { tail: Promise<unknown>; pending: number; applied: Map<string, { name: number; enabled: number }> }>();
/** Saves waiting in one scope at most: more is a 400, not a growing queue of held secrets. */
const MAX_PENDING_SAVES = 4;
/** Submission order of every account save, so a replacement can tell which metadata edits were submitted after it. */
let saveSeq = 0;

/** Check a newly entered Claude secret once, before it is stored: a refused one is a 400 (nothing saved), an inconclusive check saves with a warning. Saves of a new secret in one scope run in submission order. */
function checkedAccountSave(
  ctx: RpcContext,
  scope: string,
  args: Record<string, unknown>,
  put: (input: AccountInput | (() => AccountInput)) => Promise<string>,
): Promise<{ id: string; accepted?: true; warning?: string }> {
  const input = parseAccountInput(args);
  const { value } = input;
  const seq = ++saveSeq;
  // A metadata-only save (rename, disable) applies at once: never queued behind a probe, never refused for a full queue.
  // Once written it is recorded for the pending replacements, so one submitted before it keeps this edit; a failed edit records nothing.
  // The record runs in the write's own settlement, before the store's next operation starts.
  if (value === undefined) {
    const pendingQueue = saveTails.get(scope);
    return put(input).then((id) => {
      if (pendingQueue !== undefined) {
        const fields = pendingQueue.applied.get(id) ?? { name: 0, enabled: 0 };
        // A rename-only save does not touch enabled: a pending replacement keeps its own enable or disable.
        pendingQueue.applied.set(id, { name: seq, enabled: input.enabled !== undefined ? seq : fields.enabled });
      }
      return { id };
    });
  }
  const queue = saveTails.get(scope) ?? { tail: Promise.resolve(), pending: 0, applied: new Map<string, { name: number; enabled: number }>() };
  if (queue.pending >= MAX_PENDING_SAVES) throw new BadRequestError('Too many account saves are still being checked; wait for them to finish and retry.');
  const { id: targetId } = input;
  const run = async (): Promise<{ id: string; accepted?: true; warning?: string }> => {
    const check = ctx.checkClaudeCredential ?? checkClaudeCredential;
    const verdict = await check(input.type, value);
    if (verdict === 'refused') throw new BadRequestError('Claude refused this token — it may have been copied incompletely. Nothing was saved; copy it again in full and retry.');
    // A rename or toggle submitted after this replacement and already written: keep the fields it wrote, replace the rest.
    const id = await put(() => {
      const later = targetId === undefined ? undefined : queue.applied.get(targetId);
      const { name, enabled, ...rest } = input;
      return {
        ...rest,
        ...(later === undefined || later.name <= seq ? { name } : {}),
        ...(enabled !== undefined && (later === undefined || later.enabled <= seq) ? { enabled } : {}),
      };
    });
    return verdict === 'accepted'
      ? { id, accepted: true }
      : { id, warning: 'Saved, but Claude did not confirm the token (the check was inconclusive). A bad paste would only show as a 401 when a run starts.' };
  };
  const result = queue.tail.then(run, run);
  queue.pending += 1;
  queue.tail = result.catch(() => undefined).then(() => {
    queue.pending -= 1;
    if (queue.pending === 0) saveTails.delete(scope);
  });
  saveTails.set(scope, queue);
  return result;
}

function requireIds(args: Record<string, unknown>): string[] {
  const { ids } = args;
  if (!Array.isArray(ids) || ids.some((i) => typeof i !== 'string')) throw new BadRequestError('ids must be a list of credential ids');
  return ids as string[];
}

function requireId(args: Record<string, unknown>): string {
  if (typeof args.id !== 'string' || args.id === '') throw new BadRequestError('id is required');
  return args.id;
}

/** Own-scope user RPCs are refused when per-user credentials are off. */
async function userScope(ctx: RpcContext): Promise<{ svc: CredentialService; scope: ReturnType<typeof USER_SCOPE> }> {
  const svc = requireCredentials(ctx);
  const user = requireUser(ctx);
  if ((await svc.policy()) === 'off') throw new BadRequestError('per-user credentials are turned off on this hub');
  return { svc, scope: USER_SCOPE(user) };
}

function requirePolicy(args: Record<string, unknown>): CredentialPolicy {
  const v = args.policy;
  if (!(CREDENTIAL_POLICIES as readonly unknown[]).includes(v)) throw new BadRequestError(`policy must be one of: ${CREDENTIAL_POLICIES.join(', ')}`);
  return v as CredentialPolicy;
}

/** A credential write names the variable only — the value never reaches the log. */
const CREDENTIAL_AUDIT: AuditSpec = {
  action: 'settings-change',
  target: (args) => typeof args.name === 'string' && (CREDENTIAL_NAMES as readonly string[]).includes(args.name)
    ? `credential:${args.name}`
    : 'credential',
};
/** An account write names its id only (or `new`): never the name or the value. */
const ACCOUNT_AUDIT: AuditSpec = {
  action: 'settings-change',
  target: (args) => `credential-account:${typeof args.id === 'string' && /^[\w-]{1,64}$/.test(args.id) ? args.id : 'new'}`,
};
const ACCOUNT_ORDER_AUDIT: AuditSpec = { action: 'settings-change', target: () => 'credential-account:order' };
const CREDENTIAL_POLICY_AUDIT: AuditSpec = {
  action: 'settings-change',
  target: (args) => (CREDENTIAL_POLICIES as readonly unknown[]).includes(args.policy)
    ? `credential-policy:${String(args.policy)}`
    : 'credential-policy',
};

export const commands = defineCommands<CredentialsCommands>({
  get_credential_policy: async ({ ctx, caller }) => {
    const svc = requireCredentials(ctx);
    svc.assertManager(ctx.user, caller.owner);
    return { policy: await svc.policy() };
  },
  set_credential_policy: async ({ ctx, args, caller }) => {
    const svc = requireCredentials(ctx);
    svc.assertManager(ctx.user, caller.owner);
    await svc.setPolicy(requirePolicy(args));
    return null;
  },
  instance_credentials_status: async ({ ctx, caller }) => {
    const svc = requireCredentials(ctx);
    svc.assertManager(ctx.user, caller.owner);
    return svc.instanceStatus();
  },
  save_instance_account: async ({ ctx, args, caller }) => {
    const svc = requireCredentials(ctx);
    svc.assertManager(ctx.user, caller.owner);
    return checkedAccountSave(ctx, 'instance', args, (input) => svc.store.putAccount('instance', input));
  },
  delete_instance_account: async ({ ctx, args, caller }) => {
    const svc = requireCredentials(ctx);
    svc.assertManager(ctx.user, caller.owner);
    await svc.store.removeAccount('instance', requireId(args));
    return null;
  },
  reorder_instance_accounts: async ({ ctx, args, caller }) => {
    const svc = requireCredentials(ctx);
    svc.assertManager(ctx.user, caller.owner);
    await svc.store.reorderAccounts('instance', requireIds(args));
    return null;
  },
  save_instance_credential: async ({ ctx, args, caller }) => {
    const svc = requireCredentials(ctx);
    svc.assertManager(ctx.user, caller.owner);
    const { name, value } = parseCredentialInput(args);
    await svc.putInstance(name, value);
    return null;
  },
  delete_instance_credential: async ({ ctx, args, caller }) => {
    const svc = requireCredentials(ctx);
    svc.assertManager(ctx.user, caller.owner);
    await svc.removeInstance(parseCredentialName(args));
    return null;
  },
  user_credentials_status: async ({ ctx, caller }) => {
    const svc = requireCredentials(ctx);
    const enabled = (await svc.policy()) !== 'off';
    const names = ctx.user !== undefined && enabled ? await svc.store.names(USER_SCOPE(ctx.user)) : [];
    const accounts = ctx.user !== undefined && enabled ? await svc.accountViews(USER_SCOPE(ctx.user)) : [];
    const termsWarning = ctx.user !== undefined && enabled ? termsWarningFor(await svc.store.accounts(USER_SCOPE(ctx.user))) : undefined;
    const writeBackIssue = ctx.user !== undefined ? svc.codexWriteBackIssue(USER_SCOPE(ctx.user)) : undefined;
    return { enabled, admin: (caller.owner || svc.isAdmin(ctx.user)), names, accounts, ...(termsWarning !== undefined ? { termsWarning } : {}), ...(writeBackIssue !== undefined ? { writeBackIssue } : {}) };
  },
  account_usage: async ({ ctx, caller }) => {
    const svc = requireCredentials(ctx);
    const manager = caller.owner || svc.isAdmin(ctx.user);
    const enabled = ctx.user !== undefined && (await svc.policy()) !== 'off';
    const accounts = [
      ...(manager ? await svc.accountViews('instance') : []),
      ...(ctx.user !== undefined && enabled ? await svc.accountViews(USER_SCOPE(ctx.user)) : []),
    ];
    const capPct = usageCapPct();
    return { accounts, ...(capPct !== undefined ? { capPct } : {}) };
  },
  save_user_account: async ({ ctx, args }) => {
    const { svc, scope } = await userScope(ctx);
    return checkedAccountSave(ctx, scope, args, (input) => svc.store.putAccount(scope, input));
  },
  delete_user_account: async ({ ctx, args }) => {
    const { svc, scope } = await userScope(ctx);
    await svc.store.removeAccount(scope, requireId(args));
    return null;
  },
  reorder_user_accounts: async ({ ctx, args }) => {
    const { svc, scope } = await userScope(ctx);
    await svc.store.reorderAccounts(scope, requireIds(args));
    return null;
  },
  save_user_credential: async ({ ctx, args }) => {
    const svc = requireCredentials(ctx);
    const user = requireUser(ctx);
    if ((await svc.policy()) === 'off') throw new BadRequestError('per-user credentials are turned off on this hub');
    const { name, value } = parseCredentialInput(args);
    await svc.store.put(USER_SCOPE(user), name, value);
    svc.clearCodexWriteBackIssue(USER_SCOPE(user), name);
    return null;
  },
  delete_user_credential: async ({ ctx, args }) => {
    const svc = requireCredentials(ctx);
    const scope = USER_SCOPE(requireUser(ctx));
    const name = parseCredentialName(args);
    await svc.store.remove(scope, name);
    svc.clearCodexWriteBackIssue(scope, name);
    return null;
  },
}, {
  // Hub owner or admin (assertManager, 403). The remote gate binds the hub-token holder only, as documented in docs/hub.md:
  // a signed-in admin manages credentials on a hosted hub, where TASKCELL_HUB_ALLOW_ADD would otherwise have to be set for them.
  get_credential_policy: { write: false, gatedBy: 'assertManager (owner or hub admin)' },
  set_credential_policy: { write: true, remote: 'owner-only', gatedBy: 'assertManager (owner or hub admin)' },
  instance_credentials_status: { write: false, gatedBy: 'assertManager (owner or hub admin)' },
  save_instance_account: { write: true, remote: 'owner-only', gatedBy: 'assertManager (owner or hub admin)' },
  delete_instance_account: { write: true, remote: 'owner-only', gatedBy: 'assertManager (owner or hub admin)' },
  reorder_instance_accounts: { write: true, remote: 'owner-only', gatedBy: 'assertManager (owner or hub admin)' },
  save_user_account: { write: true, gatedBy: 'the signed-in caller\'s own scope (no user id is taken)', unaudited: 'a user\'s own credential, never another\'s; values are never logged' },
  delete_user_account: { write: true, gatedBy: 'the signed-in caller\'s own scope (no user id is taken)', unaudited: 'a user\'s own credential, never another\'s; values are never logged' },
  reorder_user_accounts: { write: true, gatedBy: 'the signed-in caller\'s own scope (no user id is taken)', unaudited: 'a user\'s own credential, never another\'s; values are never logged' },
  save_instance_credential: { write: true, remote: 'owner-only', gatedBy: 'assertManager (owner or hub admin)' },
  delete_instance_credential: { write: true, remote: 'owner-only', gatedBy: 'assertManager (owner or hub admin)' },
  user_credentials_status: { write: false },
  account_usage: { write: false, gatedBy: 'the caller\'s own scope, plus the instance scope for the owner or a hub admin' },
  save_user_credential: { write: true, gatedBy: 'the signed-in caller\'s own scope (no user id is taken)', unaudited: 'a user\'s own credential, never another\'s; values are never logged' },
  delete_user_credential: { write: true, gatedBy: 'the signed-in caller\'s own scope (no user id is taken)', unaudited: 'a user\'s own credential, never another\'s; values are never logged' },
}, {
  set_credential_policy: CREDENTIAL_POLICY_AUDIT,
  save_instance_account: ACCOUNT_AUDIT,
  delete_instance_account: ACCOUNT_AUDIT,
  reorder_instance_accounts: ACCOUNT_ORDER_AUDIT,
  save_instance_credential: CREDENTIAL_AUDIT,
  delete_instance_credential: CREDENTIAL_AUDIT,
});
