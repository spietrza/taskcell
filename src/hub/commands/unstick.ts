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
 * on a factory branch minted for it (githubBranchPrefixes). `number` is normalized (no leading zeroes).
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
  const prefixes = githubBranchPrefixes(number);
  const out = await gh(['api', '--paginate', `repos/${repoSlug}/pulls?state=open&per_page=100`, '--jq', '.[] | [.number, .head.ref, (.head.repo.full_name // "")] | @json']);
  for (const line of out.split('\n').filter((l) => l.trim() !== '')) {
    const [n, branch, headRepo] = JSON.parse(line) as [number, string, string];
    if (headRepo.toLowerCase() === repoSlug.toLowerCase() && prefixes.some((p) => branch.startsWith(p))) return { number: n, branch };
  }
  return undefined;
}

/** Whether revise's round cap holds on PR `number`, by revise's own rules: a trusted cap notice with no trusted human comment after it. */
async function reviseCapHolds(repoSlug: string, number: string, gh: GhRunner): Promise<boolean> {
  const fb = await fetchPullRequestFeedback({ repoSlug, number: Number(number) }, gh);
  return revisionCapNoticeAt(fb) !== undefined && revisionBudgetResetAt(fb) === undefined;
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
    const view = await readView();
    const have = view.labels.map((l) => l.name);
    // A Close whose close went through but whose label cleanup failed: a retry only finishes the cleanup (no note, no second close).
    const finishClose = action === 'close' && view.state === 'CLOSED' && heldLabels(have, CLOSE_REMOVE).length > 0;
    if (view.state !== 'OPEN' && !finishClose) throw new BadRequestError(`${id} is not open.`);
    if (pr && view.isCrossRepository === true) throw new BadRequestError(`${id} is from a fork.`);
    if (pr && !isFactoryBranch(view.headRefName)) throw new BadRequestError(`${id} is not on a factory branch.`);
    const note = finishClose ? '' : stripAllMarkers(rawNote).trim();

    if (!finishClose) {
      const { stop, stale } = await classifyItemNow(repoSlug, kind, Number(number), have, view.updatedAt, gh, await runsInCi(ctx.configDir, real).catch(() => false));
      if (stop === undefined) throw new BadRequestError(`${id} has no stop reason, so there is nothing to unstick.`);
      if (!stop.actions.includes(action)) throw new BadRequestError(`${id} stopped at "${stop.caption}", which does not allow "${REQUEST_LABEL[action]}".`);
      // A live run's claim is not a stale one: whatever the stop (a secret hold too), a claim is cleared only on its own evidence of staleness.
      if (isInFlight(have) && !stale) throw new BadRequestError(`${id} is being worked on.`);
      if (action === 'revise' && note === '' && (stop.noteRequired === true || (await reviseCapHolds(repoSlug, number, gh)))) {
        throw new BadRequestError(`${id} hit the revise cap: add a note, because the round budget resets only on a new comment from you.`);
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
    const labelStep: LabelStep = (what, fn) => step(what, done, fn);
    if (action === 'rereview') {
      await requestRereview(repoSlug, number, have, gh, remove, labelStep);
    } else if (add !== undefined) {
      const addLabel = add;
      const [label = addLabel] = await step('prepare the trigger label', done, () => resolveAdds([addLabel], repoSlug, gh, [addLabel]));
      await swapLabels(noun, repoSlug, number, have, gh, remove, label, labelStep);
    } else {
      if (!finishClose) await step(`close ${id}`, done, () => gh([noun, 'close', number, '--repo', repoSlug]).then(() => undefined));
      const drop = heldLabels(have, remove);
      const retry = `${done}; ${id} is already closed, so Close again only removes the labels`;
      if (drop.length > 0) await step('remove labels', retry, () => gh([noun, 'edit', number, '--repo', repoSlug, ...drop.flatMap((l) => ['--remove-label', l])]).then(() => undefined));
    }
    forgetBoardWaiting(real);
    return null;
  },
}, {
  unstick_item: { write: true, remote: true, repo: 'repoPath' },
}, {
  unstick_item: { action: 'item-unstick', target: repoItemTarget('id'), detail: async (_ctx, a) => [`action:${String(a.action)}`] },
});
