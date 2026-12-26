import { deliveredChangeFacts, type DeliveredChangeFacts } from '../context/gate-config.js';
import { extractDiffFiles } from '../pipeline/conformance-gate.js';
import { commitStage } from '../pipeline/pipeline.js';
import { publishForReview, pushToExistingBranch } from '../pipeline/remote-branch.js';
import {
  INJECTED_REDACTION,
  injectedLineSuffix,
  injectedSecretValues,
  redactInjectedSecrets,
  scanForInjectedSecrets,
  scanForSecrets,
  withRegisteredSecretValues,
} from '../core/secret-scan.js';
import { scanCommitClosingKeywords } from '../pipeline/conformance-gate.js';
import type { SecretBlock } from '../core/secret-scan.js';
import type { CommitClosingLeak } from '../pipeline/conformance-gate.js';
import type { RunContext } from '../core/taskcell.js';
import { renderGuidedReview, type Chapter } from './guided-review.js';
import type { CommandRunner, PublishOptions } from '../pipeline/remote-branch.js';

/**
 * Deliver a reviewed change: the one place that turns a finished worktree into something on the
 * remote. Order is fixed and is the point: secret scan on the outgoing diff (nothing with a secret
 * ever reaches a commit), commit, closing-keyword scan of the new commits, then either open a new
 * PR/MR (first delivery) or push onto the existing PR branch (revision). Both runners call this; the
 * invariants live here and nowhere else.
 */

export interface CommitAuthor {
  name: string;
  email: string;
}

export type DeliveryTarget =
  | {
      kind: 'new-pr';
      /** Prefixed with a Conventional-Commits type (see conventionalPrTitle) before the PR is opened. */
      title: string;
      /** `true` when the issue carries a `bug` label: picks `fix:` over the default `feat:`. */
      bugLabel?: boolean;
      /** Optional Conventional-Commits scope, e.g. the spec's primary module (`runners`, `hub`). */
      scope?: string;
      /** Built after the commit so it can carry the closing-keyword leaks found in the new commits. */
      body: (info: { commitLeaks: CommitClosingLeak[]; facts: DeliveredChangeFacts; screensBlock?: string }) => string;
      draft?: PublishOptions['draft'];
      /**
       * Chapters for the guided review, generated from the final diff once it has passed the secret scan.
       * undefined (or a throw) ⇒ the PR opens without the section; it never fails the run. Rendered with
       * the PR's own URL and appended to the body right after the PR opens.
       */
      guidedReview?: (diff: string) => Promise<Chapter[] | undefined>;
      cli?: PublishOptions['cli'];
      tokenProvider?: PublishOptions['tokenProvider'];
      /** Injected git/gh runner (tests). */
      runner?: CommandRunner;
    }
  /** Commit only: the result stays on the run's local branch, nothing is pushed. */
  | { kind: 'local-branch' }
  | {
      kind: 'existing-branch';
      prHeadRef: string;
      tokenProvider?: () => Promise<string | undefined>;
      host?: string;
      /** Remote to push to (a name or URL); default `origin`. */
      remote?: string;
      /** Push with `--force-with-lease` on this remote tip (a rebased factory branch). */
      forceWithLease?: string;
      runner?: CommandRunner;
    };

export interface DeliverChangeOptions {
  /** Task id for log lines and the closing-keyword scan. */
  taskId: string;
  commitMessage: string;
  /** White-label identity for the commit and the pre-push rebase; default Taskcell. */
  commitAuthor?: CommitAuthor;
  target: DeliveryTarget;
  /** Scan the new commits (`ctx.startRef..HEAD`) for `Closes #N` (a partial delivery must not auto-close). */
  closingKeywordScan?: boolean;
  /**
   * Extra env var names holding credentials this run injected, beyond the ones the gate knows
   * statically — a custom provider's `keyEnv` is repo-configured (registry.providerKeyEnvNames).
   */
  secretEnvVars?: readonly string[];
  /** Repo-configured gate-config globs (loadGateConfigExtraGlobs) the delivered change's facts are computed with. */
  gateConfigExtraGlobs?: readonly string[];
  /**
   * The PR body's "Screens" section for the changed files (undefined: no UI change). Runs after the
   * secret scan and the commit, only for a new PR; a failure is reported in the section, never thrown.
   */
  screens?: (changedFiles: string[], push: { tokenProvider?: () => Promise<string | undefined> }) => Promise<string | undefined>;
}

export type DeliverChangeResult =
  | { kind: 'secret-blocked'; block: SecretBlock }
  | { kind: 'no-changes' }
  /**
   * new-pr: the branch was pushed and a PR/MR opened; headSha is the pushed head (rebase may have
   * rewritten the commit). `facts` are the exact facts `target.body` was built from — callers that
   * need to act on them again (e.g. deciding whether to flip a gate label) read them from here rather
   * than re-deriving them from the diff.
   */
  | { kind: 'delivered-pr'; sha: string; headSha: string; prUrl: string; commitLeaks: CommitClosingLeak[]; facts: DeliveredChangeFacts }
  /** local-branch: committed on `branch` in the local repository; nothing left it. */
  | { kind: 'delivered-local'; sha: string; branch: string; commitLeaks: CommitClosingLeak[]; facts: DeliveredChangeFacts }
  /** existing-branch: the commit was pushed onto the PR head. */
  | { kind: 'delivered-push'; sha: string; headSha: string; commitLeaks: CommitClosingLeak[]; facts: DeliveredChangeFacts };

const CONVENTIONAL_TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert'];
const CONVENTIONAL_PREFIX_RE = new RegExp(`^(${CONVENTIONAL_TYPES.join('|')})(\\([^)]+\\))?!?:\\s`);

/**
 * Prefix a PR title with a Conventional-Commits type so the squash-merge commit on `main` carries
 * one too: release-please reads the squash commit's title (not the PR body) to pick a changelog
 * section and bump, and a factory PR titled straight from the issue (`Run detail never shows … (#487)`)
 * has none. Idempotent: a title that already starts with a valid `type(scope)?: ` prefix is returned
 * unchanged, so re-deriving a title (e.g. on a later retitle) never double-prefixes or drops one a
 * human already set.
 */
export function conventionalPrTitle(title: string, opts: { bugLabel?: boolean; scope?: string } = {}): string {
  if (CONVENTIONAL_PREFIX_RE.test(title)) return title;
  const type = opts.bugLabel === true ? 'fix' : 'feat';
  const scope = opts.scope !== undefined && opts.scope !== '' ? `(${opts.scope})` : '';
  return `${type}${scope}: ${title}`;
}

/**
 * The secret gate: scan an outgoing diff, log the masked findings, and return the block to report.
 * Nothing with a secret ever reaches a commit; a scan error blocks too, as a precaution. Exported so a
 * caller that must gate earlier than the commit (revise's --out preview) runs the same scan.
 *
 * Two layers run here: the pattern scan (scanForSecrets — exempts TEST_PATH_RULES and allowlist
 * markers) and an exact-value check against every secret Taskcell itself injected into the sandbox for
 * this run (scanForInjectedSecrets — ignores both exemptions, since a value match IS the credential).
 * `secretEnvVars` names credentials the static list cannot know (a custom provider's `keyEnv`).
 */
export function scanOutgoingForSecrets(
  outgoing: string,
  taskId: string,
  phase: 'publish' | 'revise push' | 'pre-review gate' | 'stage gate' = 'publish',
  secretEnvVars: readonly string[] = [],
): SecretBlock | undefined {
  try {
    const values = injectedSecretValues(process.env, secretEnvVars);
    const findings = scanForSecrets(redactInjectedSecrets(outgoing, values));
    const injected = scanForInjectedSecrets(outgoing, values);
    if (findings.length === 0 && injected.length === 0) return undefined;
    if (findings.length > 0) {
      console.error(
        `taskcell: secret scan blocked ${phase} for ${taskId}:`,
        findings.map((f) => `${f.file} [${f.patternName}] ${f.masked}`).join('; '),
      );
    }
    if (injected.length > 0) {
      console.error(
        `taskcell: secret scan blocked ${phase} for ${taskId} (exact match on an injected credential):`,
        injected.map((f) => `${f.file}${injectedLineSuffix(f)}`).join('; '),
      );
    }
    return { reason: 'findings', findings, ...(injected.length > 0 ? { injected } : {}) };
  } catch (err) {
    console.error(`taskcell: secret scan failed for ${taskId}, blocking ${phase} as a precaution:`, err);
    return { reason: 'scan-error', message: err instanceof Error ? err.message : String(err) };
  }
}

export async function deliverChange(ctx: RunContext, opts: DeliverChangeOptions): Promise<DeliverChangeResult> {
  // Gate before the commit: a push happens before any label can be attached, so the raw secret must
  // never reach a commit in the first place. Always the worktree's own diff — never a caller's snapshot —
  // rendered as text throughout, so an agent-written .gitattributes cannot hide a file from the scan.
  const secretEnvVars = opts.secretEnvVars ?? [];
  const outgoingDiff = await ctx.wm.outgoingDiff(ctx.worktreePath);
  const facts = deliveredChangeFacts(outgoingDiff, opts.gateConfigExtraGlobs);
  const block = scanOutgoingForSecrets(
    outgoingDiff,
    opts.taskId,
    opts.target.kind === 'existing-branch' ? 'revise push' : 'publish',
    secretEnvVars,
  );
  if (block !== undefined) return { kind: 'secret-blocked', block };

  // The commit message, the PR title (including its scope) and the PR body are composed from
  // agent/issue text too, so the same injected credentials can ride out through them. They are not a
  // diff to gate: redact in place, and log that it happened as a count only — never the value.
  const secretValues = injectedSecretValues(process.env, secretEnvVars);
  const redact = (text: string, field: 'commit message' | 'PR title' | 'PR body'): string => {
    const redacted = redactInjectedSecrets(text, withRegisteredSecretValues(secretValues));
    const count = redacted.split(INJECTED_REDACTION).length - text.split(INJECTED_REDACTION).length;
    if (count > 0) {
      console.error(`taskcell: redacted ${count} injected credential occurrence(s) from the ${field} for ${opts.taskId} (values withheld)`);
    }
    return redacted;
  };
  const guidedReview = opts.target.kind === 'new-pr' ? opts.target.guidedReview : undefined;
  const chapters: Chapter[] | undefined = await guidedReview?.(outgoingDiff).catch((err: unknown) => {
    console.error(`taskcell: guided review skipped for ${opts.taskId}:`, err instanceof Error ? err.message : String(err));
    return undefined;
  });
  const identity = opts.commitAuthor !== undefined ? { authorName: opts.commitAuthor.name, authorEmail: opts.commitAuthor.email } : {};
  const commit = await commitStage(ctx, { message: redact(opts.commitMessage, 'commit message'), ...identity });
  if (!commit.committed) return { kind: 'no-changes' };
  const sha = commit.sha ?? 'unknown';

  // A rebase merge closes the issue per commit message regardless of the PR body, so a partial
  // result surfaces any commit-level `Closes #N` as a blocking warning in the body.
  const commitLeaks = opts.closingKeywordScan === true
    ? scanCommitClosingKeywords(await ctx.wm.commitMessages(ctx.worktreePath, ctx.startRef), opts.taskId)
    : [];

  const { target } = opts;
  if (target.kind === 'local-branch') return { kind: 'delivered-local', sha, branch: ctx.branch, commitLeaks, facts };
  if (target.kind === 'new-pr') {
    const screensBlock = opts.screens !== undefined
      ? await opts.screens(extractDiffFiles(outgoingDiff), { ...(target.tokenProvider !== undefined ? { tokenProvider: target.tokenProvider } : {}) }).catch((err: unknown) => `## Screens\n\nScreenshots unavailable: ${err instanceof Error ? err.message : String(err)}`)
      : undefined;
    const pr = await publishForReview(ctx, {
      title: redact(conventionalPrTitle(target.title, target), 'PR title'),
      body: redact(target.body({ commitLeaks, facts, ...(screensBlock !== undefined ? { screensBlock } : {}) }), 'PR body'),
      ...(chapters !== undefined && chapters.length > 0
        ? { appendAfterOpen: (prUrl: string) => redact(renderGuidedReview(chapters, prUrl, target.cli ?? 'gh'), 'PR body') }
        : {}),
      ...(target.draft !== undefined ? { draft: target.draft } : {}),
      ...(target.cli !== undefined ? { cli: target.cli } : {}),
      ...(target.tokenProvider !== undefined ? { tokenProvider: target.tokenProvider } : {}),
      ...(target.runner !== undefined ? { runner: target.runner } : {}),
      // Same identity as the commit: the pre-push rebase replays the commits.
      ...identity,
    });
    // The pre-push rebase may have rewritten the commit; the review marker must name the pushed head.
    return { kind: 'delivered-pr', sha, headSha: pr.headSha ?? sha, prUrl: pr.prUrl, commitLeaks, facts };
  }
  await pushToExistingBranch(ctx, {
    prHeadRef: target.prHeadRef,
    ...(target.tokenProvider !== undefined ? { host: target.host ?? 'github.com' } : {}),
    ...(target.tokenProvider !== undefined ? { tokenProvider: target.tokenProvider } : {}),
    ...(target.remote !== undefined ? { remote: target.remote } : {}),
    ...(target.forceWithLease !== undefined ? { forceWithLease: target.forceWithLease } : {}),
    ...(target.runner !== undefined ? { runner: target.runner } : {}),
  });
  return { kind: 'delivered-push', sha, headSha: sha, commitLeaks, facts };
}