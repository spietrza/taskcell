import { REVIEW_TRIGGER_LABEL, resolveAdds, resolveRemovals } from '../core/labels.js';
import { readEnv } from '../core/env.js';
import { handoffMarker, handoffPing } from '../core/handoff.js';
import { hubIdentity, userGhRunner } from '../hub/hub-gh.js';
import type { StagePick } from './model-pool-routing.js';
import { describeIgnoredAuthor, isTrustedNonAuthorComment } from '../tasks/comment-trust.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isFactoryAuthored, openerAppSlugs } from './review-handoff.js';
import { parsePullRequestRef, fetchPullRequestForReview, postPullRequestReview, commentPullRequest } from './pr-review.js';
import type { PullRequestReviewTarget } from './pr-review.js';
import type { Task } from '../tasks/fetcher.js';
import {
  fetchPullRequestFeedback,
  DEFAULT_MAX_ROUNDS,
  currentBlockingReview,
  partitionActionableFeedback,
  selectActionableFeedback,
  buildRevisionPrompt,
  canScopeOut,
  checklistFindingIds,
  replyAndResolveThread,
  countRevisionRoundsFromFeedback,
  revisionBudgetResetAt,
  revisionCapMarker,
  revisionCommitsFromFeedback,
  triedLines,
  revisionMarker,
  hasCiFailedMarker,
  hasConflictMarker,
  buildItemReply,
  isBaseMergeAsk,
  isConflictItem,
  buildRevisionSummary,
  buildRevisionChecklist,
  splitRequestPoints,
  parsePointAnswers,
  classifyPoints,
  pointText,
  parseChecklistAnswers,
  buildRevisionDryRun,
  parseRevisionDiff,
  formatFileChanges,
  describeItemChange,
  guardedPoint,
  ciWatchHeads,
} from './pr-feedback.js';
import type { FeedbackItem, PullRequestFeedback } from './pr-feedback.js';
import { refreshSandboxWorkspace } from '../core/taskcell.js';
import { mergeBaseIntoWorktree, filesWithConflictMarkers, formatConflictFiles } from './base-merge.js';
import type { RunContext } from '../core/taskcell.js';
import { isFactoryBranch } from '../worktree/manager.js';
import { baseBranchOrDefault } from '../core/base-branch.js';
import { loadLessonsForTask } from '../core/lessons.js';
import { acceptanceCriteria, changedFilesOf } from './re-review.js';
import type { FollowUpPayload } from '../core/comment-ledger.js';
import { literalPrompt } from '../context/prompt-engine.js';
import { seedPrDiff } from '../context/diff-summary.js';
import { skillRegistryForRun } from '../context/skill-registry.js';
import { gateChangedFilesEnv } from '../core/gate-scope.js';
import { resolveVerifyCommand, runVerification, renderVerificationFeedback } from '../pipeline/verify.js';
import { verifyStepsNote } from '../core/verify-steps.js';
import { reviewRequestBody } from './review-body.js';
import { checkTestWeakening, renderTestWeakeningFeedback, testWeakeningWarningBlock, withTestWeakeningBlock, type TestWeakeningFinding } from '../pipeline/test-weakening.js';
import { extractPrNotesBlock, extractPrSummaryBlock, prNotesSection, prSummarySection, prSummaryText, withPrNotes, withPrSummary, withRederivedHead } from './pr-notes.js';
import { repairUntilGreen, scanRepairRescan } from '../pipeline/repair-gate.js';
import { beginRun, persistBaseMerge, replaceRunSummary, type OmitDiff } from '../core/run-store.js';
import { appendStepSummary } from '../core/step-summary.js';
import type { StepSummary, StepSummaryExit } from '../core/step-summary.js';
import type { StageOutcome } from '../pipeline/pipeline.js';
import type { RunResult } from '../core/types.js';
import { REVIEWED_LABEL, GITHUB_GATE_CONFIG_LABEL, GITHUB_SECRET_BLOCKED_LABEL, GITHUB_RATE_LIMITED_LABEL } from '../github-labels.js';
import { isRateLimitHold, rateLimitHold } from '../core/rate-limit-marker.js';
import { UsageCapError } from '../core/usage-cap.js';
import { loadGateConfig } from '../context/gate-config.js';
import { redactTiming } from '../core/run-trace.js';
import { redactForPublish, renderSecretBlockComment } from '../core/secret-scan.js';
import { credentialLabel, releaseToken, tokenProviderFor } from '../core/push-token.js';
import { resolveToken } from '../pipeline/remote-branch.js';
import { deliverChange, scanOutgoingForSecrets } from './deliver-change.js';
import { execa } from 'execa';
import { hostGitArgs } from '../worktree/host-git.js';
import { dischargePrBodyItemsBlock, extractPrBodyItemsBlock, parseSpecManifest, extractTaskIdFromPrBody, scanCommitClosingKeywords } from '../pipeline/conformance-gate.js';
import type { VerificationResult } from '../pipeline/verify.js';
import { runStages, STAGE } from '../pipeline/pipeline.js';
import { droppedCiPathsNote, droppedRulePathsNote, pushToExistingBranch, ruleFilesFallbackNote } from '../pipeline/remote-branch.js';
import { defaultGhRunner, githubDefaultBranch, GitHubTaskFetcher } from '../tasks/github.js';
import { modelFromLabels } from './source-adapter.js';
import { planRevision, planRevisionPipeline, REVIEW_TIER } from './run-plan.js';
import { readCooldowns } from '../core/model-pool.js';
import { openAgentSession } from './agent-session.js';
import type { CredentialDeps } from './agent-session.js';
import { limitPolicy, withLimitRetries } from './limit-policy.js';
import { GITHUB_REVIEW_LABEL } from '../github-labels.js';
import { WorktreeManager } from '../worktree/manager.js';
import { HeadMovedError, TaskcellError } from '../core/errors.js';
import type { GhRunner } from '../tasks/github.js';
import type { PullRequestForReview } from './pr-review.js';
import type { CommandRunner } from '../pipeline/remote-branch.js';
import type { SandboxWiring } from '../sandbox/sandbox-context.js';
import type { AgentAuth } from '../agents/auth.js';
import type { IsolatedSandboxProvider } from '../sandbox/provider.js';
import type { AgentProvider } from '../agents/provider.js';

const NEEDS_REVISION_LABEL = 'needs revision';
const TASKCELL_REVISING_LABEL = 'taskcell:revising';

/** Cap on implement-session resumes triggered by a red verification in the revise pass — one bounded repair. */
const MAX_VERIFY_REPAIRS = 1;

export interface ReviseGithubPrDeps extends CredentialDeps {
  feedbackAuthors?: string[];
  /** Logins whose PR comments count as change requests only; never trusted for round, cap or CI-watch markers. */
  commentAuthors?: string[];
  auth?: AgentAuth;
  repoPath: string;
  repoSlug?: string;
  gh?: GhRunner;
  /** Egress enclave + llm-proxy wiring from `startSandboxContext`; absent = direct mode. */
  sandboxContext?: SandboxWiring;
  /**
   * Model for the implementer/simplifier stages, as in `implement`. Overridden by a
   * `taskcell:model=<m>` label on the issue the PR body references (Closes/Part of #N) — same
   * precedence as implement's label vs. --provider-model.
   */
  providerModel?: string;
  /** Model for the review stage. */
  reviewModel?: string;
  /** Model for every stage that fell back to `fallbackProvider` (ProviderChoice.fallbackProvider); undefined = its default. */
  fallbackModel?: string;
  /** Git author for the revision commits + white-label toggle: drops the "vanguard" token from the revision marker so a client repo carries no automation branding. Set via --commit-author. */
  commitAuthor?: { name: string; email: string };
  /** Dry-run: write the diff + proposed thread replies to this local file and push/comment NOTHING. Set via --out. */
  out?: string;
  /** Skip the simplifier stage (revise never runs it; kept for the shared option shape). */
  noSimplify?: boolean;
  /** Mount the shared pnpm store into the sandbox (`--pnpm-store`; TASKCELL_PNPM_STORE=1 also enables it). */
  pnpmStore?: boolean;
  /** GitHub only: the head SHA the blocking review was on. A different current head skips the round and leaves `needs revision`; absent = always run. */
  expectedHead?: string;
  /** Maximum revision rounds before capping (default 2). */
  maxRounds?: number;
  /** Explicit verification command (else auto-detected from the worktree). */
  verifyCmd?: string;
  /** --skills dir, merged with the repo's .github/vanguard-skills/ (read from repoPath, not the PR head). */
  skillsDir?: string;
  /** Extra logins to treat as bots (beyond the built-in heuristic). */
  botLogins?: string[];
  log?: (line: string) => void;
  /** Cancels an in-flight repair resume (observed when the current agent exec ends). */
  signal?: AbortSignal;
  // Test hooks
  /** Injected sandbox provider (avoids Docker in unit tests). */
  _sandbox?: IsolatedSandboxProvider;
  /** Injected agent provider (avoids real provider CLIs and credential checks in unit tests). */
  _agent?: AgentProvider;
  /** Injected WorktreeManager (avoids requiring a real git remote in unit tests). */
  _worktrees?: WorktreeManager;
  /** Injected CommandRunner for git push (pushToExistingBranch). */
  _pushRunner?: CommandRunner;
  /**
   * Start the worktree from this branch (a 'base' start that keeps a local copy that is ahead) instead
   * of fetching the PR head. Use in tests, on a repo without an origin, to point at a local branch.
   */
  _baseBranch?: string;
  /** Test seam for the trusted instruction ref (a `_baseBranch` run has no forge to ask for the default branch). */
  _instructionRef?: string;
}

export interface ReviseGithubPrResult {
  ignoredFeedback?: Array<{ author: string; association: string }>;
  pr: PullRequestForReview;
  /** Number of feedback items addressed this round (threads replied+resolved, non-thread items commented on). */
  addressed: number;
  committed: boolean;
  pushed: boolean;
  undrafted: boolean;
  /** Absolute path of the dry-run preview file, when --out was given (push/comment were skipped). */
  dryRunOut?: string;
  /** The revision diff carried a secret (or the scan failed): nothing was committed or pushed; `addressed` counts the items abandoned. */
  secretBlocked?: boolean;
  /** The PR still conflicts with its base (the agent left markers, or a conflict finding produced no change): nothing was pushed and `needs revision` stays for a human. */
  conflictUnresolved?: string[];
}

async function editPrLabels(
  gh: GhRunner,
  repoSlug: string,
  number: number,
  labels: { add?: string[]; remove?: string[]; ensure?: string[] },
  log: (line: string) => void = console.log,
): Promise<string> {
  const args = ['pr', 'edit', String(number), '--repo', repoSlug];
  const ensure = labels.ensure ?? [];
  // The PR may still carry a pre-rename `vanguard:*` label (older workflows add them): remove the spelling it has.
  const present = async (): Promise<string[]> => {
    try {
      return ((JSON.parse(await gh(['pr', 'view', String(number), '--repo', repoSlug, '--json', 'labels'])) as { labels?: { name: string }[] }).labels ?? []).map((l) => l.name);
    } catch (err) {
      // The removals then go out as given, and a `--remove-label` for a label the repo never created fails
      // the whole edit: make sure the ensured ones exist.
      for (const label of labels.remove ?? []) if (ensure.includes(label)) await gh(['label', 'create', label, '--repo', repoSlug, '--force']).catch(() => undefined);
      throw err;
    }
  };
  for (const label of await resolveRemovals(labels.remove ?? [], present, (label) => log(`revise-pr ${repoSlug}#${number}: not removing ${label} -> the PR's labels do not show it`))) args.push('--remove-label', label);
  for (const label of await resolveAdds(labels.add ?? [], repoSlug, gh, ensure)) args.push('--add-label', label);
  // Nothing left to change (the PR lacks every label to remove): `gh pr edit` without a field flag fails.
  if (args.length === 5) return '';
  return gh(args);
}

/** What a PR/MR revision round needs from its forge: reads, notes, labels, thread replies, push scope and tasks. */
export interface ReviseForge {
  readonly kind: 'github' | 'gitlab';
  /** Log id: `owner/repo#n` or `group/project!n`. */
  readonly id: string;
  readonly repoSlug: string;
  readonly number: number;
  readonly labels: { revising: string; review: string; rateLimited: string; secretBlocked: string };
  /** Where a push goes when it is not `origin` on github.com (GitLab: the MR's own host and project). */
  readonly push: { host?: string; remote?: string };
  /** The repo's default branch: the trusted source of the reviser's instruction files. */
  defaultBranch(): Promise<string>;
  /** `ownLogin`: the login Taskcell's own notes carry, on a forge whose notes have no association (GitLab). */
  fetch(log: (line: string) => void): Promise<{ pr: PullRequestForReview; fb: PullRequestFeedback; ownLogin?: string; ciApp?: string }>;
  /** A hand-back notice (a review comment on GitHub, a note on GitLab). */
  notice(body: string): Promise<void>;
  /**
   * Whether a hand-off carrying `marker` still needs its ping: the PR is confirmed open and no trusted notice has the marker yet.
   * False when either can't be read (no ping beats a duplicate or one on a closed PR). Undefined: no pings on this forge.
   */
  handoffPending?(marker: string): Promise<boolean>;
  comment(body: string): Promise<void>;
  editLabels(labels: { add?: string[]; remove?: string[]; ensure?: string[] }, log: (line: string) => void): Promise<void>;
  /**
   * Add `label` as TASKCELL_PUSH_TOKEN, whose label events start the caller workflow, for Actions, where a `github.token`
   * label event starts nothing. Not the App: the revise caller's author gate admits listed people only, so the token's
   * account must be one of them. Eligibility is checked before the label comes off (a fresh event needs it off); a failed
   * re-add is restored as `github.token`, retried: 'lost' when even that fails. 'kept' (the label untouched or restored) when no push token is set, a write fails, or
   * the label was already applied RETRIGGERS_PER_HOUR times in the last hour (a provider still at its limit fails the new run at once).
   */
  retrigger?(label: string, alsoRemove: readonly string[], log: (line: string) => void): Promise<'fired' | 'kept' | 'lost'>;
  /** Best-effort: the secret-blocked marker. */
  flagSecretBlocked(): Promise<void>;
  /** NOT best-effort: the label is the gate for a gate-config change. */
  flagGateConfig(log: (line: string) => void): Promise<void>;
  markReady(tokenProvider: () => Promise<string | undefined>, log: (line: string) => void): Promise<void>;
  /** Convert the PR back to a draft (a no-op on one that already is). */
  markDraft(log: (line: string) => void): Promise<void>;
  requestReReview(log: (line: string) => void): Promise<void>;
  setBody(body: string): Promise<void>;
  /** Create the follow-up issue for a finding answered as out of scope (no trigger label, so no agent picks it up); its URL, when the forge can. */
  createFollowUp?(title: string, body: string): Promise<string | undefined>;
  replyAndResolve(threadId: string, body: string): Promise<void>;
  fetchTask(taskId: string): Promise<Task>;
  tokenProvider(repoPath: string): () => Promise<string | undefined>;
}

/** Loop guard for ReviseForge.retrigger. */
const RETRIGGERS_PER_HOUR = 3;

/** The GitHub side of a revision round. */
function githubForge(target: PullRequestReviewTarget, gh: GhRunner): ReviseForge {
  const { repoSlug, number } = target;
  return {
    kind: 'github',
    id: `${repoSlug}#${number}`,
    repoSlug,
    number,
    labels: { revising: TASKCELL_REVISING_LABEL, review: GITHUB_REVIEW_LABEL, rateLimited: GITHUB_RATE_LIMITED_LABEL, secretBlocked: GITHUB_SECRET_BLOCKED_LABEL },
    push: {},
    defaultBranch: () => githubDefaultBranch(repoSlug, gh),
    fetch: async (l) => {
      const [pr, fb] = await Promise.all([
        // The linked issue is resolved (trusted authors only) so an out-of-scope answer can quote its acceptance criteria.
        fetchPullRequestForReview(target, gh),
        fetchPullRequestFeedback(target, gh, l),
      ]);
      // The hub App's login, when one is configured: the CI watch may have posted as it. GraphQL gives a Bot author's bare slug (no `[bot]`).
      const botNote = fb.items.some((i) => (i.authorIsBot === true || i.author.toLowerCase().endsWith('[bot]')) && (hasCiFailedMarker(i.body) || hasConflictMarker(i.body)));
      const ciApp = botNote && readEnv('TASKCELL_APP_CLIENT_ID') ? await hubIdentity(gh).catch(() => undefined) : undefined;
      return { pr, fb, ...(ciApp?.endsWith('[bot]') ? { ciApp } : {}) };
    },
    notice: (body) => postPullRequestReview(target, body, 'comment', gh),
    handoffPending: async (marker) => {
      try {
        // Every page, trusted authors only: an outsider's copy of the marker must not suppress the ping.
        const seen = await gh(['api', `repos/${repoSlug}/pulls/${number}/reviews`, '--paginate', '--jq', `.[] | select((.body // "" | contains(${JSON.stringify(marker)})) and ((.author_association | IN("OWNER", "MEMBER", "COLLABORATOR")) or .user.type == "Bot")) | .id`]);
        if (seen.trim() !== '') return false;
        // State last, right before the notice: a PR closed while the history was read gets no ping. Revise runs on one PR are
        // serialized by the caller's concurrency group, so two cannot both find no marker.
        const { state } = JSON.parse(await gh(['pr', 'view', String(number), '--repo', repoSlug, '--json', 'state'])) as { state?: string };
        return state === 'OPEN';
      } catch {
        return false;
      }
    },
    comment: (body) => commentPullRequest(target, body, gh),
    editLabels: async (labels, l) => { await editPrLabels(gh, repoSlug, number, labels, l); },
    retrigger: async (label, alsoRemove, l) => {
      if (!readEnv('TASKCELL_PUSH_TOKEN')) return 'kept';
      const since = new Date(Date.now() - 3_600_000).toISOString();
      const filter = `.[] | select(.event == "labeled" and .label.name == ${JSON.stringify(label)} and .created_at >= ${JSON.stringify(since)}) | .id`;
      const recent = await gh(['api', `repos/${repoSlug}/issues/${number}/events`, '--paginate', '--jq', filter]).catch(() => undefined);
      if (recent === undefined) return 'kept';
      if (recent.split('\n').filter((x) => x.trim() !== '').length >= RETRIGGERS_PER_HOUR) {
        l(`revise-pr ${repoSlug}#${number}: "${label}" was applied ${RETRIGGERS_PER_HOUR}+ times in the last hour; not re-firing it again`);
        return 'kept';
      }
      const edit = (labels: { add?: string[]; remove?: string[] }): Promise<boolean> => editPrLabels(gh, repoSlug, number, labels, l).then(() => true, () => false);
      if (!(await edit({ remove: [label, ...alsoRemove] }))) return 'kept';
      if (await userGhRunner(process.env, gh)(['pr', 'edit', String(number), '--repo', repoSlug, '--add-label', label]).then(() => true, () => false)) return 'fired';
      for (let attempt = 0; attempt < 3; attempt++) if (await edit({ add: [label] })) return 'kept';
      return 'lost';
    },
    flagSecretBlocked: async () => {
      // A repo that has only the legacy spelling gets that one, not a second label beside it.
      const [blocked = GITHUB_SECRET_BLOCKED_LABEL] = await resolveAdds([GITHUB_SECRET_BLOCKED_LABEL], repoSlug, gh, [GITHUB_SECRET_BLOCKED_LABEL]);
      await gh(['pr', 'edit', String(number), '--repo', repoSlug, '--add-label', blocked]).catch(() => undefined);
    },
    flagGateConfig: (l) => addGateConfigLabel(gh, repoSlug, number, l),
    markReady: (tokenProvider, l) => markReady(gh, repoSlug, number, tokenProvider, l),
    markDraft: async (l) => {
      l(`revise-pr ${repoSlug}#${number}: draft -> pr ready --undo`);
      await gh(['pr', 'ready', String(number), '--repo', repoSlug, '--undo']);
    },
    requestReReview: (l) => requestReReview(gh, repoSlug, number, l),
    createFollowUp: async (title, body) => (await gh(['issue', 'create', '--repo', repoSlug, '--title', redactForPublish(title), '--body', redactForPublish(body)])).trim().split('\n').pop(),
    setBody: async (body) => { await gh(['pr', 'edit', String(number), '--repo', repoSlug, '--body', body]); },
    replyAndResolve: (threadId, body) => replyAndResolveThread(threadId, body, gh),
    fetchTask: (taskId) => new GitHubTaskFetcher(repoSlug, gh).fetch(taskId),
    tokenProvider: (repoPath) => tokenProviderFor(repoPath, repoSlug),
  };
}

/** Hand the PR back to a human: drop the routing labels (secret-blocked and the rate-limit hold too, so the board and the resume sweep do not re-queue it), add needs-human-review. */
async function handBackLabels(forge: ReviseForge, log: (line: string) => void): Promise<void> {
  const L = forge.labels;
  try {
    log(`revise-pr ${forge.id}: labels -> needs-human-review`);
    await forge.editLabels({ remove: [NEEDS_REVISION_LABEL, L.revising, L.secretBlocked, L.rateLimited], add: [L.review], ensure: [L.review, L.rateLimited] }, log);
  } catch (err) {
    log(`revise-pr ${forge.id}: labels -> manual label check (${err instanceof Error ? err.message : String(err)})`);
  }
}

/**
 * Run one gh call as the push token's owner first (GH_TOKEN for this call only), logging `action` with
 * the credential actually resolved, not with which env vars are set. Refused → log `refused` and retry
 * with the ambient credential.
 */
async function ghAsPushTokenOwner(
  gh: GhRunner,
  args: string[],
  tokenProvider: () => Promise<string | undefined>,
  log: (line: string) => void,
  action: string,
  refused: string,
): Promise<void> {
  const pushToken = await resolveToken(tokenProvider, undefined, log);
  log(`${action}${credentialLabel(pushToken)}`);
  if (pushToken) {
    try {
      await gh(args, { GH_TOKEN: pushToken });
      return;
    } catch {
      log(refused);
    } finally {
      await releaseToken(pushToken);
    }
  }
  await gh(args);
}

/**
 * After a push, re-request the review: drop the reviewed marker and the trigger label, then add the
 * trigger back so a fresh `labeled` event starts the review of the new head. The add goes out as the
 * TASKCELL_PUSH_TOKEN (PAT) owner, never the taskcell App: a `labeled` event from the ambient GITHUB_TOKEN
 * starts no workflow, and one sent by `taskcell[bot]` fails the review's allowed-actors gate
 * (taskcell-pr-review.yml labels App PRs with the PAT for the same reason). Without the PAT, or refused,
 * the ambient credential still sets the label but no review run starts. Best-effort.
 */
async function requestReReview(
  gh: GhRunner,
  repoSlug: string,
  number: number,
  log: (line: string) => void,
): Promise<void> {
  try {
    // The spelling the repo already has (a caller may gate on the old name only); created only when it has neither.
    const [trigger = REVIEW_TRIGGER_LABEL] = await resolveAdds([REVIEW_TRIGGER_LABEL], repoSlug, gh, [REVIEW_TRIGGER_LABEL]);
    await editPrLabels(gh, repoSlug, number, { remove: [REVIEWED_LABEL, trigger] }, log).catch(() => undefined);
    await ghAsPushTokenOwner(
      gh,
      ['pr', 'edit', String(number), '--repo', repoSlug, '--add-label', trigger],
      async () => readEnv('TASKCELL_PUSH_TOKEN') || undefined,
      log,
      `revise-pr ${repoSlug}#${number}: labels -> re-review (${trigger})`,
      `revise-pr ${repoSlug}#${number}: re-review label with the push token failed, retrying with the ambient credential (no review run will start)`,
    );
  } catch (err) {
    log(`revise-pr ${repoSlug}#${number}: re-review label -> manual label check (${err instanceof Error ? err.message : String(err)})`);
  }
}

/**
 * Flag the PR as touching gate config, so a weakening pushed in a revise round reaches the same
 * human gate the first delivery raises (source-adapter.ts). Unlike the hand-back labels this is NOT
 * best-effort: the label IS the gate, so a failed flip is reported (it propagates to the caller's
 * error path) rather than swallowed, which would hand an unflagged PR back for review. The
 * label is created (tolerantly) by resolveAdds, forced when the repo's labels cannot be listed.
 */
async function addGateConfigLabel(
  gh: GhRunner,
  repoSlug: string,
  number: number,
  log: (line: string) => void,
): Promise<void> {
  log(`revise-pr ${repoSlug}#${number}: labels -> ${GITHUB_GATE_CONFIG_LABEL}`);
  await editPrLabels(gh, repoSlug, number, { add: [GITHUB_GATE_CONFIG_LABEL], ensure: [GITHUB_GATE_CONFIG_LABEL] }, log);
}

/**
 * Un-draft the PR. With a pushToken, try `pr ready` as the token's owner first (GH_TOKEN for this one
 * call): a `ready_for_review` event from the ambient GITHUB_TOKEN starts no workflows, so the review
 * workflow's label-factory-pr job never fires on the final commit (#557). Refused (e.g. no Pull
 * requests: write) → retry with the ambient credential so the PR still leaves draft.
 */
async function markReady(
  gh: GhRunner,
  repoSlug: string,
  number: number,
  tokenProvider: () => Promise<string | undefined>,
  log: (line: string) => void,
): Promise<void> {
  await ghAsPushTokenOwner(
    gh,
    ['pr', 'ready', String(number), '--repo', repoSlug],
    tokenProvider,
    log,
    `revise-pr ${repoSlug}#${number}: undraft -> pr ready`,
    `revise-pr ${repoSlug}#${number}: pr ready with the push token failed, retrying with the ambient credential`,
  );
}

/**
 * Model pinned by a `taskcell:model=<m>` label on the issue the PR body references via a closing
 * keyword or `Part of` (extractTaskIdFromPrBody) — same override as implement's label vs.
 * --provider-model. Best-effort: a PR with no referenced issue, or a lookup that fails (deleted
 * issue, missing scope), must not block the revision — it just leaves --provider-model in place.
 */
async function modelFromSourceIssue(
  forge: ReviseForge,
  prBody: string,
  log: (line: string) => void,
): Promise<string | undefined> {
  const prId = forge.id;
  const issueTaskId = extractTaskIdFromPrBody(prBody);
  if (issueTaskId === undefined) return undefined;
  try {
    const task = await forge.fetchTask(issueTaskId);
    return modelFromLabels(task.labels, (label) =>
      log(`revise-pr ${prId}: ignoring malformed model label ${JSON.stringify(label)} on ${issueTaskId}`));
  } catch (err) {
    log(`revise-pr ${prId}: could not read labels on ${issueTaskId} (${err instanceof Error ? err.message : String(err)})`);
    return undefined;
  }
}

/**
 * The required-PR-body-item block with discharge applied. The manifest is read from non-issue-author
 * trusted comments only (the reporter must not be able to erase the disclosure); a failed lookup
 * leaves the block untouched.
 */
async function dischargedItemsBlockFor(
  forge: ReviseForge,
  deps: ReviseGithubPrDeps,
  prBody: string,
  issueTaskId: string,
  log: (line: string) => void,
): Promise<string | undefined> {
  const block = extractPrBodyItemsBlock(prBody);
  if (block === undefined) return undefined;
  try {
    const task = await forge.fetchTask(issueTaskId);
    const trust = { allowedAuthors: deps.feedbackAuthors, botLogins: deps.botLogins };
    // Dropping issue-author *trust* is not enough: a reporter who is also a member/allowlisted would
    // still count, so the reporter's own comments are excluded outright.
    const reporter = task.author?.toLowerCase();
    const specText = task.comments
      .filter((c) => c.author.toLowerCase() !== reporter && isTrustedNonAuthorComment(c, trust))
      .map((c) => c.body)
      .join('\n');
    return dischargePrBodyItemsBlock(block, parseSpecManifest(specText));
  } catch (err) {
    log(`revise-pr ${forge.id}: could not read the spec manifest on ${issueTaskId} (${err instanceof Error ? err.message : String(err)}) — PR-body items left undischarged`);
    return block;
  }
}

/**
 * Run one PR revision round: read human review feedback, apply fixes on the existing PR branch,
 * reply to and resolve addressed threads, un-draft the PR, and flip the labels.
 */
/**
 * The pool entry a revise-round stage draws on. A review-tier stage without its own pick runs on the
 * primary provider (no reviewer, or one on the same provider), so on the implementer's entry; only a
 * reviewer on another provider has no pool entry.
 */
export function revisionStagePick(
  stage: string,
  poolPicks: Record<string, StagePick>,
  primaryName: string,
  reviewerName: string | undefined,
): StagePick | undefined {
  if (!REVIEW_TIER.has(stage)) return poolPicks.implementer;
  return poolPicks.reviewer ?? ((reviewerName ?? primaryName) === primaryName ? poolPicks.implementer : undefined);
}


const oneLineTitle = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 100);

// Only a URL the forge returned counts as a created follow-up issue.
const ISSUE_URL_RE = /^https?:\/\/\S+\/issues\/(\d+)$/;

/** The implementer stage's final text across a round's outcomes. */
const implementerTextOf = (outs: readonly StageOutcome[]): string =>
  outs.filter((o) => o.name === STAGE.IMPLEMENTER).map((o) => o.result.finalText).join('\n');
export async function runRevisePullRequest(prRef: string, deps: ReviseGithubPrDeps): Promise<ReviseGithubPrResult> {
  return runReviseChange(githubForge(parsePullRequestRef(prRef, deps.repoSlug), deps.gh ?? defaultGhRunner), deps);
}

/** The revision round itself, for a PR or an MR: every forge-specific step goes through `forge`. */
export async function runReviseChange(forge: ReviseForge, configuredDeps: ReviseGithubPrDeps): Promise<ReviseGithubPrResult> {
  // Several tokens: a plan limit on one continues the round on the next (as an issue run does) instead of parking the PR.
  return withLimitRetries(forge.id, configuredDeps, (d) => runReviseRound(forge, d, new Set<string>()));
}

async function runReviseRound(forge: ReviseForge, deps: ReviseGithubPrDeps, exhausted: Set<string>): Promise<ReviseGithubPrResult> {
  const log = deps.log ?? console.log;
  const maxRounds = deps.maxRounds ?? DEFAULT_MAX_ROUNDS;

  const { id, labels: L } = forge;
  log(`revise-pr ${id}: fetch -> pr & feedback`);
  const { pr, fb, ownLogin, ciApp } = await forge.fetch(log);

  // GitHub only. PR metadata and feedback are fetched concurrently, so both heads must match: a push between the two reads shows in one of them.
  const movedTo = [pr.headRefOid, fb.headRefOid].find((h) => h !== '' && h.toLowerCase() !== deps.expectedHead?.toLowerCase());
  if (forge.kind === 'github' && deps.expectedHead !== undefined && movedTo !== undefined) {
    log(`revise-pr ${id}: head moved since the review (expected ${deps.expectedHead.slice(0, 7)}, now ${movedTo.slice(0, 7)}) — skipping, \`${NEEDS_REVISION_LABEL}\` left on the PR`);
    return { pr, addressed: 0, committed: false, pushed: false, undrafted: false };
  }

  // --out: a dry run that touches NEITHER the branch NOR the PR — the preview goes to the operator's
  // file and the absolute path comes back for `dryRunOut`.
  const writeDryRun = async (out: string, preview: string): Promise<string> => {
    const path = resolve(out);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, preview, 'utf8');
    log(`revise-pr ${id}: dry-run -> ${path} (nothing pushed or commented)`);
    return path;
  };

  const commenters = [...(deps.feedbackAuthors ?? []), ...(deps.commentAuthors ?? [])];
  const actionableOpts = {
    feedbackAuthors: commenters.length > 0 ? commenters : undefined,
    headRefOid: pr.headRefOid,
    ...(ownLogin !== undefined ? { ownLogin } : {}),
    ...(ciApp !== undefined ? { ciApp } : {}),
    ...(deps.botLogins !== undefined ? { botLogins: deps.botLogins } : {}),
  };
  const partition = partitionActionableFeedback(fb, actionableOpts);
  const { ignoredAuthors } = partition;
  // The trusted blocking review of the current head is itself the ask (the factory hands it over by label): the partition drops it as a bot's own.
  const blockingReview = isFactoryAuthored(pr) ? currentBlockingReview(fb, deps.botLogins, ownLogin, openerAppSlugs(pr.author)) : undefined;
  const actionable = blockingReview !== undefined && !partition.actionable.includes(blockingReview) ? [...partition.actionable, blockingReview] : partition.actionable;

  const ignoredFeedback = [...new Map(ignoredAuthors.map((item) => [
    `${item.author}\0${item.authorAssociation}`,
    { author: item.author, association: item.authorAssociation },
  ])).values()];
  const notes = ignoredFeedback.map(({ author, association }) =>
    `revise-pr ${id}: ignored feedback from ${describeIgnoredAuthor(author, association)}`);
  for (const note of notes) log(note);

  /** The maintainer ping for a hand-off on this head, once (a marker in an earlier trusted notice means it was sent). */
  const pingOnce = async (kind: string): Promise<string> =>
    deps.out === undefined && forge.handoffPending !== undefined && (await forge.handoffPending(handoffMarker(kind, pr.headRefOid)))
      ? `\n\n${handoffPing(forge.repoSlug, kind, pr.headRefOid)}`
      : '';
  /**
   * Explain on the PR why no revision was applied and hand the routing labels back to a human, so the
   * PR never sits in `taskcell:revising` with no trace. Notices stay unbranded: a white-label run must
   * not name the automation (or its flags) in a client repo.
   */
  const handBackWithNotice = async (reason: string, message: string, ping = ''): Promise<void> => {
    log(`revise-pr ${id}: ${reason}, posting notice`);
    await forge.notice(message + ping);
    await handBackLabels(forge, log);
  };

  // CI-watch notes (CI failed / conflict) name the head they evaluated. When nothing else was asked and none names the
  // current head, a push landed after the request: the watch evaluates the new head on its own, so skip the paid run.
  // A note older than the new head's commit is dropped by the watermark, so the stale check reads the trusted feedback
  // without it; an untrusted (forged) note never counts.
  const watchNotes = selectActionableFeedback(fb, { ...actionableOpts, feedbackAuthors: deps.feedbackAuthors, headCommittedDate: '' }).filter((i) => ciWatchHeads(i.body).length > 0);
  // Only a trusted producer's note (in watchNotes) is a CI-watch request; a comment author's look-alike is plain feedback.
  const staleRequest = actionable.length > 0
    ? actionable.every((i) => ciWatchHeads(i.body).length > 0 && watchNotes.includes(i))
    : watchNotes.length > 0; // untrusted feedback (logged above) never keeps a stale-only request alive
  if (staleRequest && !watchNotes.some((i) => ciWatchHeads(i.body).includes(pr.headRefOid))) {
    log(`revise-pr ${id}: CI-watch request was for an older head, not ${pr.headRefOid.slice(0, 7)} — skipping (the watch evaluates the new head on its own)`);
    if (deps.out === undefined) {
      await forge.editLabels({ remove: [NEEDS_REVISION_LABEL, L.revising] }, log).catch((err: unknown) =>
        log(`revise-pr ${id}: labels -> manual label check (${err instanceof Error ? err.message : String(err)})`));
    }
    return { pr, ignoredFeedback, addressed: 0, committed: false, pushed: false, undrafted: false };
  }

  if (actionable.length === 0) {
    if (notes.length > 0) {
      // Everything this round was gated out on author trust — hand it back exactly as the round cap
      // does. --out is a dry-run that touches NEITHER the branch NOR the PR, so it only logs.
      if (deps.out === undefined) {
        await handBackWithNotice('all feedback untrusted', [
          'No automated revision was applied: every review comment in this round came from an author whose feedback is not trusted for automated revisions.',
          '',
          ...ignoredFeedback.map(({ author, association }) => `- ${describeIgnoredAuthor(author, association)}`),
          '',
          'Trusted feedback comes from a repository OWNER, MEMBER or COLLABORATOR, or from an explicitly allowed login.',
        ].join('\n'));
      }
      await appendStepSummary(process.env.GITHUB_STEP_SUMMARY, {
        taskId: id, flow: 'revise-pr', provider: deps.provider ?? 'unknown',
        exit: 'no-changes', outcomes: [], notes,
      });
    }
    log(`revise-pr ${id}: no actionable feedback — skipping`);
    return { pr, ignoredFeedback, addressed: 0, committed: false, pushed: false, undrafted: false };
  }

  // A trusted human who comments after a cap notice and re-labels `needs revision` gets a fresh
  // budget: rounds are then only counted from that comment onward, so the PR is not refused again
  // for rounds that ran before the human asked for more work. A re-label with no new human comment
  // (automated or bot) leaves the cutoff undefined and the cap holds.
  const resetAt = revisionBudgetResetAt(fb, deps);
  const rounds = countRevisionRoundsFromFeedback(fb, deps, resetAt);
  // A round asked for nothing but the conflict with the base (no checklist item) may still run at the cap and
  // merges a base that git merges cleanly. Whether it WAS merge-only (uncounted, see revisionMarker) is decided
  // below from what it changed, never from the wording of the feedback. Only the agent skip on a clean merge
  // needs the strict isBaseMergeAsk (never a code ask that merely says "conflict").
  const checklist = buildRevisionChecklist(fb, actionable, deps.botLogins, ownLogin, isFactoryAuthored(pr) ? openerAppSlugs(pr.author) : []);
  // Out-of-scope answers are offered from round 2, only with the linked issue's acceptance criteria to quote.
  const scopeCriteria = rounds >= 1 && pr.linkedIssue !== undefined ? [...acceptanceCriteria(pr.linkedIssue.body)] : [];
  const findingIds = checklistFindingIds(fb, deps.botLogins, ownLogin, isFactoryAuthored(pr) ? openerAppSlugs(pr.author) : []);
  const requestPoints = splitRequestPoints(actionable, pr.baseRefName);
  const askedPoints = requestPoints.filter((p) => p.judged);
  const mergeOnlyAsk = checklist.length === 0 && actionable.every(isConflictItem);
  const strictBaseMergeAsk = mergeOnlyAsk && actionable.every((item) => isBaseMergeAsk(item, pr.baseRefName));
  const atCap = rounds >= maxRounds;
  const refuseAtCap = async (): Promise<ReviseGithubPrResult> => {
    const ping = await pingOnce('cap');
    await handBackWithNotice(`cap -> ${rounds} rounds`,
      `Revision cap reached (${rounds}/${maxRounds} rounds). No further automated revisions will be applied.\n\nWhat was tried:\n\n${triedLines(revisionCommitsFromFeedback(fb, deps)).join('\n')}\n\n${revisionCapMarker()}`, ping);
    return { pr, ignoredFeedback, addressed: 0, committed: false, pushed: false, undrafted: false };
  };
  if (atCap && !mergeOnlyAsk) return await refuseAtCap();

  if (pr.isCrossRepository) {
    // A fork PR's head branch is not on origin: fetching refs/heads/<headRefName> there (resolveStartRef
    // in taskcell.ts) would silently land on a same-named base-repo branch instead, and the push below
    // would land on it too. Refuse before any fetch, worktree or push — there is no safe revise path
    // for a fork head. Placed after the early returns above so a re-run with nothing actionable left,
    // or one past the round cap, stays as quiet here as it is for a same-repo PR.
    const notice = `Cannot revise: this PR's head branch is on ${pr.headRepositoryOwner !== '' ? `${pr.headRepositoryOwner}'s fork` : 'a fork'}, not ${forge.repoSlug}. Automated revision only pushes to branches in this repository — please revise manually.`;
    log(`revise-pr ${id}: cross-repo -> cannot revise`);
    if (deps.out !== undefined) {
      // --out was asked for a file: write the refusal there too, so the operator never gets a silent
      // "no changes" with no preview.
      const dryRunOut = await writeDryRun(deps.out, `# Revision dry run: ${id}\n\n${notice}\n`);
      return { pr, addressed: 0, committed: false, pushed: false, undrafted: false, dryRunOut };
    }
    await forge.notice(notice);
    await handBackLabels(forge, log);
    return { pr, addressed: 0, committed: false, pushed: false, undrafted: false };
  }

  const labelModel = await modelFromSourceIssue(forge, pr.body, log);
  if (labelModel !== undefined) {
    log(`revise-pr ${id}: pins the implementer model to ${labelModel} via label (overrides --provider-model)`);
  }
  // Model pools: keyed on the issue the PR implements, so the revision runs on the entry the implement run picked.
  const cooldowns = deps._agent === undefined ? await readCooldowns(deps.repoPath).catch(() => new Map<string, Date>()) : new Map<string, Date>();
  const plan = planRevision({ deps, labelModel, taskKey: extractTaskIdFromPrBody(pr.body) ?? id, cooldowns });
  deps = plan.deps;
  const { poolPicks, effectiveModel } = plan;

  const session = await openAgentSession({
    choice: deps,
    repoPath: deps.repoPath,
    usageCap: 'stages',
    ...(deps.auth !== undefined ? { auth: deps.auth } : {}),
    ...(deps.sandboxContext !== undefined ? { sandboxContext: deps.sandboxContext } : {}),
    ...(deps.pnpmStore !== undefined ? { pnpmStore: deps.pnpmStore } : {}),
    ...(deps._agent !== undefined ? { agents: { agent: deps._agent, secrets: {}, proxySecrets: {}, injectAnthropicAuth: true } } : {}),
    ...(deps._sandbox !== undefined ? { sandbox: deps._sandbox } : {}),
  });
  // The session owns the provider sidecars, sandbox and context: closed on every exit path below.
  try {
    const { agents } = session;

    const taskId = `revise-${forge.repoSlug.replace(/[^a-zA-Z0-9]/g, '-')}-${forge.number}`;
    // One RunWriter for the whole revision round, shared by the (mutually exclusive) writeStages
    // calls below, for consistency with runSourcedIssue's writer.
    const writer = beginRun(deps.repoPath, taskId, undefined, { secretEnvVars: session.credentials.keyEnvNames });
    const revisionStageMeta: { flow: string; provider: string; runKind: 'revise'; lessonIds?: string[]; skillIds?: string[] } = { flow: 'revise', provider: agents.agent.name, runKind: 'revise', lessonIds: [] };
    let outcomes: StageOutcome[] = [];
    const skippedLimits: { name: string; primaryLimitResetAt: string }[] = [];
    // The stage that was running when the round failed: a limit on it names the pool entry and provider to cool or rotate.
    let activeStage: string = STAGE.IMPLEMENTER;
    const limits = limitPolicy({
      repoPath: deps.repoPath,
      picks: { stage: (stage) => revisionStagePick(stage, poolPicks, agents.agent.name, agents.reviewAgent?.name), implementer: poolPicks.implementer, fallback: poolPicks.fallback },
      stageProvider: (stage) => (REVIEW_TIER.has(stage) ? agents.reviewAgent?.name : undefined) ?? agents.agent.name,
      ...(deps.credentialRotation !== undefined ? { rotation: deps.credentialRotation } : {}),
      ...(deps.onCredentialCooled !== undefined ? { onCredentialCooled: deps.onCredentialCooled } : {}),
      exhausted,
    });
    // For paths where the secret scan never ran: keep the cost trace, keep the diff off disk.
    // What the records were written with, so the step summary withholds the same stages (diffOmittedReason).
    let omitDiff: OmitDiff | undefined;
    // Set by the round's one stage-record write: the error path below writes only when no other path did.
    let stagesWritten = false;
    const writeStages = (meta: Parameters<typeof writer.writeStages>[1]): Promise<void> => {
      stagesWritten = true;
      return writer.writeStages(outcomes, meta);
    };
    // `noPush`: the round returns without pushing (conflict hold, unanswered items), so its lines carry noChanges.
    const writeStagesWithoutDiff = (noPush = false): Promise<void> => {
      omitDiff = 'not-scanned';
      return writeStages({ ...revisionStageMeta, omitDiff, ...(noPush ? { noChanges: true as const } : {}) });
    };
    // One block per revision in the Actions job's Summary tab (no GITHUB_STEP_SUMMARY ⇒ no-op).
    const stepSummary = (exit: StepSummaryExit, extra: Pick<StepSummary, 'error'> = {}): Promise<void> => {
      const model = outcomes.find((o) => o.name === STAGE.IMPLEMENTER)?.result.model ?? effectiveModel;
      return appendStepSummary(process.env.GITHUB_STEP_SUMMARY, {
        taskId: id,
        flow: 'revise-pr',
        provider: agents.agent.name,
        ...(model !== undefined ? { model } : {}),
        outcomes,
        notes,
        exit,
        prUrl: pr.url,
        ...(omitDiff !== undefined ? { omitDiff } : {}),
        secretValues: session.credentials.secretValues(),
        ...extra,
      });
    };

    // Starting the worktree can fail before there is a context to dispose: gh reported no head ref or
    // no head sha, or the head moved between `gh pr view` and the fetch (resolveStartRef pins the PR's
    // own sha, so a moved head is refused rather than revised). Report it and hand the labels back like
    // every other giving-up path, instead of leaving the PR in `taskcell:revising` with no comment.
    let ctx: RunContext;
    try {
      if (deps._baseBranch === undefined && (pr.headRefName === '' || pr.headRefOid === '')) {
        throw new TaskcellError(`PR ${id} has no head ref to fetch`);
      }
      // The PR head's own CLAUDE.md / AGENTS.md / .claude/ must not steer the agent that revises it: the agent
      // sees the default branch's copies (sandbox only; the head's files stay in the branch and the push).
      const instructionRef = deps._baseBranch === undefined ? await forge.defaultBranch() : deps._instructionRef;
      const skills = await skillRegistryForRun(deps.skillsDir, deps.repoPath);
      revisionStageMeta.skillIds = skills.ids();
      ctx = await session.prepare(
        {
          taskId,
          localRepoPath: deps.repoPath,
          // The worktree starts from the PR head as fetched from origin, not the base (see prepareContext
          // for the same-repo caveat). Tests point it at a local branch instead, which has no origin.
          ...(deps._baseBranch !== undefined
            ? { baseBranch: deps._baseBranch, start: 'base' as const, keepLocalIfAhead: true }
            : {
                baseBranch: baseBranchOrDefault(pr.baseRefName, `PR ${id}`),
                start: { prHead: pr.headRefName, headRefOid: pr.headRefOid },
              }),
        },
        { skills, ...(deps._worktrees !== undefined ? { worktrees: deps._worktrees } : {}) },
      );
      if (instructionRef !== undefined) ctx.instructionRef = instructionRef;
      ctx.gateConfig = await loadGateConfig(deps.repoPath, baseBranchOrDefault(pr.baseRefName, `PR ${id}`));
      ctx.ruleFiles = ctx.gateConfig.ruleFiles;
      if (ctx.gateConfig.ruleFilesFallback !== undefined) ctx.ruleFilesFallback = ctx.gateConfig.ruleFilesFallback;
    } catch (error) {
      // A hand-off pinned to the reviewed head: a push after the API reads shows here. Skip as the check above does.
      if (forge.kind === 'github' && deps.expectedHead !== undefined && error instanceof HeadMovedError) {
        log(`revise-pr ${id}: head moved since the review (expected ${deps.expectedHead.slice(0, 7)}, fetched another head) — skipping, \`${NEEDS_REVISION_LABEL}\` left on the PR`);
        return { pr, addressed: 0, committed: false, pushed: false, undrafted: false };
      }
      await stepSummary('error', { error: String(error) });
      // --out is a dry run that touches neither the branch nor the PR.
      if (deps.out === undefined) {
        const notice = `Cannot revise: could not start from this PR's head branch (\`${pr.headRefName}\` at \`${pr.headRefOid}\`) — it may have moved while this run was reading the PR. Re-label \`${NEEDS_REVISION_LABEL}\` to try again.`;
        await forge.notice(notice).catch(() => undefined);
        await handBackLabels(forge, log);
      }
      throw error;
    }
    try {
      let pipeline = planRevisionPipeline(deps, agents, effectiveModel);

      // Verify (and repair if red) before the reviewer, as the first delivery does: a repair after review would
      // change code the reviewer already read. Runs inside runStages, ahead of the reviewer stage; a round whose
      // pipeline never reaches it (agent skipped) runs it after the stages.
      let verification: VerificationResult | undefined;
      let gated = false;
      // The implementer's final text as the pre-review gate saw it (before any repair); '' when the gate never ran.
      let preGateImplementerText = '';
      // The pre-review secret scan hit: verify and repair must not run on the tainted tree; the push-time scan takes the block path.
      let gateSecretBlocked = false;
      let verifyRounds = 0;
      // Test weakening over the whole PR (every earlier commit, not just this round), so a later round
      // cannot drop a finding an earlier one introduced. PR-body justification lines clear their file.
      let weakened: TestWeakeningFinding[] = [];
      const checkWeakening = async (): Promise<TestWeakeningFinding[]> =>
        checkTestWeakening(await ctx.wm.outgoingDiff(ctx.worktreePath, `origin/${ctx.baseBranch}`), pr.body, ctx.gateConfig?.testGlobs ?? []);
      const runVerifyGate = async (outs: StageOutcome[]): Promise<{ pass: boolean; repaired: boolean }> => {
        gated = true;
        // Resolved here, on the tree the round produced: it may have changed the package.json verify/test script.
        const verifyCmd = await resolveVerifyCommand(ctx.worktreePath, deps.verifyCmd !== undefined ? { cmd: deps.verifyCmd } : {});
        const repair = await repairUntilGreen(ctx, {
          label: id,
          gate: async () => {
            if (verifyCmd !== undefined) verification = await runVerification(ctx.sandbox, verifyCmd, undefined, await gateChangedFilesEnv(ctx.worktreePath, ctx.baseBranch));
            if (verification?.stepMs !== undefined) notes.push(verifyStepsNote(++verifyRounds, verification.stepMs));
            weakened = await checkWeakening();
            const verified = verification?.passed !== false;
            return {
              pass: verified && weakened.length === 0,
              feedback: [verified ? undefined : renderVerificationFeedback(verification!), weakened.length > 0 ? renderTestWeakeningFeedback(weakened) : undefined]
                .filter((part): part is string => part !== undefined).join('\n\n'),
            };
          },
          agents,
          outcomes: outs,
          pipeline,
          maxIterations: MAX_VERIFY_REPAIRS,
          ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
          log,
        });
        return { pass: verification?.passed !== false && weakened.length === 0, repaired: repair.iterations > 0 };
      };

      // A branch that no longer merges into its base (or, in a merge-only round, any branch behind it) is merged here (a merge commit), or, when the base changed CI config or flows and the branch is the factory's, rebased onto it:
      // conflict markers are left in the worktree for the agent, and the gate below runs on the result.
      const baseName = baseBranchOrDefault(pr.baseRefName, `PR ${id}`);
      const baseMerge = await mergeBaseIntoWorktree(ctx.worktreePath, baseName, {
        ...(deps.commitAuthor !== undefined ? { authorName: deps.commitAuthor.name, authorEmail: deps.commitAuthor.email } : {}),
        // Only a factory branch (its prefix) may be rewritten; base-merge also requires every commit on it to carry the factory identity.
        factoryOwned: isFactoryBranch(pr.headRefName),
        // Asked only to bring the branch up to its base: merge a base that git merges cleanly too.
        mergeClean: mergeOnlyAsk && deps.out === undefined,
      });
      const cleanMerged = baseMerge.status === 'clean' && baseMerge.merged === true;
      // A hold: conflicts with no markers, or a base CI-config change on a branch that may not be rewritten (a clean merge too, then with no files).
      const held = baseMerge.status === 'conflicted' && (baseMerge.unresolvable.length > 0 || baseMerge.reason !== undefined);
      // Rewritten onto the base instead of merged (clean or with conflicts to resolve): force-pushed with a lease.
      const rebased = baseMerge.status !== 'skipped' && baseMerge.rebased === true;
      // One `base_merge` metric per check that ran (not for a dry run, which touches nothing); telemetry is best-effort.
      const recordBaseMerge = async (conflictedFiles: string[], resolvedBy?: 'agent' | 'human'): Promise<void> => {
        if (deps.out !== undefined || baseMerge.status === 'skipped') return;
        await persistBaseMerge(deps.repoPath, {
          repo: forge.repoSlug, pr: forge.number, base: baseName,
          outcome: baseMerge.status, conflictedFiles, ...(resolvedBy !== undefined ? { resolvedBy } : {}),
          // Recorded before the round's diff exists: what the round was asked for.
          round: mergeOnlyAsk ? 'merge-only' : 'mixed',
        }).catch(() => undefined);
      };
      if (baseMerge.status === 'clean') await recordBaseMerge([]);
      if (baseMerge.status === 'skipped') log(`revise-pr ${id}: base merge check skipped (${baseMerge.reason})`);
      const conflicted = baseMerge.status === 'conflicted' ? baseMerge.files : [];
      const flowsOnly = baseMerge.status !== 'skipped' && baseMerge.flowsOnly === true;
      const rebaseMark: { rebased?: boolean; flowsOnly?: boolean } = rebased ? { rebased, ...(flowsOnly ? { flowsOnly } : {}) } : {};
      const mergedBase = baseMerge.status === 'conflicted' && !held ? { base: baseName, files: conflicted, ...rebaseMark } : undefined;
      const forceWithLease = rebased ? pr.headRefOid : undefined;
      // Never report success on a PR that still conflicts: say so on the PR and leave `needs revision`
      // for a human (only the in-flight label goes, as for a rate limit).
      const holdForConflict = async (files: string[], reason?: string): Promise<ReviseGithubPrResult> => {
        const notice = `Could not resolve the conflict with \`${baseName}\`: ${formatConflictFiles(files)}${reason !== undefined ? ` (${reason})` : ''}. No changes were pushed; please merge \`${baseName}\` into this branch by hand.`;
        log(`revise-pr ${id}: ${notice}`);
        if (deps.out !== undefined) {
          const dryRunOut = await writeDryRun(deps.out, `# Revision dry run: ${id}\n\n${notice}\n`);
          return { pr, ignoredFeedback, addressed: 0, committed: false, pushed: false, undrafted: false, conflictUnresolved: files, dryRunOut };
        }
        await forge.notice(notice);
        await forge.editLabels({ remove: [L.revising] }, log).catch(() => undefined);
        await stepSummary('error', { error: notice });
        return { pr, ignoredFeedback, addressed: 0, committed: false, pushed: false, undrafted: false, conflictUnresolved: files };
      };

      // Conflicts with no markers to resolve (modify/delete, rename, binary), and a base CI-config change the branch may not be rewritten onto, are left to a human.
      if (baseMerge.status === 'conflicted' && held) {
        await recordBaseMerge(baseMerge.files, 'human');
        return await holdForConflict(baseMerge.unresolvable, baseMerge.reason);
      }
      if (cleanMerged) {
        log(`revise-pr ${id}: ${baseName} ${rebased ? `changed ${flowsOnly ? 'flows' : 'CI config'}, branch rebased onto it` : 'merged cleanly'}`);
        await refreshSandboxWorkspace(ctx);
      }
      if (mergedBase !== undefined) {
        log(`revise-pr ${id}: ${baseName} conflicts with the branch (${formatConflictFiles(conflicted)}) -> ${mergedBase.rebased === true ? 'rebased' : 'merged'}, agent resolves`);
        await refreshSandboxWorkspace(ctx);
      }

      // Strict base-merge ask that git merged cleanly: nothing for the agent to do, so no model call (verify and
      // push still run).
      if (strictBaseMergeAsk && cleanMerged) {
        log(`revise-pr ${id}: merge-only round merged cleanly -> agent skipped`);
      } else {
        // Override the implementer's promptTemplate with the revision prompt. It holds review comments and
        // the diff, so it goes in as a variable and is never expanded as a template (see literalPrompt).
        // Lessons for the files the PR actually changes (the diff is known here), recorded on the run.
        const lessons = await loadLessonsForTask(deps.repoPath, '', { files: changedFilesOf(pr.diff) });
        const promptVerifyCmd = await resolveVerifyCommand(ctx.worktreePath, deps.verifyCmd !== undefined ? { cmd: deps.verifyCmd } : {});
        // The prompt carries only the diff stat; the diff itself is seeded in the sandbox where the prompt points.
        await seedPrDiff(ctx.sandbox, pr.diff);
        const { promptTemplate, variables } = literalPrompt(buildRevisionPrompt(pr, actionable, mergedBase, checklist, lessons.text, promptVerifyCmd, askedPoints.map(pointText), scopeCriteria));
        // The answers-only resume runs only when answers are missing: a stalled attempt that answered everything goes to the gates as is.
        // Checklist answers only: a missing one fails the round, an unanswered request point only counts as not done.
        const answersMissing = (r: RunResult): boolean =>
          parseChecklistAnswers(r.finalText, checklist.length).some((a) => a === undefined);
        pipeline = pipeline.map((stage) =>
          stage.name === STAGE.IMPLEMENTER ? { ...stage, promptTemplate, resumeIf: answersMissing } : stage,
        );
        log(`revise-pr ${id}: agent -> implementing`);
        if (lessons.ids.length > 0) revisionStageMeta.lessonIds = lessons.ids;
        // The stages completed before the pre-review gate: a gate that throws (diff read, verify) must not lose their cost trace.
        let gatedOutcomes: StageOutcome[] = [];
        try {
          outcomes = await runStages(ctx, pipeline, {
            agent: agents.agent,
            onEvent: (event) => { if (event.type === 'stage-start') activeStage = event.name; },
            onStageSkipped: (stage, reason, primaryLimitResetAt) => {
              notes.push(`${stage} skipped: ${reason}`);
              if (primaryLimitResetAt !== undefined) skippedLimits.push({ name: stage, primaryLimitResetAt });
            },
            variables,
            ...(deps.credentialRotation !== undefined ? { holdLimitForRotation: async (provider: string) => provider === deps.credentialRotation!.provider && (await deps.credentialRotation!.hasNext()) } : {}),
            // Conflict markers left by the agent are held below; no point verifying (or repairing) them.
            gateBeforeReview: async (outs) => {
              gatedOutcomes = outs;
              // Answers written before a gate repair: the repair's final text replaces the implementer's, so they are kept here.
              preGateImplementerText = implementerTextOf(outs);
              // Unanswered items fail the round below whatever the gate says: skip the verify (minutes) and the reviewer.
              // The secret scan still runs, so a secret in the tree takes the secret-block path, not the hand-off.
              if (checklist.length > 0 && parseChecklistAnswers(preGateImplementerText, checklist.length).some((a) => a === undefined)) {
                log(`revise-pr ${id}: the implementer left blocking items unanswered -> gate and reviewer skipped`);
                gateSecretBlocked = scanOutgoingForSecrets(await ctx.wm.outgoingDiff(ctx.worktreePath), id, 'pre-review gate', session.credentials.keyEnvNames) !== undefined;
                return { pass: false };
              }
              if ((await filesWithConflictMarkers(ctx.worktreePath, conflicted)).length > 0) return { pass: false };
              // Shared with the first delivery: a secret in the tree (before or after a verify repair) ends the
              // round before the reviewer sees the diff; the push-time scan below then takes the block path.
              const scanned = await scanRepairRescan({
                scan: async () => scanOutgoingForSecrets(await ctx.wm.outgoingDiff(ctx.worktreePath), id, 'pre-review gate', session.credentials.keyEnvNames),
                repair: async () => {
                  const gate = await runVerifyGate(outs);
                  return { passed: gate.pass, repaired: gate.repaired };
                },
                diff: () => ctx.wm.diff(ctx.worktreePath),
              });
              gateSecretBlocked = scanned.secretBlock !== undefined;
              return scanned;
            },
          });
        } catch (err) {
          // Recorded by the round's error path below.
          if (gatedOutcomes.length > 0) outcomes = gatedOutcomes;
          throw err;
        }
      }
      const stillConflicted = await filesWithConflictMarkers(ctx.worktreePath, conflicted);
      if (baseMerge.status === 'conflicted') await recordBaseMerge(conflicted, stillConflicted.length > 0 ? 'human' : 'agent');
      if (stillConflicted.length > 0) {
        await writeStagesWithoutDiff(true);
        return await holdForConflict(stillConflicted);
      }

      // Every checklist item needs an answer from the agent; a missing one fails the revision rather than
      // reporting success. Only the implementer is given the checklist: a reviewer or simplifier line shaped
      // like an answer must not stand in for one. --out is a dry run and never posts.
      // This round's `<pr_notes>`: replaces the notes section; without one the previous section stays.
      const implementerText = implementerTextOf(outcomes);
      // Earlier answers first, so an answer the repair wrote again wins (the parsers keep the last one per item).
      const answerText = `${preGateImplementerText}\n${implementerText}`;
      const roundNotes = prNotesSection(implementerText);
      // This round's summary always replaces the old one (a placeholder when the agent wrote none), so none goes stale.
      const roundSummary = prSummarySection(implementerText);
      const roundSummaryText = prSummaryText(implementerText);
      if (roundNotes?.withheld) log(`revise-pr ${id}: <pr_notes> withheld from the PR body — it matched the secret scan`);
      const answers = parseChecklistAnswers(answerText, checklist.length);
      const unanswered = checklist.filter((_, i) => answers[i] === undefined);
      // `handOff`: also swap `needs revision` and the rate-limited hold (it would let the resume sweep re-queue
      // the PR) for the needs-human-review label, so the PR is not picked up for another
      // automatic round; a human re-applying `needs revision` starts a normal round again.
      const failOpenItems = async (notice: string, handOff = false): Promise<never> => {
        log(`revise-pr ${id}: ${notice}`);
        if (deps.out === undefined) {
          const ping = handOff ? await pingOnce('revise-failed') : '';
          await forge.notice(notice + ping).catch(() => undefined);
          // Not handBackPrLabels: a `taskcell:secret-blocked` marker from an earlier block stays on the PR.
          const labels = handOff
            ? { remove: [L.revising, NEEDS_REVISION_LABEL, L.rateLimited], add: [L.review], ensure: [L.review, L.rateLimited] }
            : { remove: [L.revising] };
          await forge.editLabels(labels, log)
            .catch((err: unknown) => log(`revise-pr ${id}: labels -> manual label check (${err instanceof Error ? err.message : String(err)})`));
        }
        throw new TaskcellError(`revise-pr ${id}: ${notice}`);
      };
      // Every attempt's exit, not only the last: a turn cap followed by idle resumes still names the cap.
      const implementerResult = outcomes.find((o) => o.name === STAGE.IMPLEMENTER)?.result;
      const implementerExits = implementerResult?.exitReasons ?? (implementerResult !== undefined ? [implementerResult.exitReason] : []);
      const implementerStop = implementerExits.find((r) => r === 'maxTurns' || r === 'budget_exceeded');
      const implementerStalled = [...implementerExits].reverse().find((r) => r === 'idle' || r === 'timeout');
      const turnCap = pipeline.find((s) => s.name === STAGE.IMPLEMENTER)?.maxTurns;
      const capLabel = turnCap !== undefined ? ` (${turnCap})` : '';
      // A gate secret block skips the checklist: the round never reached the reviewer, so the push-time scan
      // below hits the same tree and takes the secret-block path (masked notice, marker), not an unanswered-items hand-off.
      if (unanswered.length > 0 && !gateSecretBlocked) {
        await writeStagesWithoutDiff(true);
        const list = unanswered.map((t) => `- ${t}`).join('\n');
        // Every blocking item of the latest review is taken each round, so the advice is a hand fix, not a split.
        const handFix = 'Every blocking item of the latest review is taken each round: fix some of them by hand first, then re-apply `needs revision`';
        // A stall is named first: it is what ended the last attempt (a cap may come before it, then a resume that stalled).
        if (implementerStalled !== undefined) {
          const stalled = implementerResult && redactTiming(implementerResult, session.credentials.secretValues(), true).stalledTool;
          const detail = stalled ? ` (${stalled.tool || 'tool'} running for ${(stalled.ms / 1000).toFixed(1)}s)` : '';
          const why = implementerStalled === 'idle' ? `went silent${detail}` : 'ran out of time';
          const alsoCap = implementerStop === 'maxTurns' ? `, after hitting the turn cap${capLabel}` : '';
          return await failOpenItems(`Revision failed: the implementer ${why}${alsoCap} before answering ${unanswered.length} blocking item(s); nothing was pushed. ${handFix}; unanswered:\n${list}`, true);
        }
        if (implementerStop !== undefined) {
          const cap = implementerStop === 'maxTurns' ? `the turn cap${capLabel}` : 'its budget cap';
          return await failOpenItems(`Revision failed: the implementer hit ${cap} before answering ${unanswered.length} blocking item(s); nothing was pushed. ${handFix}; unanswered:\n${list}`, true);
        }
        return await failOpenItems(`Revision failed: ${unanswered.length} blocking item(s) have no answer (fixed / not fixed / disputed), nothing was pushed. This PR needs a hand fix; unanswered:\n${list}\n\nAfter fixing it by hand, re-apply \`needs revision\` to start a normal revision round.`, true);
      }
      if (implementerStop === 'maxTurns') log(`revise-pr ${id}: the implementer hit the turn cap${capLabel}; the revision may be partial`);
      const pointAnswers = parsePointAnswers(answerText, askedPoints.length);
      // An out-of-scope answer counts only when it was offered (round 2 on, with criteria), quotes one of those criteria verbatim,
      // answers a finding the host can name by its ID, and never for a security finding or a regression: otherwise it is kept as
      // a plain dispute, before any follow-up issue is created.
      const checklistAnswers = checklist.map((text, i) => {
        const answer = answers[i]!;
        if (answer?.outOfScope === undefined) return { text, answer };
        const refused = scopeCriteria.length === 0 ? 'not offered this round'
          : !canScopeOut(text) ? 'security or regression'
          : !scopeCriteria.includes(answer.outOfScope.criterion) ? 'the quote is not one of the issue\'s acceptance criteria'
          : !findingIds.ids.has(text) ? 'not a finding of the latest review'
          : undefined;
        return refused === undefined ? { text, answer } : { text, answer: { status: answer.status, detail: `not accepted as out of scope (${refused}): ${answer.detail}` } };
      });

      // The follow-up issue of each out-of-scope answer (no trigger label), linked from the summary comment, and the host's
      // hidden record of it for the re-review. An answer whose issue could not be created is kept as a plain dispute.
      const resolveFollowUps = async (): Promise<{ checklist: typeof checklistAnswers; records: FollowUpPayload[] }> => {
        const records: FollowUpPayload[] = [];
        const resolved = await Promise.all(checklistAnswers.map(async ({ text, answer }) => {
          if (answer.outOfScope === undefined) return { text, answer };
          // Never lets the model's own text pose as the host's link.
          const detail = answer.detail.replace(/follow-up issue:/gi, 'follow-up ref:');
          const { criterion, followUp } = answer.outOfScope;
          const url = forge.createFollowUp === undefined
            ? undefined
            : await forge.createFollowUp(redactForPublish(oneLineTitle(followUp)), redactForPublish(`Follow-up from ${pr.url}\nReviewed head: ${pr.headRefOid}\n\nFinding left out of scope: ${text}\n\nOutside the acceptance criterion: ${JSON.stringify(criterion)}\n\nDraft: ${followUp}`))
              .catch((err: unknown) => { log(`revise-pr ${id}: follow-up issue not created (${err instanceof Error ? err.message : String(err)})`); return undefined; });
          const issue = ISSUE_URL_RE.exec(url ?? '')?.[1];
          const finding = findingIds.ids.get(text);
          if (url === undefined || issue === undefined || finding === undefined) {
            return { text, answer: { status: answer.status, detail: `not accepted as out of scope (no follow-up issue was created): ${detail}` } };
          }
          records.push({ finding, review: findingIds.review, issue: Number(issue), pr: forge.number, head: pr.headRefOid, criterion });
          return { text, answer: { status: answer.status, detail: `${detail} (follow-up issue: ${url})`, outOfScope: answer.outOfScope } };
        }));
        return { checklist: resolved, records };
      };

      // Strict merge-only rounds never reached the gate inside runStages: run it now (no reviewer follows).
      if (!gated && !gateSecretBlocked) await runVerifyGate(outcomes);
      // Re-checked on the final tree: a later stage (reviewer, simplifier) may have changed it after the gate.
      weakened = await checkWeakening();
      // Weakened tests still standing make the round partial, like a red verification: never marked ready.
      const verificationFailed = (verification !== undefined && !verification.passed) || weakened.length > 0;

      // Capture round diff BEFORE commit — post-commit git diff HEAD is empty. A git failure here keeps the cost
      // trace through the round's error path.
      const revisionDiff = await ctx.wm.diff(ctx.worktreePath);
      // The gate scans the attribute-proof rendering; revisionDiff stays the stored/previewed diff.
      const gateDiff = await ctx.wm.outgoingDiff(ctx.worktreePath);
      // Merge-only is what the round did: the base was merged and the agent changed nothing outside the files that
      // conflicted (nothing at all after a clean merge). Anything else is an ordinary round: counted, re-reviewed in full.
      const mergeOnlyDiff = mergeOnlyAsk && (cleanMerged || mergedBase !== undefined) && (await ctx.wm.changedPaths(ctx.worktreePath)).every((f) => conflicted.includes(f));
      const whiteLabel = deps.commitAuthor !== undefined;

      // Same gate as the first delivery (runSourcedIssue): a secret in the agent's diff must never reach
      // a commit, the PR branch, or the --out preview a human will read and share. A scan error blocks
      // too. The block is made visible the same way: masked comment on the PR (not in white-label mode)
      // and the routing labels handed back, so the PR does not sit in `taskcell:revising`. Residual gaps,
      // shared with the first delivery: scanForSecrets skips `*.test.ts` / `tests/**` (isTestPath).
      // A custom provider's key env var is repo-configured: the secret gate cannot know its name.
      const secretEnvVars = session.credentials.keyEnvNames;
      const block = scanOutgoingForSecrets(gateDiff, id, 'revise push', secretEnvVars);
      // Repair cost merged into the implementer outcome by the gate reaches `taskcell stats` only if
      // the outcomes are persisted — the first delivery does this in runSourcedIssue. Persisted after
      // the scan so a blocked round leaves no `.diff` / `.bundle` on disk (the diff holds the secret).
      if (block !== undefined) omitDiff = true;
      // Written once the round's push outcome is known: every path that ends without a push (secret block,
      // --out dry-run, cap refusal, no changes, a failed or rejected push) flags its lines noChanges.
      const writeRoundStages = (pushed: boolean): Promise<void> => writeStages({
        ...revisionStageMeta,
        ...(pushed ? {} : { noChanges: true as const }),
        ...(roundSummaryText !== undefined ? { summary: roundSummaryText } : {}),
        ...(block !== undefined ? { omitDiff: true } : {}),
      });
      // Carried to the card's run only once the PR body holds this round's summary (after the push and setBody): a failed
      // push or body edit never leaves the card showing a summary the PR does not.
      const carrySummary = (): Promise<void> => replaceRunSummary(deps.repoPath, pr.url, roundSummaryText).catch((err: unknown) => log(`revise-pr ${id}: summary not carried to the card's run (${err instanceof Error ? err.message : String(err)})`));
      if (block !== undefined) {
        await writeRoundStages(false);
        // --out is a dry-run that touches NEITHER the branch NOR the PR: report the block on stderr only,
        // write no preview (it would carry the raw secret), and leave the labels alone.
        if (deps.out === undefined) {
          await handBackLabels(forge, log);
          // White-label runs keep the automation invisible in the client repo: no branded comment and no
          // secret-blocked label (same rule as the first delivery); the hand-back label is the one the
          // revise loop already relies on.
          if (!whiteLabel) {
            const notice = [
              renderSecretBlockComment(block, 'revision'),
              'Remove the secret from the revision and re-label `needs revision`.',
              droppedCiPathsNote(ctx.droppedCiPaths),
              droppedRulePathsNote(ctx.droppedRulePaths),
              ruleFilesFallbackNote(ctx.ruleFilesFallback),
            ].filter((part) => part !== '').join('\n\n');
            await forge.comment(notice).catch(() => undefined);
            // Same marker as the first delivery, so the board maps it to verify-failed, not to a clean hand-back.
            await forge.flagSecretBlocked();
          }
        }
        await stepSummary('secret-blocked');
        return { pr, ignoredFeedback, addressed: actionable.length, committed: false, pushed: false, undrafted: false, secretBlocked: true };
      }

      // Diff-true "what changed" point per feedback item — uses the diff, not a commit sha, so the
      // dry-run below can build proposed replies without committing.
      const diffFiles = parseRevisionDiff(revisionDiff);
      const globalPoint = formatFileChanges(diffFiles, 3, 3);
      const pointFor = (item: FeedbackItem): string =>
        guardedPoint(describeItemChange(item, diffFiles) || globalPoint, revisionDiff);

      // --out: dry-run. Write the diff + the reply we would post to each addressed item to a local file.
      // The operator reviews it, then re-runs without --out to apply. No commit / push / comment here.
      if (deps.out !== undefined) {
        await writeRoundStages(false);
        const status = verification === undefined ? 'unknown' : verification.passed ? 'pass' : 'fail';
        const preview = buildRevisionDryRun({
          repoSlug: forge.repoSlug,
          number: forge.number,
          headRefName: pr.headRefName,
          diff: revisionDiff,
          items: actionable.map((item) => ({ item, point: pointFor(item) })),
          verification: { typecheck: status, test: status },
        });
        const dryRunOut = await writeDryRun(deps.out, preview);
        await stepSummary(verificationFailed ? 'verify-failed' : 'completed');
        return { pr, ignoredFeedback, addressed: actionable.length, committed: false, pushed: false, undrafted: false, dryRunOut };
      }

      if (atCap && !mergeOnlyDiff) {
        await writeRoundStages(false);
        await stepSummary('no-changes');
        return await refuseAtCap();
      }

      log(`revise-pr ${id}: commit -> staging`);
      // Resolved at each use (push, undraft): an App installation token is minted then, not now.
      const resolvePushToken = forge.tokenProvider(deps.repoPath);
      let pushedWith = '';
      const tokenProvider = async (): Promise<string | undefined> => {
        pushedWith = '';
        const token = await resolvePushToken();
        pushedWith = credentialLabel(token);
        return token;
      };
      const gateConfigExtraGlobs = ctx.gateConfig?.extraGlobs ?? [];
      // Set once the branch is pushed: the finally records the stages with that outcome, also when delivery throws.
      let pushed = false;
      let delivery: Awaited<ReturnType<typeof deliverChange>>;
      let sha: string;
      try {
        // deliverChange owns the order: secret scan on the revision diff → commit → push onto the PR branch.
        delivery = await deliverChange(ctx, {
          taskId: id,
          commitMessage: `fix: address review feedback${mergedBase !== undefined ? ` and ${mergedBase.rebased === true ? 'rebase onto' : 'merge'} ${baseName}` : ''} (${id})`,
          ...(deps.commitAuthor !== undefined ? { commitAuthor: deps.commitAuthor } : {}),
          secretEnvVars,
          gateConfigExtraGlobs,
          target: {
            kind: 'existing-branch',
            prHeadRef: pr.headRefName,
            tokenProvider,
            ...(forge.push.host !== undefined ? { host: forge.push.host } : {}),
            ...(forge.push.remote !== undefined ? { remote: forge.push.remote } : {}),
            ...(forceWithLease !== undefined ? { forceWithLease } : {}),
            ...(deps._pushRunner !== undefined ? { runner: deps._pushRunner } : {}),
          },
        });
        if (delivery.kind === 'secret-blocked') {
          // The gate above scanned the same worktree before the --out branch and handled the block
          // (comment, labels). Reaching here means the worktree changed in between — fail loudly rather
          // than strand the PR silently.
          throw new TaskcellError(`revise-pr ${id}: secret found at delivery after a clean pre-scan`);
        }
        if (delivery.kind === 'no-changes' && mergedBase === undefined && !cleanMerged) {
          // A conflict finding that changed nothing, with no way to tell whether the branch still conflicts
          // (the base check was skipped), is a failure, not a quiet success.
          if (baseMerge.status === 'skipped' && actionable.some((item) => /\bconflict/i.test(item.body))) return await holdForConflict([]);
          // Every blocker answered as out of scope: no code change is the expected result. Follow-ups are filed, the summary posted and the re-review requested.
          if (checklist.length > 0 && checklistAnswers.every(({ answer }) => answer.outOfScope !== undefined)) {
            if (deps.out === undefined) {
              const followUps = await resolveFollowUps();
              await forge.comment(buildRevisionSummary({
                repoSlug: forge.repoSlug,
                number: forge.number,
                headRefOid: pr.headRefOid,
                commitSha: pr.headRefOid,
                addressed: [],
                deferred: [],
                verification: { typecheck: 'unknown', test: 'unknown' },
                whiteLabel,
                checklist: followUps.checklist,
                followUps: followUps.records,
              }));
              await handBackLabels(forge, log);
              await forge.requestReReview(log);
            }
            log(`revise-pr ${id}: every blocking item answered as out of scope -> no changes`);
            await stepSummary('no-changes');
            return { pr, ignoredFeedback, addressed: 0, committed: false, pushed: false, undrafted: false };
          }
          // Proof-only round: new notes (e.g. repeated-run results) answer the blockers on the unchanged head, so the
          // body is updated and the re-review requested; the reviewer judges the proof (a Revision Summary since its
          // last review makes the same head eligible again).
          if (checklist.length > 0 && roundNotes !== undefined && withPrNotes(pr.body, roundNotes.block) !== pr.body) {
            if (deps.out === undefined) {
              await forge.setBody(withPrSummary(withPrNotes(pr.body, roundNotes.block), roundSummary));
              await carrySummary();
              const followUps = await resolveFollowUps();
              await forge.comment(buildRevisionSummary({
                repoSlug: forge.repoSlug,
                number: forge.number,
                headRefOid: pr.headRefOid,
                commitSha: pr.headRefOid,
                addressed: [],
                deferred: [],
                verification: { typecheck: 'unknown', test: 'unknown' },
                whiteLabel,
                checklist: followUps.checklist,
                followUps: followUps.records,
              }));
              await handBackLabels(forge, log);
              await forge.requestReReview(log);
            }
            log(`revise-pr ${id}: proof recorded in the PR notes -> re-review on the unchanged head`);
            await stepSummary('no-changes');
            return { pr, ignoredFeedback, addressed: 0, committed: false, pushed: false, undrafted: false };
          }
          if (checklist.length > 0) {
            return await failOpenItems(`Revision pushed nothing although ${checklist.length} blocking item(s) were open:\n${checklistAnswers.map(({ text, answer }, i) => `${i + 1}. ${text} — ${answer.status}: ${answer.detail}`).join('\n')}`);
          }
          // Notes-only round: nothing is pushed, but a changed notes section still replaces the old one in place.
          if (deps.out === undefined) {
            const updated = withPrSummary(roundNotes === undefined ? pr.body : withPrNotes(pr.body, roundNotes.block), roundSummary);
            if (updated !== pr.body) await forge.setBody(updated);
            await carrySummary();
          }
          log(`revise-pr ${id}: no changes — skipping push`);
          await stepSummary('no-changes');
          return { pr, ignoredFeedback, addressed: 0, committed: false, pushed: false, undrafted: false };
        }
        if (delivery.kind === 'delivered-push') {
          sha = delivery.sha;
        } else if (delivery.kind === 'no-changes') {
          // The agent kept the branch's side of every conflict and changed nothing else: the local merge
          // (or rebased) HEAD itself is what goes out.
          await pushToExistingBranch(ctx, { prHeadRef: pr.headRefName, host: forge.push.host ?? 'github.com', ...(forge.push.remote !== undefined ? { remote: forge.push.remote } : {}), tokenProvider, ...(forceWithLease !== undefined ? { forceWithLease } : {}), ...(deps._pushRunner !== undefined ? { runner: deps._pushRunner } : {}) });
          sha = (await execa('git', hostGitArgs(['rev-parse', 'HEAD']), { cwd: ctx.worktreePath })).stdout.trim();
        } else {
          throw new TaskcellError(`unexpected delivery outcome ${delivery.kind} for an existing-branch target`);
        }
        pushed = true;
      } finally {
        // A metrics write failure must neither strand a pushed branch before its handoff nor replace a delivery error.
        await writeRoundStages(pushed).catch((err: unknown) => log(`revise-pr ${id}: run records not written (${err instanceof Error ? err.message : String(err)})`));
      }
      // After a clean merge the round is merge-only only if nothing but the merge commit goes out.
      const mergeOnly = mergeOnlyDiff && (!cleanMerged || delivery.kind === 'no-changes');
      // The delivered change's facts (deliverChange); a no-changes round has no outgoing diff, so none.
      const { configPaths, configBlock } = delivery.kind === 'delivered-push' ? delivery.facts : { configPaths: [], configBlock: '' };
      log(`revise-pr ${id}: pushed -> ${pr.headRefName}${pushedWith}`);

      // Re-derive the PR body from the CURRENT diff on every cycle so a stale `Closes #N` can never
      // survive a revision that regressed (alpha-window#901 kept a stale Closes through two review
      // requests). The referenced issue is recovered from the existing body; a red verification
      // forces the `Part of #N` path, and a commit-level closing keyword is downgraded to `Part of`.
      const issueTaskId = extractTaskIdFromPrBody(pr.body);
      if (issueTaskId !== undefined) {
        // The agent-written notes and summary sections never count: a quoted `Closes #N` there must not turn `Part of` into `Closes`.
        const scannedBody = [extractPrNotesBlock(pr.body), extractPrSummaryBlock(pr.body)].reduce<string>((b, block) => (block === undefined ? b : b.replace(block, () => '')), pr.body);
        const closeIssueOnMerge = scanCommitClosingKeywords([scannedBody], issueTaskId).length > 0;
        // Red verification, or a body already declared partial (`Part of #N` outside the notes), stays partial: without this the
        // non-closing path emits no issue line and the `Part of` line would be dropped with the rest.
        const partial = verificationFailed || (!closeIssueOnMerge && /^part of \S+#\d+[ \t]*$/im.test(scannedBody));
        const rederived = reviewRequestBody(issueTaskId, {
          closeIssueOnMerge,
          ...(partial ? { verificationFailed: true } : {}),
        });
        // reviewRequestBody only ever rebuilds the closing-keyword section; it knows nothing about the
        // `## Gate config changed` block the first delivery (or an earlier round) wrote into the body.
        // Carry it forward verbatim — otherwise this re-derivation silently drops the disclosure of a
        // weakening the gate already flagged (the label survives; the human-readable evidence would not).
        // Same for the required-PR-body-item block: it is the only record of a hand-applied obligation,
        // and holds whatever a human pasted into it.
        // Each part is rewritten in place, so every section (gate config, proof of work, verdict line, ...)
        // keeps its position: the gate-config block is left as is, the items block gets discharge applied,
        // the tests-weakened warning is replaced (added, or dropped once cleared; justification lines stay where a
        // human wrote them), and the notes section is replaced by this round's `<pr_notes>` (without one the previous section stays).
        const itemsBlock = extractPrBodyItemsBlock(pr.body);
        const dischargedItems = await dischargedItemsBlockFor(forge, deps, pr.body, issueTaskId, log);
        const withItems = itemsBlock !== undefined && dischargedItems !== undefined ? pr.body.replace(itemsBlock, () => dischargedItems) : pr.body;
        const withHead = withTestWeakeningBlock(withRederivedHead(withItems, rederived), testWeakeningWarningBlock(weakened));
        const newBody = withPrSummary(roundNotes === undefined ? withHead : withPrNotes(withHead, roundNotes.block), roundSummary);
        if (newBody !== pr.body) {
          log(`revise-pr ${id}: body -> re-derived (${partial ? 'Part of' : closeIssueOnMerge ? 'Closes' : 'no-close'})`);
          await forge.setBody(newBody);
        }
      } else {
        // No issue reference to re-derive from: only the notes and summary sections change, in place.
        const updated = withPrSummary(roundNotes === undefined ? pr.body : withPrNotes(pr.body, roundNotes.block), roundSummary);
        if (updated !== pr.body) await forge.setBody(updated);
      }
      await carrySummary();

      // Reply to and resolve each addressed thread (one reply per unique thread).
      // Map each threadId to its first actionable item to derive a per-thread point.
      const threadIdToItem = new Map<string, FeedbackItem>();
      for (const item of actionable) {
        if (item.source === 'thread' && item.threadId !== undefined && !threadIdToItem.has(item.threadId)) {
          threadIdToItem.set(item.threadId, item);
        }
      }
      await Promise.all(
        [...threadIdToItem.entries()].map(([threadId, item]) => {
          const p = pointFor(item);
          const detail = p ? `: ${p}` : '.';
          return forge.replyAndResolve(threadId, `Addressed in commit ${sha}${detail}\n\n${revisionMarker(pr.headRefOid, whiteLabel, mergeOnly)}`);
        }),
      );

      // Post a per-item referencing reply for each non-threadable feedback item.
      const nonThreadItems = actionable.filter((item) => item.source !== 'thread');
      await Promise.all(
        nonThreadItems.map((item) => forge.comment(buildItemReply(item, pointFor(item), sha, pr.headRefOid, whiteLabel, mergeOnly))),
      );

      // Post the single final round summary.
      const verificationStatus = verification === undefined ? 'unknown' : verification.passed ? 'pass' : 'fail';
      const followUps = await resolveFollowUps();
      const summaryText = buildRevisionSummary({
        repoSlug: forge.repoSlug,
        number: forge.number,
        headRefOid: pr.headRefOid,
        commitSha: sha,
        ...classifyPoints(requestPoints, pointAnswers, diffFiles.map((f) => f.path)),
        verification: { typecheck: verificationStatus, test: verificationStatus },
        whiteLabel,
        ...(followUps.checklist.length > 0 ? { checklist: followUps.checklist, followUps: followUps.records } : {}),
        ...(mergedBase !== undefined ? { mergedBase } : cleanMerged ? { mergedBase: { base: baseName, files: [], ...rebaseMark } } : {}),
        ...(mergeOnly ? { mergeOnly } : {}),
        ...(baseMerge.status === 'skipped' ? { baseCheckSkipped: { base: baseName, reason: baseMerge.reason } } : {}),
      });
      // The gate on checker config is per-push, not per-PR (#627): a weakening introduced in a later
      // revise round must carry the same disclosure and label as one present when the PR was opened,
      // or the human gate is bypassed by simply pushing it a round later. Both go out before the
      // hand-back below, so a failure to post leaves the PR in `taskcell:revising` with the round's
      // error rather than silently handing an unflagged change back for review.
      await forge.comment([summaryText, configBlock, droppedCiPathsNote(ctx.droppedCiPaths), droppedRulePathsNote(ctx.droppedRulePaths), ruleFilesFallbackNote(ctx.ruleFilesFallback)].filter((part) => part !== '').join('\n\n'));
      if (configPaths.length > 0) await forge.flagGateConfig(log);

      // Weakened tests are a partial delivery: the PR is not marked ready (the body carries the warning),
      // and one that is already ready goes back to draft so it is not re-reviewed as a full delivery.
      if (weakened.length === 0) await forge.markReady(tokenProvider, log);
      else {
        log(`revise-pr ${id}: tests weakened -> not marking ready`);
        if (!fb.isDraft) await forge.markDraft(log);
      }

      await handBackLabels(forge, log);
      // A merge-only round that resolved no conflict markers changed nothing the review covered: the previous
      // verdict stands (reviewed label kept, no review run; the approver's patch-id check sees the same change).
      if (mergeOnly && cleanMerged) log(`revise-pr ${id}: merge-only, clean merge -> keeping the previous review verdict`);
      else await forge.requestReReview(log);

      await stepSummary(verificationFailed ? 'verify-failed' : 'completed');
      return {
        pr,
        ignoredFeedback,
        addressed: actionable.length,
        committed: true,
        pushed: true,
        undrafted: weakened.length === 0,
      };
    } catch (error) {
      // Any failure after stages ran (a gate, a diff read, the weakening check) keeps their cost trace, flagged
      // noChanges; best-effort, so the original error stands. A path that already wrote its records is not written twice.
      if (!stagesWritten && outcomes.length > 0) await writeStagesWithoutDiff(true).catch((e: unknown) => log(`revise-pr ${id}: run records not written (${e instanceof Error ? e.message : String(e)})`));
      await stepSummary('error', { error: String(error) });
      // A limit no fallback rescued cools the entry (and its fallback) so the next round and other runs skip it;
      // with another token to rotate to it throws CredentialLimited and the round restarts on it.
      await limits.onRunError(error, activeStage);
      // A rate or session limit (or the usage cap) that no fallback rescued ends the round with the PR still carrying
      // `taskcell:revising` and nothing said on it, so the work sits until someone notices (#615,
      // #656). Mark it `vanguard:rate-limited` with a notice carrying the parsed reset time (posted
      // as a review comment, like the other hand-back notices here), and drop the in-flight label,
      // leaving `needs revision` in place: `taskcell resume-rate-limited` re-triggers that label
      // once the reset time has passed (or a human can re-apply it sooner).
      // Best-effort — neither the notice nor the label edit may mask the original failure. --out is
      // a dry run that touches neither the branch nor the PR. Gated on AgentError (same test as
      // pipeline.ts): a `gh`/git failure carrying GitHub's own "API rate limit exceeded" is not the
      // provider, and the notice would misname it — and after a successful push it would invite a
      // pointless second round.
      if (isRateLimitHold(error) && deps.out === undefined) {
        const { until, comment } = rateLimitHold(error, NEEDS_REVISION_LABEL);
        log(`revise-pr ${id}: ${error instanceof UsageCapError ? 'at the usage cap' : 'provider rate-limited'}, marking rate-limited until ${until.toISOString()}`);
        // Marker first, hold second: a hold without its marker is never resumed. A failed marker leaves
        // `needs revision` in place with no hold, so the request stays eligible for the next watch tick.
        // On Actions a `needs revision` restored by `github.token` starts no workflow, so the marker and hold (the
        // `taskcell-resume` sweep) are the way back: the notice is retried, and when the marker or its hold never lands the
        // trigger is re-fired as TASKCELL_PUSH_TOKEN (retrigger); with no push token it stays for a human to re-apply.
        const onActions = process.env['GITHUB_ACTIONS'] === 'true';
        let posted = false;
        for (let attempt = 0; attempt < (onActions ? 3 : 1) && !posted; attempt++) posted = await forge.notice(comment).then(() => true, () => false);
        // A posted marker without its hold is found by no sweep, so the hold write is retried, then handled like no marker.
        let holdLanded = false;
        for (let attempt = 0; attempt < 3 && !holdLanded; attempt++) holdLanded = await forge.editLabels({ remove: [L.revising], ...(posted ? { add: [L.rateLimited], ensure: [L.rateLimited] } : {}) }, log).then(() => true, () => false);
        // No marker: nothing will resume this request. A fresh `needs revision` event (the hub dedupes on the label event, the Actions caller triggers on it) retries it.
        // Once the removal landed the re-add is the request's only copy: it is retried, so one failed write does not lose it.
        const triggerRemoved = !onActions && (!posted || !holdLanded) && (await forge.editLabels({ remove: [NEEDS_REVISION_LABEL] }, log).then(() => true, () => false));
        // The trigger could not be re-fired: the posted marker's hold stays the only way back, so keep trying it. Each hold
        // write also drops the in-flight claim, which the sweep would otherwise skip after the hold is released.
        for (let attempt = 0; posted && !holdLanded && !triggerRemoved && attempt < 3; attempt++) holdLanded = await forge.editLabels({ remove: [L.revising], add: [L.rateLimited], ensure: [L.rateLimited] }, log).then(() => true, () => false);
        // On Actions a `github.token` re-add starts nothing and the resume sweep needs a marker and hold: without them,
        // re-fire the trigger as TASKCELL_PUSH_TOKEN (a fresh label event needs the label off first).
        const refire = onActions && !(posted && holdLanded) && forge.retrigger !== undefined ? await forge.retrigger(NEEDS_REVISION_LABEL, [L.revising], log) : 'kept';
        const retriggered = refire === 'fired';
        // A re-fire that lost the label (re-add and restores all failed) takes the same last-resort path as a failed cycle below.
        const lost = refire === 'lost';
        if (onActions && !(posted && holdLanded) && !retriggered) log(`revise-pr ${id}: the rate-limit ${posted ? 'hold' : 'marker'} could not be written, so no scheduled resume will pick this up; re-apply "${NEEDS_REVISION_LABEL}" after ${until.toISOString()} to retry`);
        if (triggerRemoved || lost) {
          let back = false; // each re-add also drops the in-flight claim, or the sweep would skip the restored trigger
          for (let attempt = 0; !lost && attempt < 3 && !back; attempt++) back = await forge.editLabels({ remove: [L.revising], add: [NEEDS_REVISION_LABEL] }, log).then(() => true, () => false);
          // Still no trigger: try the marker and hold again, so the resume sweep re-applies `needs revision` after the reset.
          // The hold is retried on its own: a posted marker without its hold is found by no sweep.
          const marked = !back && (posted || (await forge.notice(comment).then(() => true, () => false)));
          let held = false;
          for (let attempt = 0; marked && attempt < 3 && !held; attempt++) held = await forge.editLabels({ remove: [L.revising], add: [L.rateLimited], ensure: [L.rateLimited] }, log).then(() => true, () => false);
          // No hold either: one last trigger re-add, the only write left that keeps the request discoverable.
          if (!back && !held) back = await forge.editLabels({ remove: [L.revising], add: [NEEDS_REVISION_LABEL] }, log).then(() => true, () => false);
          if (!back && !held) log(`revise-pr ${id}: re-applying "${NEEDS_REVISION_LABEL}" and the rate-limit hold both failed; re-apply "${NEEDS_REVISION_LABEL}" to retry the request`);
        }
      }
      throw error;
    } finally {
      await limits.afterRun([...outcomes, ...skippedLimits]);
    }
  } finally {
    await session.close();
  }
}
