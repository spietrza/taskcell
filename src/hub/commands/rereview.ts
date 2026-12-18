// Hub command: have a factory PR reviewed again. One module per feature (see CONTRIBUTING.md). GitHub only; GitLab is out of scope.
import { BadRequestError } from '../../sidecar/sidecar.js';
import { defaultGhRunner, type GhRunner } from '../../tasks/github.js';
import { hasInFlightLabel, REVIEW_TRIGGER_LABEL, resolveAdds, sameLabel } from '../../core/labels.js';
import { REVIEWED_LABEL } from '../../github-labels.js';
import { isFactoryBranch } from '../../worktree/manager.js';
import { assertRepoSlug, itemNumber } from '../needs-you.js';
import { defineCommands, requireString, githubSlug, repoItemTarget } from '../command-kit.js';

export interface RereviewCommands {
  /** HUB_ONLY: put an open factory PR (same-repo, factory branch, no review or revise in flight) back through review: drops
   *  `taskcell:reviewed` and the review trigger and re-adds the trigger, as the hub's `gh` identity. The review starts only
   *  if that identity is an allowed actor of the repo's review workflow, which the hub cannot check. GitHub only. */
  rereview_pr: { args: { repoPath: string; id: string }; result: void };
}

/** The labels of `have` that are any of `names`, as the item spells them (either spelling, any case). */
export const heldLabels = (have: readonly string[], names: readonly string[]): string[] =>
  have.filter((h) => names.some((n) => sameLabel(h.toLowerCase(), n.toLowerCase())));

/** Runs one named label step; the caller may wrap a failure so it names the step. */
export type LabelStep = (what: string, fn: () => Promise<void>) => Promise<void>;
const plainStep: LabelStep = (_what, fn) => fn();

/**
 * Drop `remove` and add `add` (the spelling to write) in ONE edit, so a failed add cannot leave the item stripped of the labels
 * that made it stop. When the item already carries `add` it is first removed alone (a label already on fires no new event); a
 * failure there changes nothing else. `have` is the item's labels.
 */
export async function swapLabels(noun: 'pr' | 'issue', repoSlug: string, number: string, have: readonly string[], gh: GhRunner, remove: readonly string[], add: string, step: LabelStep = plainStep): Promise<void> {
  const target = [noun, 'edit', number, '--repo', repoSlug];
  const again = heldLabels(have, [add]);
  if (again.length > 0) await step('remove the trigger label', () => gh([...target, ...again.flatMap((l) => ['--remove-label', l])]).then(() => undefined));
  const drop = heldLabels(have, remove).filter((l) => !again.includes(l));
  await step('change the labels and add the trigger', () => gh([...target, ...drop.flatMap((l) => ['--remove-label', l]), '--add-label', add]).then(() => undefined));
}

/**
 * The label changes that put a PR back through review: drops `taskcell:reviewed` and `also`, and re-adds the review trigger in
 * the spelling the repo has (created only when it has neither). `have` is the PR's labels.
 */
export async function requestRereview(repoSlug: string, number: string, have: readonly string[], gh: GhRunner, also: readonly string[] = [], step?: LabelStep): Promise<void> {
  const [trigger = REVIEW_TRIGGER_LABEL] = await resolveAdds([REVIEW_TRIGGER_LABEL], repoSlug, gh, [REVIEW_TRIGGER_LABEL]);
  await swapLabels('pr', repoSlug, number, have, gh, [REVIEWED_LABEL, ...also], trigger, step);
}

export const commands = defineCommands<RereviewCommands>({
  rereview_pr: async ({ ctx, args, allow }) => {
    const real = await allow(requireString(args, 'repoPath'));
    const id = requireString(args, 'id');
    const repoSlug = await githubSlug(real);
    if (repoSlug === undefined) throw new BadRequestError('rereview_pr: this project has no GitHub remote');
    assertRepoSlug(repoSlug);
    const number = itemNumber(repoSlug, id);
    const gh = ctx.gh ?? defaultGhRunner;
    const pr = JSON.parse(await gh(['pr', 'view', number, '--repo', repoSlug, '--json', 'state,labels,headRefName,isCrossRepository'])) as {
      state: string;
      labels: { name: string }[];
      headRefName: string;
      isCrossRepository: boolean;
    };
    const have = pr.labels.map((l) => l.name);
    if (pr.state !== 'OPEN') throw new BadRequestError(`${id} is not open`);
    if (pr.isCrossRepository) throw new BadRequestError(`${id} is from a fork`);
    if (!isFactoryBranch(pr.headRefName)) throw new BadRequestError(`${id} is not on a factory branch`);
    if (hasInFlightLabel(have)) throw new BadRequestError(`${id} is being reviewed, revised or run`);
    await requestRereview(repoSlug, number, have, gh);
    return null;
  },
}, {
  rereview_pr: { write: true, remote: true, repo: 'repoPath' },
}, {
  rereview_pr: { action: 'pr-rereview', target: repoItemTarget('id') },
});
