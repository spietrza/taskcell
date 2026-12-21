# Approver policy (`.taskcell/approver.json`)

The approver stage decides `APPROVE` or `ESCALATE` for a factory PR from typed facts only, with no
LLM in the loop. Everything it is allowed to accept is declared in `.taskcell/approver.json`. The
schema lives in `src/approver/policy.ts`, the pure decision function in `src/approver/rules.ts`, and
the committed policy this repo runs under is at the repo root (`.taskcell/approver.json` — tracked on
purpose, see `.gitignore`).

Shadow mode (the default): the decision is published as a `neutral` check run plus a PR comment and
appended to `decisions.jsonl` on the `taskcell-metrics` branch. Nothing is merged, approved or
labelled. With `act: true` and `--mode act` it can also update and squash-merge (see [Act mode](autonomous-loop.md#act-mode-opt-in)). See [Approver (shadow mode)](autonomous-loop.md#approver-shadow-mode) for how to run it.

## Where the file is read from

**The base branch only.** `loadPolicy` resolves `origin/<base>` and reads the file with

```
git show refs/remotes/origin/<base>:.taskcell/approver.json
```

— never the working tree, never a local-only branch, and never the PR head. A PR cannot widen the
policy it is judged by: the bytes that decide it are the bytes already on the branch it targets.

Two consequences:

- **A PR that touches `.taskcell/approver.json` always ESCALATEs.** The file is listed under the
  `review-pipeline` path rule, so the `path:review-pipeline` rule fires on any diff that includes it
  and the verdict can never be `APPROVE`. A policy change is therefore always a human decision.
- **An unreadable or invalid policy fails closed.** A missing file, malformed JSON, or a body that
  fails schema validation yields `ESCALATE` with `rulesFired: ['policy-unreadable']` and
  `policyHash: "none"`, and a decision record is still written.

Every decision record carries `policyHash`: `sha256:<hex>` over the exact file bytes (final newline
included), so a recorded decision can be replayed against the policy that produced it.

Unknown extra keys are tolerated (forward compatibility): a newer policy file can be read by an older
engine, as long as `schemaVersion` still matches.

## Fields

| Field | Required | Default | Value shipped here | Why |
| --- | --- | --- | --- | --- |
| `schemaVersion` | yes | — | `1` | Only `1` is accepted. A file written for another engine version fails validation instead of being half-read under the wrong meaning. |
| `enabled` | yes | — | `true` | In-repo kill switch. `false` short-circuits to `ESCALATE` with `rulesFired: ['stopped']` before any diff or ledger collection — turning the stage off is a one-line PR to the base branch, not a code change. |
| `act` | no | off | absent | Act mode switch: when `true` and the job runs `--mode act`, APPROVEd factory PRs are updated, re-checked and squash-merged (see autonomous-loop.md, Act mode). Absent or `false` is shadow. |
| `holdLabel` | no | `"taskcell:hold"` | absent | Act mode: a PR carrying this label is left for a human. |
| `factoryAuthors` | no | `[]` | absent | Act mode: the PR author logins (as `gh pr view --json author` reports them, e.g. `app/<name>` for a GitHub App) the factory opens PRs as. Act mode only merges a PR whose API-sourced author is listed; empty or absent acts on nothing. |
| `approverLogins` | no | `[]` | absent | Act mode: exact human logins (case-insensitive) whose once-per-head markers count as the approver's own. Never list an App here (`x[bot]`, `app/x` or its bare name): gh reports a comment author by login only, which a user account can share. The approver recognises its own comments, also as an App, by `viewerDidAuthor`, which needs no entry. |
| `reviewRoundCap` | no | integer >= 1 | `3` | Review rounds on one GitHub PR after which only security findings, regressions and failing CI block; other blocking findings become follow-up issues. Read by `review-pr`, see [autonomous-loop.md](autonomous-loop.md). |
| `dependencyRepos` | no | `[]` | absent | Act mode: other repos (`owner/name`) whose issues may be read as dependencies of a task in this repo. Absent means this repo only; a dependency in any other repo holds the PR. |
| `factoryBranchPrefix` | no | `"chore/vanguard-"` | `"chore/vanguard-"` | A PR only qualifies when its head is a same-repo branch with this prefix. Either factory prefix (`chore/vanguard-` or `chore/taskcell-`) accepts both. Anything else (a human branch, a fork) fires `not-factory-pr`: the approver judges the factory's own output, nothing else. |
| `requiredChecks[].name` / `.appId` | yes | — | `build` and `dependency-review`, both `appId: 15368` | Each entry must resolve, on the head SHA, to a check run matching **both** name and app id, with conclusion `success`; anything else fires `check-missing:<name>`. In act mode an empty list acts on nothing (no check gate). The app id is what stops another app — or a raw token — from posting a green check under a trusted name. `15368` is the GitHub Actions app. |
| `reviewAuthors` | yes | — | `["github-actions"]` | Login allow-list for the review the verdict is taken from. Required and non-empty: any GitHub user can post a review, so a missing or empty list would let anyone forge the verdict; instead the policy fails validation and every decision is `ESCALATE` `policy-unreadable`. The shipped value pins the review to the external review workflow's identity (the login `gh pr view --json reviews` reports, with no `[bot]` suffix). **Act mode** ignores `github-actions` and `github-actions[bot]` here (every workflow job with `pull-requests: write` shares that login, so it proves nothing about who wrote the review): the PR-review workflow must post with a GitHub App token and that App's login must be listed. With no such login act mode acts on nothing (`no-dedicated-reviewer`), and the hub's approver card refuses act mode. Shadow mode is unchanged. |
| `testGlobs` | no | `["**/*.test.ts"]` | `["**/*.test.ts", "**/*.test.tsx"]` | Which paths count as tests, for the `test-file-deleted`, `test-cases-lost` and `existing-tests-modified` rules . See `existingTestsModified` below, and which are excluded from the removed-exports count. Matches this repo's co-located Vitest convention. |
| `existingTestsModified` | no | absent (rule off) | `{ "max": 0, "sourceGlobs": ["src/**", …] }` | Opt-in `existing-tests-modified` rule. Fires when more than `max` test files that exist at the merge base have removed or changed lines (new test files and added-only edits don't count) and a changed path matches `sourceGlobs` and is not a test, so test edits next to docs alone don't fire it. When the diff could not be read the count is unknown (`null` in the decision record, `unknown` in the check run and comment, as for older records without the field) and the rule fails closed. |
| `pathRules` | yes | — | see below | Map of rule id to globs. Any changed path matching a rule's globs fires `path:<id>` — the sensitive-surface escalations. Required with no default: an empty or absent map would silently approve changes to the riskiest files. |
| `shape.maxLines` | yes | — | `150` | Changed lines (added + removed, against the merge base) above which `size-lines` fires. A diff bigger than one sitting's worth of review is escalated regardless of how clean it looks. Boundary is exclusive: 150 passes, 151 fires. |
| `shape.maxFiles` | yes | — | `5` | Changed files above which `size-files` fires, same reasoning and the same exclusive boundary. |
| `suppressions` | no | absent (rule on, `max` 0) | `{ "max": 0, "excludeGlobs": ["vendor/**"] }` | The `suppressions-added` rule is on by default: it fires when more than `max` (default 0) added lines introduce a check suppression. Counted in added lines only (a line also removed in the same file is a move, not new), in non-generated files outside `excludeGlobs`, ignoring text inside string literals: `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `ast-grep-ignore` and empty `catch {}` blocks in JS/TS; `as any` and `: any` in TS (not in `testGlobs` files); `# type: ignore`, `# noqa`, `# pylint: disable` in Python. Shown as `suppressionsAdded` in the `Signals:` line (`unknown` when it could not be computed, which fires `facts-unknown`). A signal for a human, not a boundary: obfuscated suppressions are not caught. |
| `shape.maxDependents` | no | absent (no limit) | `15` | Blast radius. Above this many non-test source files at the merge base that directly import a changed non-test TS/JS file, `blast-radius` fires. Direct importers only (relative and `@/` (`src/`) `import`/`export … from`/`import()`/`require` specifiers found with `git grep` on the module name, then resolved; a changed `dir/index.ts` also counts importers of `dir`); test files, non-TS/JS files and transitive dependents are not counted. Shown as `dependentsOfChanged` in the `Signals:` line (`unknown` when it could not be computed). A change to a shared module is riskier than the same lines in a leaf. Boundary is exclusive. |
| `ledger.windowDays` | yes | — | `7` | Trailing window, in days, of earlier `APPROVE` records read from `decisions.jsonl` for the velocity rule. One week is short enough to be about current activity and long enough to catch a drip of small changes. |
| `ledger.maxLines` | yes | — | `300` | Per-module ceiling: if the trailing approved lines for any module this PR touches, plus this PR's own lines, exceed it, `velocity` fires. Caps how much unreviewed change can accumulate in one area even when every single PR looks small. |
| `auditSample.p` | yes | — | `0.1` | Probability that an otherwise-clean decision is escalated anyway as `audit-sample`, so a share of approvals still gets human eyes. The draw is deterministic — `sha256(repo:pr:headSha:policyHash)` read as a fraction, overridable for replay with `TASKCELL_APPROVER_AUDIT_SEED` — so a decision is reproducible, never a coin flip at run time. `0` disables sampling, `1` escalates everything. |

### `pathRules` as shipped

| Rule id | Covers | Why it escalates |
| --- | --- | --- |
| `ci-config` | `.github/**`, `.gitlab-ci.yml`, `.gitlab/**` | CI config runs with the repo's secrets; the autonomous run is not allowed to change it at all (see `CLAUDE.md`). |
| `dependencies` | `**/package.json`, `**/pnpm-lock.yaml`, `**/Cargo.*`, `apps/desktop/src-tauri/**` | Supply chain: a new or moved dependency is a human call. |
| `migration-deploy` | `docker/**`, `**/*migration*` | Deploy and data-shape changes are not safely reversible by a revert. |
| `security-surface` | `src/sandbox/**`, `src/core/taskcell.ts`, `src/core/secret-scan.ts`, `src/context/**`, `src/agents/**` | The isolation and secret-handling boundaries. |
| `review-pipeline` | the review/revise runners, the publish and gate pipeline, `src/approver/**`, `.taskcell/approver.json` | The machinery that produces and checks the factory's own output, including this policy — it must never approve a change to itself. |
| `gate-config` | `vitest.config.ts`, `eslint.config.js`, `tsconfig*.json` | Loosening a gate would invalidate every later green check. |
| `agent-instructions` | `skills/**`, `CLAUDE.md`, `AGENTS.md` | The prompts and constraints the agents run under. |
| `release-config` | `release-please-config.json`, `.release-please-manifest.json` | Publishing behaviour. |
| `irreversible` | migrations and schema files (`**/*migration*`, `**/migrations/**`, `**/schema.*`, `**/*.sql`), the hub wire contracts (`src/hub-wire.ts`, `src/wire.ts`, `packages/hub-client/src/hub-wire.ts`), release config | One-way doors: changes that cannot be undone by reverting the PR (data already migrated, clients already speaking the contract, a release already published). Any policy may use the key `irreversible`; it fires as `path:irreversible` and the check comment and summary name it "irreversible change". |

Globs are matched case-sensitively against the repo-relative POSIX path git prints, by the small
pathspec-like matcher in `src/approver/policy.ts`: leading `**/` means zero or more directories, `**`
elsewhere crosses `/`, `*` and `?` do not, everything else is literal. A trailing `/**` therefore
matches everything under a directory but not the bare directory name.

## Rules that need no configuration

These fire from the facts alone and have no policy knob: `not-open` (the PR is closed or merged), `draft`, `review-missing`, `review-stale`,
`review-blocking`, `regression` (any finding in the review of the head carries `"regression": true`, in shadow, enforce and act modes; a regression always blocks and is fixed in the same PR, never a follow-up), `review-incomplete`, `merge-conflict`, `head-moved`, `git-facts-failed`,
`facts-unknown` (a diff fact — `existingTestsModified`, `dependentsOfChanged`, `suppressionsAdded`, a `package.json` that is empty or unparseable (which also fires `new-dependency`), or the head merge-tree (an error other than a conflict) — could not be computed, e.g. a git error or unreadable file; unknown is treated as high risk, never as 0),
`new-dependency` (a manifest key the base branch does not have), `public-api-changed` (a removed
export outside test files), plus the two short-circuits `stopped` and `policy-unreadable`. Any single
rule firing makes the verdict `ESCALATE`; `APPROVE` means the rule list came back empty.

When the diff cannot be collected at all (a failed fetch or git command), the facts are empty: no paths, and
`existingTestsModified` is unknown (`null`). The PR escalates as `git-facts-failed`, not as `existing-tests-modified`,
which needs a changed source path to fire.

## Changing the policy

Edit `.taskcell/approver.json` and open a PR. That PR escalates by construction (`path:review-pipeline`),
and the new values only take effect once it is merged into the base branch — the run deciding a PR
reads the policy from `origin/<base>`, so nothing takes effect mid-flight.

## Rolling out: observe, enforce, require

The policy schema is unchanged (no new fields); the rollout is controlled by the caller's `mode` and by branch protection.

1. **Observe (shadow, the default).** The `vanguard/approver` check is always `neutral` and the decision is appended to `decisions.jsonl`. Run this for 1–2 weeks and compare the verdicts with what humans did: `taskcell stats --approver`.
2. **Enforce.** Set the caller's `mode: enforce` (CLI: `taskcell approve --mode enforce`). The check becomes `success` on APPROVE and `failure` on ESCALATE; it never merges (`act` stays a separate, later step). Fail-closed: an unreadable policy fails the check. The emergency stop (`enabled: false` or `TASKCELL_APPROVER_STOP`) leaves it `neutral`, so it cannot block merges.
3. **Re-judge open PRs.** `taskcell approve --github-repo o/r --rerun-open [--mode enforce]` re-judges every open factory PR into the default branch and updates each check in place. A decision is appended only when (PR, head, policy hash) is new, so rerun after a policy change adds records and otherwise adds none.
4. **Require the check.** Add `vanguard/approver` as a required status check in branch protection. **Before requiring it:** a required status check applies to every PR into the branch, but the approver only runs for factory PRs (`chore/taskcell-*` / `chore/vanguard-*` heads), so a human's PR never gets the check and cannot merge. Require it only where every PR is a factory PR, or use a repository ruleset that lets maintainers bypass the check (or applies it to the factory branch patterns only).

`taskcell doctor` (GitHub source) checks, for a repo that uses the approver: the policy is readable on the base branch and valid, and every `requiredChecks` entry is also a required check in branch protection under the same `appId` (skipped when the token cannot read protection).
