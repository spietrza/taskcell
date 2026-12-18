// Hub command: one-click unstick actions for a stopped item (requeue, revise, rereview, close). One module per feature (see CONTRIBUTING.md). GitHub only.
import { BadRequestError } from '../../sidecar/sidecar.js';
import { commentGithubIssue, defaultGhRunner, type GhRunner } from '../../tasks/github.js';
import { commentPullRequest } from '../../runners/pr-review.js';
import { DEFAULT_GITHUB_AGENT_LABEL, NEEDS_REVISION_LABEL, resolveAdds } from '../../core/labels.js';
import { stripAllMarkers } from '../../core/comment-ledger.js';
import { GITHUB_RATE_LIMITED_LABEL, GITHUB_REVIEW_LABEL, GITHUB_SECRET_BLOCKED_LABEL, GITHUB_VERIFY_FAILED_LABEL, GITHUB_WAITING_LABEL } from '../../github-labels.js';
import { isFactoryBranch } from '../../worktree/manager.js';
import { githubBranchPrefixes } from '../../tasks/overlap.js';
import { fetchPullRequestFeedback, revisionBudgetResetAt, revisionCapNoticeAt } from '../../runners/pr-feedback.js';
import { assertRepoSlug, classifyItemNow, itemNumber } from '../needs-you.js';
import { IN_FLIGHT_LABELS, isInFlight } from '../stop-reason.js';
import { readAppConfigStrict } from '../app-config.js';
import { isBotLogin } from '../../tasks/comment-trust.js';
import { forgetBoardWaiting, runsInCi } from '../asking.js';
import { actorOf, defineCommands, githubSlug, optionalString, repoItemTarget, requireOneOf, requireString } from '../command-kit.js';
import { heldLabels, requestRereview, swapLabels, type LabelStep } from './rereview.js';
import type { NeedsYouStopAction } from '../../wire.js';

export const UNSTICK_NOTE_MAX = 4000;

export interface UnstickCommands {
  /** HUB_ONLY: unstick a stopped waiting item as the hub's `gh` identity: re-queue an issue, send a PR to revise or review again, or close
   *  either. Re-reads the item and refuses (400, nothing written) unless its stop reason allows `action`. An optional `note` (≤ 4000
   *  characters) is posted first as a comment; a failed comment changes no label. GitHub only. */
  unstick_item: { args: { repoPath: string; id: string; kind: 'issue' | 'pr'; action: NeedsYouStopAction; note?: string }; result: void };
}

const ACTIONS: readonly NeedsYouStopAction[] = ['requeue', 'revise', 'rereview', 'close'];
const REQUEST_LABEL: Record<NeedsYouStopAction, string> = { requeue: 'queue again', revise: 'send to revise', rereview: 'review again', close: 'close' };

/** Labels that hold an item in the waiting list besides the in-flight ones; closing drops them too. */
const HOLD_LABELS: readonly string[] = [GITHUB_SECRET_BLOCKED_LABEL, GITHUB_RATE_LIMITED_LABEL, GITHUB_REVIEW_LABEL, GITHUB_VERIFY_FAILED_LABEL, GITHUB_WAITING_LABEL];
const CLOSE_REMOVE: readonly string[] = [...IN_FLIGHT_LABELS, ...HOLD_LABELS];

interface ItemView {
  state: string;
  labels: { name: string }[];
  updatedAt?: string;
  headRefName?: string;
  isCrossRepository?: boolean;
}

/** Run one step; a failure names it (and what was already done), so a half-applied action is never a mystery. */
async function step<T>(what: string, done: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw new Error(`Could not ${what}${done}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** An item's state and label set, for telling whether it changed between two reads (labels in any case and order). */
const viewKey = (v: ItemView): string => `${v.state}\n${v.labels.map((l) => l.name.toLowerCase()).sort().join('\n')}`;

/** Open PRs GitHub itself links to an issue as closing it (closing keywords it parsed, or the Development panel). */
const LINKED_PRS_QUERY = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){closedByPullRequestsReferences(first:50,includeClosedPrs:false){nodes{number headRefName state}}}}}';

/**
 * The open PR that already carries issue `number`, if any: one GitHub links to the issue, or one from this repo (not a fork)
 * on a factory branch minted for it (githubBranchPrefixes of the GitHub runner's task id `owner/repo#N`, and of a bare `N`).
 * `number` is normalized (no leading zeroes).
 */
async function openPrFor(repoSlug: string, number: string, gh: GhRunner): Promise<{ number: number; branch: string } | undefined> {
  const [owner = '', name = ''] = repoSlug.split('/');
  const linked = JSON.parse(await gh(['api', 'graphql', '-f', `query=${LINKED_PRS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`])) as {
    errors?: { message?: string }[];
    data?: { repository?: { issue?: { closedByPullRequestsReferences?: { nodes?: { number: number; headRefName: string; state: string }[] } } } };
  };
  if (linked.errors !== undefined) throw new Error(linked.errors.map((e) => e.message ?? 'unknown error').join('; '));
  const hit = (linked.data?.repository?.issue?.closedByPullRequestsReferences?.nodes ?? []).find((p) => p.state === 'OPEN');
  if (hit !== undefined) return { number: hit.number, branch: hit.headRefName };
  const prefixes = [...githubBranchPrefixes(`${repoSlug}#${number}`), ...githubBranchPrefixes(number)].map((p) => p.toLowerCase());
  const out = await gh(['api', '--paginate', `repos/${repoSlug}/pulls?state=open&per_page=100`, '--jq', '.[] | [.number, .head.ref, (.head.repo.full_name // "")] | @json']);
  for (const line of out.split('\n').filter((l) => l.trim() !== '')) {
    const [n, branch, headRepo] = JSON.parse(line) as [number, string, string];
    if (headRepo.toLowerCase() === repoSlug.toLowerCase() && prefixes.some((p) => branch.toLowerCase().startsWith(p))) return { number: n, branch };
  }
  return undefined;
}

/**
 * Whether revise's round cap holds on PR `number`, by revise's own rules: a trusted cap notice with no trusted human comment
 * after it. Every caller of the revise runner leaves its `botLogins` unset (the built-in bot rules only), so the hub adds only
 * logins that can be no reset either way: Actions, and the hub's `gh` identity (a comment the hub may have posted). The
 * runner's extra feedback authors are unknown here and could only widen a reset, so leaving them out errs towards asking for a
 * note. Also returns that identity, the author of the note the hub would post.
 */
async function reviseCap(repoSlug: string, number: string, gh: GhRunner): Promise<{ holds: boolean; self: string }> {
  const [fb, login] = await Promise.all([fetchPullRequestFeedback({ repoSlug, number: Number(number) }, gh), gh(['api', 'user', '--jq', '.login'])]);
  const self = login.trim();
  const trust = { botLogins: ['github-actions[bot]', self].filter((l) => l !== '') };
  return { holds: revisionCapNoticeAt(fb, trust) !== undefined && revisionBudgetResetAt(fb, trust) === undefined, self };
}

/** An item's issue events (a PR's too), oldest first: event id, event, label name. */
async function itemEvents(repoSlug: string, number: string, gh: GhRunner): Promise<{ id: string; event: string; label: string }[]> {
  const out = await gh(['api', '--paginate', `repos/${repoSlug}/issues/${number}/events?per_page=100`, '--jq', '.[] | [(.id | tostring), .event, (.label.name // "")] | @json']);
  return out.split('\n').filter((l) => l.trim() !== '').map((l) => {
    const [id, event, label] = JSON.parse(l) as [string, string, string];
    return { id, event, label };
  });
}

export const commands = defineCommands<UnstickCommands>({
  unstick_item: async ({ ctx, args, allow }) => {
    const real = await allow(requireString(args, 'repoPath'));
    const id = requireString(args, 'id');
    const kind = requireOneOf(args, 'kind', ['issue', 'pr']) as 'issue' | 'pr';
    const action = requireOneOf(args, 'action', ACTIONS) as NeedsYouStopAction;
    const rawNote = optionalString(args, 'note') ?? '';
    if (rawNote.length > UNSTICK_NOTE_MAX) throw new BadRequestError(`The note is longer than ${UNSTICK_NOTE_MAX} characters.`);
    const repoSlug = await githubSlug(real);
    if (repoSlug === undefined) throw new BadRequestError('unstick_item: this project has no GitHub remote');
    assertRepoSlug(repoSlug);
    // `itemNumber` accepts leading zeroes; every read, write and branch match below uses the one normalized form.
    const number = String(Number(itemNumber(repoSlug, id)));
    const gh = ctx.gh ?? defaultGhRunner;
    const pr = kind === 'pr';
    const noun = pr ? 'pr' : 'issue';

    const readView = async (): Promise<ItemView> =>
      JSON.parse(await gh([noun, 'view', number, '--repo', repoSlug, '--json', pr ? 'state,labels,updatedAt,headRefName,isCrossRepository' : 'state,labels,updatedAt'])) as ItemView;
    // The item's events before its first read: a claim event not among them came after it, whatever its timestamp.
    const seen = new Set((await itemEvents(repoSlug, number, gh)).map((e) => e.id));
    const view = await readView();
    const have = view.labels.map((l) => l.name);
    // A closed item is refused whoever closed it: nothing here can tell a failed Close's cleanup from a manual close.
    if (view.state !== 'OPEN') throw new BadRequestError(`${id} is not open.`);
    if (pr && view.isCrossRepository === true) throw new BadRequestError(`${id} is from a fork.`);
    if (pr && !isFactoryBranch(view.headRefName)) throw new BadRequestError(`${id} is not on a factory branch.`);
    const note = stripAllMarkers(rawNote).trim();

    const { stop, stale } = await classifyItemNow(repoSlug, kind, Number(number), have, view.updatedAt, gh, await runsInCi(ctx.configDir, real).catch(() => false));
    if (stop === undefined) throw new BadRequestError(`${id} has no stop reason, so there is nothing to unstick.`);
    if (!stop.actions.includes(action)) throw new BadRequestError(`${id} stopped at "${stop.caption}", which does not allow "${REQUEST_LABEL[action]}".`);
    // A live run's claim is not a stale one: whatever the stop (a secret hold too), a claim is cleared only on its own evidence of staleness.
    if (isInFlight(have) && !stale) throw new BadRequestError(`${id} is being worked on.`);
    if (action === 'revise') {
      const cap = await reviseCap(repoSlug, number, gh);
      // Revise's own cap rule decides, not the list's `noteRequired`: a trusted human's comment may already have reset the budget.
      if (cap.holds) {
        // Revise resets its round budget only on a trusted human's comment; one the hub posts as a bot would not count.
        if (cap.self === '' || isBotLogin(cap.self)) {
          throw new BadRequestError(`${id} hit the revise cap, and the hub posts as ${cap.self || 'an unknown identity'}, whose comment does not reset the round budget: comment on the PR on GitHub as yourself, then send it to revise.`);
        }
        if (note === '') throw new BadRequestError(`${id} hit the revise cap: add a note, because the round budget resets only on a new comment from you.`);
      }
    }

    // Work out the label changes before writing anything, so a refusal leaves no trace.
    let remove: readonly string[];
    let add: string | undefined;
    if (action === 'requeue') {
      const open = await openPrFor(repoSlug, number, gh);
      if (open !== undefined) throw new BadRequestError(`${id} already has an open pull request, #${open.number} (${open.branch}).`);
      remove = [GITHUB_SECRET_BLOCKED_LABEL, GITHUB_RATE_LIMITED_LABEL, ...IN_FLIGHT_LABELS];
      const { label } = await readAppConfigStrict(real);
      add = label?.trim() ? label.trim() : DEFAULT_GITHUB_AGENT_LABEL;
    } else if (action === 'revise') {
      remove = [...IN_FLIGHT_LABELS, GITHUB_REVIEW_LABEL];
      add = NEEDS_REVISION_LABEL;
    } else if (action === 'rereview') {
      remove = [...IN_FLIGHT_LABELS, GITHUB_REVIEW_LABEL];
    } else {
      remove = CLOSE_REMOVE;
    }

    // The item must still be as classified: a run that claimed it (or anything else that changed it) since the first read wins.
    const recheck = async (done: string): Promise<void> => {
      if (viewKey(await step(`re-read ${id}`, done, readView)) !== viewKey(view)) {
        throw new BadRequestError(`${id} changed while this was being requested${done}; no label was changed.`);
      }
    };
    await recheck('');
    const done = note !== '' ? ' (the note was posted)' : '';
    if (note !== '') {
      const body = `Requested from the hub by ${actorOf(ctx).login.replace(/\s+/g, ' ')}: ${REQUEST_LABEL[action]}.\n\n${note}`;
      await step('post the note', '; no label was changed', () => (pr ? commentPullRequest({ repoSlug, number: Number(number) }, body, gh) : commentGithubIssue(repoSlug, number, body, gh)));
      await recheck(done);
    }
    // Any claim removed below was stale at the first read. Right before each label write and the close, an in-flight label event
    // that was not there before the first read is a run that took the item meanwhile, a first claim on an unclaimed item too:
    // nothing more is written.
    const claimMoved = async (sofar: string): Promise<boolean> =>
      (await step(`re-read the events of ${id}`, sofar, () => itemEvents(repoSlug, number, gh)))
        .some((e) => (e.event === 'labeled' || e.event === 'unlabeled') && heldLabels([e.label], IN_FLIGHT_LABELS).length > 0 && !seen.has(e.id));
    const claimStillStale = async (sofar: string): Promise<void> => {
      if (await claimMoved(sofar)) throw new BadRequestError(`${id} was claimed or released while this was being requested${sofar}; its claim was left in place.`);
    };
    let sofar = done;
    const labelStep: LabelStep = async (what, fn) => {
      await claimStillStale(sofar);
      await step(what, sofar, fn);
      sofar = `${sofar === '' ? ' (' : `${sofar.slice(0, -1)}; `}${what}: done)`;
    };
    if (action === 'rereview') {
      await requestRereview(repoSlug, number, have, gh, remove, labelStep);
    } else if (add !== undefined) {
      const addLabel = add;
      const [label = addLabel] = await step('prepare the trigger label', done, () => resolveAdds([addLabel], repoSlug, gh, [addLabel]));
      await swapLabels(noun, repoSlug, number, have, gh, remove, label, labelStep);
    } else {
      // A claim taken since the first read (a first one, or one re-acquired with the same labels) keeps the item open.
      await claimStillStale(done);
      await step(`close ${id}`, done, () => gh([noun, 'close', number, '--repo', repoSlug]).then(() => undefined));
      // GitHub has no conditional close, so a claim can still land between that check and the close: one that did gets the item
      // reopened, so its run goes on against an open item. Checked again before the label cleanup.
      const closed = `${done}; ${id} was closed`;
      const reopenIfClaimed = async (): Promise<void> => {
        if (!(await claimMoved(closed))) return;
        await step(`reopen ${id}`, `${closed} while a run claimed it, so reopen it on GitHub`, () => gh([noun, 'reopen', number, '--repo', repoSlug]).then(() => undefined));
        throw new BadRequestError(`${id} was claimed while it was being closed${done}; it was reopened and its claim was left in place.`);
      };
      await reopenIfClaimed();
      const drop = heldLabels(have, remove);
      const retry = `${done}; ${id} is already closed, so remove these labels on GitHub: ${drop.join(', ')}`;
      if (drop.length > 0) {
        await reopenIfClaimed();
        await step('remove labels', retry, () => gh([noun, 'edit', number, '--repo', repoSlug, ...drop.flatMap((l) => ['--remove-label', l])]).then(() => undefined));
      }
    }
    forgetBoardWaiting(real);
    return null;
  },
}, {
  unstick_item: { write: true, remote: true, repo: 'repoPath' },
}, {
  unstick_item: { action: 'item-unstick', target: repoItemTarget('id'), detail: async (_ctx, a) => [`action:${String(a.action)}`] },
});
