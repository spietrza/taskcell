// Hub command: one-click unstick actions for a stopped item (requeue, revise, rereview, close). One module per feature (see CONTRIBUTING.md). GitHub only.
import { BadRequestError } from '../../sidecar/sidecar.js';
import { commentGithubIssue, defaultGhRunner, type GhRunner } from '../../tasks/github.js';
import { commentPullRequest } from '../../runners/pr-review.js';
import { DEFAULT_GITHUB_AGENT_LABEL, NEEDS_REVISION_LABEL, resolveAdds } from '../../core/labels.js';
import { stripAllMarkers } from '../../core/comment-ledger.js';
import { GITHUB_RATE_LIMITED_LABEL, GITHUB_REVIEW_LABEL, GITHUB_SECRET_BLOCKED_LABEL, GITHUB_VERIFY_FAILED_LABEL, GITHUB_WAITING_LABEL } from '../../github-labels.js';
import { isFactoryBranch } from '../../worktree/manager.js';
import { assertRepoSlug, classifyItemNow, itemNumber } from '../needs-you.js';
import { IN_FLIGHT_LABELS, isInFlight } from '../stop-reason.js';
import { readAppConfig } from '../app-config.js';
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

/** Closing keywords in a PR body that name issue `number` of this repo (bare `#N` or `owner/repo#N`). */
const closesIssue = (body: string, repoSlug: string, number: string): boolean =>
  [...body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[:\s]+([\w.-]+\/[\w.-]+)?#(\d+)\b/gi)].some((m) => m[2] === number && (m[1] === undefined || m[1].toLowerCase() === repoSlug.toLowerCase()));

/** The open PR that already carries issue `number`, if any: it closes the issue, or sits on a factory branch minted for it. Reads every open PR (paginated). */
async function openPrFor(repoSlug: string, number: string, gh: GhRunner): Promise<{ number: number; branch: string } | undefined> {
  const out = await gh(['api', '--paginate', `repos/${repoSlug}/pulls?state=open&per_page=100`, '--jq', '.[] | [.number, .head.ref, (.body // "")] | @json']);
  const branchOf = new RegExp(`(?:^|[^0-9])${number}-[0-9a-f]{8}$`);
  for (const line of out.split('\n').filter((l) => l.trim() !== '')) {
    const [n, branch, body] = JSON.parse(line) as [number, string, string];
    if (closesIssue(body, repoSlug, number) || (isFactoryBranch(branch) && branchOf.test(branch))) return { number: n, branch };
  }
  return undefined;
}

export const commands = defineCommands<UnstickCommands>({
  unstick_item: async ({ ctx, args, allow }) => {
    const real = await allow(requireString(args, 'repoPath'));
    const id = requireString(args, 'id');
    const kind = requireOneOf(args, 'kind', ['issue', 'pr']) as 'issue' | 'pr';
    const action = requireOneOf(args, 'action', ACTIONS) as NeedsYouStopAction;
    const rawNote = optionalString(args, 'note') ?? '';
    if (rawNote.length > UNSTICK_NOTE_MAX) throw new BadRequestError(`The note is longer than ${UNSTICK_NOTE_MAX} characters.`);
    const note = stripAllMarkers(rawNote).trim();
    const repoSlug = await githubSlug(real);
    if (repoSlug === undefined) throw new BadRequestError('unstick_item: this project has no GitHub remote');
    assertRepoSlug(repoSlug);
    const number = itemNumber(repoSlug, id);
    const gh = ctx.gh ?? defaultGhRunner;
    const pr = kind === 'pr';
    const noun = pr ? 'pr' : 'issue';

    const view = JSON.parse(await gh([noun, 'view', number, '--repo', repoSlug, '--json', pr ? 'state,labels,updatedAt,headRefName,isCrossRepository' : 'state,labels,updatedAt'])) as ItemView;
    const have = view.labels.map((l) => l.name);
    if (view.state !== 'OPEN') throw new BadRequestError(`${id} is not open.`);
    if (pr && view.isCrossRepository === true) throw new BadRequestError(`${id} is from a fork.`);
    if (pr && !isFactoryBranch(view.headRefName)) throw new BadRequestError(`${id} is not on a factory branch.`);

    const stop = await classifyItemNow(repoSlug, kind, Number(number), have, view.updatedAt, gh, await runsInCi(ctx.configDir, real).catch(() => false));
    if (stop === undefined) throw new BadRequestError(`${id} has no stop reason, so there is nothing to unstick.`);
    if (!stop.actions.includes(action)) throw new BadRequestError(`${id} stopped at "${stop.caption}", which does not allow "${REQUEST_LABEL[action]}".`);
    // A live run's claim is not a stale one: only a stalled or failed run, or a hold, may have it cleared.
    if (isInFlight(have) && stop.code !== 'stale-run' && stop.code !== 'run-failed' && stop.code !== 'secret-blocked') {
      throw new BadRequestError(`${id} is being worked on.`);
    }
    if (action === 'revise' && stop.noteRequired === true && note === '') {
      throw new BadRequestError(`${id} hit the revise cap: add a note, because the round budget resets only on a new comment from you.`);
    }

    // Work out the label changes before writing anything, so a refusal leaves no trace.
    let remove: string[];
    let add: string | undefined;
    if (action === 'requeue') {
      const open = await openPrFor(repoSlug, number, gh);
      if (open !== undefined) throw new BadRequestError(`${id} already has an open pull request, #${open.number} (${open.branch}).`);
      remove = [GITHUB_SECRET_BLOCKED_LABEL, GITHUB_RATE_LIMITED_LABEL, ...IN_FLIGHT_LABELS];
      const { label } = await readAppConfig(real);
      add = label?.trim() ? label.trim() : DEFAULT_GITHUB_AGENT_LABEL;
    } else if (action === 'revise') {
      remove = [...IN_FLIGHT_LABELS, GITHUB_REVIEW_LABEL];
      add = NEEDS_REVISION_LABEL;
    } else if (action === 'rereview') {
      remove = [...IN_FLIGHT_LABELS, GITHUB_REVIEW_LABEL];
    } else {
      remove = [...IN_FLIGHT_LABELS, ...HOLD_LABELS];
    }

    if (note !== '') {
      const body = `Requested from the hub by ${actorOf(ctx).login.replace(/\s+/g, ' ')}: ${REQUEST_LABEL[action]}.\n\n${note}`;
      await step('post the note', '; no label was changed', () => (pr ? commentPullRequest({ repoSlug, number: Number(number) }, body, gh) : commentGithubIssue(repoSlug, number, body, gh)));
    }
    const done = note !== '' ? ' (the note was posted)' : '';
    const labelStep: LabelStep = (what, fn) => step(what, done, fn);
    if (action === 'rereview') {
      await requestRereview(repoSlug, number, have, gh, remove, labelStep);
    } else if (add !== undefined) {
      const [label = add] = await resolveAdds([add], repoSlug, gh, [add]);
      await swapLabels(noun, repoSlug, number, have, gh, remove, label, labelStep);
    } else {
      await step(`close ${id}`, done, () => gh([noun, 'close', number, '--repo', repoSlug]).then(() => undefined));
      const drop = heldLabels(have, remove);
      if (drop.length > 0) await step('remove labels', `${done}; ${id} is already closed`, () => gh([noun, 'edit', number, '--repo', repoSlug, ...drop.flatMap((l) => ['--remove-label', l])]).then(() => undefined));
    }
    forgetBoardWaiting(real);
    return null;
  },
}, {
  unstick_item: { write: true, remote: true, repo: 'repoPath' },
}, {
  unstick_item: { action: 'item-unstick', target: repoItemTarget('id'), detail: async (_ctx, a) => [`action:${String(a.action)}`] },
});
