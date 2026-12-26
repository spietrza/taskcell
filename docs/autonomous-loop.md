# Autonomous loop

`taskcell watch` polls a source for ready items and runs each one by itself (claim → run → PR → move to review): `--source linear` (trigger = state type + label) or `--source github` (open issues with labels). Each run implements, then **reviews and simplifies its own diff in a fresh, independent context** using the bundled `skills/` (code-review + simplify) injected into the sandbox. The defaults let you start GitHub with `taskcell watch --source github --github-repo owner/repo`, and Linear with `taskcell watch --loop-v1 --label vanguard`. To run it always-on on any Docker host, see [deploy.md](deploy.md).

## Two passes: spec, then build

The loop runs a deterministic spec pass before every agent pass (the `--loop-v1` flag turns on the defaults below):

1. **Spec pass (Planner)** — Polls the spec-trigger (label or state). Runs triage: rejects vague tickets to needs-info before spending any model budget. If the ticket passes, runs `techSpecStage` (read-only: no code is written), posts the result as a `<tech_spec>` comment, then advances the ticket to the agent-trigger. A freshly-specced ticket is implemented on the **next poll** — the human has a window to review the spec before the agent runs.
2. **Agent pass (Implementer → Simplifier → Reviewer)** — Polls the agent-trigger. Runs triage again in `agent` mode: rejects tickets that lack acceptance criteria or a spec comment before spending implement budget. If the ticket passes, runs the full stage pipeline and opens a PR or MR — draft only when a gate or configured visual proof failed, or no verify command ran.

Routing differs by source:

**GitHub (routes by LABELS):**

`--label` (e.g. `vanguard`) is an optional **ownership** label for GitHub: when supplied, an issue is only picked up if it carries it *in addition to* the routing label below. The short GitHub command does not require it because the repo plus `ready for spec` / `ready for agent` already define the loop lane.

| Routing label | What happens |
|---|---|
| `ready for spec` | Spec pass triggers. Triage runs first — vague tickets get a clarification comment + relabelled `needs info` (no model budget spent). Valid tickets: `techSpecStage` posts a `<tech_spec>` comment, issue relabelled `ready for agent`. If `--label` is supplied, the issue must also carry that ownership label. |
| `ready for agent` | Agent pass triggers (next poll after spec, or immediately for directly-labelled issues). Triage runs again — no spec or acceptance criteria → `needs info`. Valid tickets: full Implementer → Simplifier → Reviewer pipeline → PR (draft only when a gate or configured visual proof failed, or no verify command ran). If `--label` is supplied, the issue must also carry that ownership label. |
| `needs info` | Parked. Human updates the ticket and moves it back. |

> **Note on the issue template:** The [Taskcell Task template](../.github/ISSUE_TEMPLATE/vanguard-task.md) defaults to `ready for agent` only. The spec loop runs when a human downgrades the label to `ready for spec` (for high-level ideas that need a research + planning pass first). Leaving the label as `ready for agent` skips the spec pass and goes straight to implementation — this is intentional, not a bug. Add an ownership label such as `vanguard` only when your watcher is started with `--label vanguard`.

### Routing labels — full set (which go on an **issue** vs a **PR**)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="diagrams/labels-dark.svg" />
    <img src="diagrams/labels-light.svg" width="100%" alt="Taskcell routing labels on GitHub, in three columns: labels you add, labels Taskcell sets while working, and labels that mean it is your turn. needs research leads to vanguard:researching, which posts findings and rests until you pick the next label. ready for spec leads to vanguard:speccing, which posts the spec and moves the issue to ready for agent, or to needs info when triage finds it too vague. ready for agent leads to vanguard:running, then vanguard:needs-human-review once the PR is open, or needs info. needs revision on a PR Taskcell opened leads to vanguard:revising, which pushes fixes and returns to vanguard:needs-human-review. ready for vanguard review on any PR leads to vanguard:reviewing, then vanguard:reviewed; where the review workflow opts in, it adds that label itself to a factory PR that opens ready for review or leaves draft. GitLab uses the same ready for spec, ready for agent and needs info labels, writes its states with a double colon (vanguard::speccing, vanguard::running, then vanguard::review once the MR is open) and has no research or revise pass; Linear routes by workflow states instead." />
  </picture>
</p>

`ready for ...` / `needs ...` are **triggers you add by hand**; `vanguard:...` are **states Taskcell sets itself**. On GitHub Actions, issue-side triggers fire `issues: labeled` workflows; PR-side triggers fire `pull_request_target: labeled` workflows. The exception is `ready for taskcell review` (the old `ready for vanguard review` is still accepted, and a repo that already has it keeps getting it until `taskcell migrate-labels`): this repo's review workflow also adds it to a factory PR that opens ready for review or leaves draft, so that PR gets Taskcell's review without anyone labelling it. A caller copied from [onboarding-another-repo.md](onboarding-another-repo.md) runs on the label only.

These are the GitHub names. GitLab (`watch --source gitlab`) uses the same `ready for spec`, `ready for agent` and `needs info` triggers but writes its states with a double colon: `vanguard::speccing`, `vanguard::running`, `vanguard::review` once the MR is open, and `vanguard::reviewing` / `vanguard::reviewed` for `watch-mrs`, whose trigger label you pass with `--label`. An issue held back by a dependency or a start date carries `taskcell::waiting` next to its trigger label ([cli.md](cli.md#task-dependencies-gitlab)). GitLab has no `needs research` or `needs revision` pass. Linear routes by workflow states (table below), and a GitHub Projects board by its Status column.

| Label | On | Kind | Triggers / means |
|---|---|---|---|
| `ready for spec` | issue | trigger | spec pass writes a `<tech_spec>`, then builds |
| `ready for agent` | issue | trigger | builds directly (issue already scoped) |
| `needs research` | issue | trigger | external research → posts a findings comment → **rests** (no auto-advance; you set spec/agent next) |
| `needs info` | issue | triage (resting) | parked — ticket too vague |
| `flow:<name>` | issue | option | the implement run uses that flow instead of the repository default (GitHub only; [flows.md](flows.md#picking-one-issues-flow-the-flowname-label)) |
| `ready for taskcell review` | **PR** | trigger | adversarial **read-only** review → posts a comment; never edits code |
| `needs revision` | **PR** (opened by Taskcell) | trigger | reads your review comments → fixes on the PR branch → pushes → un-drafts if still a draft → back to `needs-human-review`. `resume-rate-limited`'s CI watch also adds it, with a comment, to a factory PR whose required checks failed (`## CI failed on <sha>`) or that conflicts with its base (`## Conflicts with <base> on <sha>`, resolved in a merge-only round); at most two of each per PR, then one escalation comment and `taskcell:needs-human-review` hand it to a human. A `Verdict: BLOCKING` PR review of a factory PR adds it too; on Actions, `pr-review.yml` re-fires it with the optional `VANGUARD_PUSH_TOKEN` so the label event starts revise (on GitLab, `watch-mrs --once` runs the same watch for pipelines and conflicts, and `revise-pr --gitlab-project` revises the MR; see `docs/cli.md`) |
| `vanguard:speccing` · `:running` · `:researching` · `:revising` · `:reviewing` | issue/PR | transient state | Taskcell is working (seconds–minutes) |
| `vanguard:needs-human-review` · `:reviewed` · `:verify-failed` · `:visual-proof-failed` | issue/PR | resting state | waiting on a human |

**Blocking review hands off to revise.** When a PR review of a factory PR (same-repo factory branch, bot author) ends `Verdict: BLOCKING`, `review-pr` adds `needs revision` itself, and revise answers that current-head review as feedback however it was posted (a notice or `Reviewed by …` line before the verdict is fine; a review the hub App posts under its bare slug counts when GitHub marks the author a Bot). Revise stays the authority on the round cap and budget. The hand-off skips a PR whose budget is spent (rounds counted as revise counts them, against the `max-rounds` of the repo's revise caller), a head revise already refused at its cap, a PR whose every blocking finding names CI-config paths only, a PR that is not a factory PR, and a PR whose head or routing labels changed since the review started. The label is bound to the reviewed head: revise only answers the blocking review of the current head. A label added with `github.token` starts no workflow, so on Actions the review workflow must re-fire it with a workflow-triggering credential; the review records each handed-off PR and its reviewed head in `TASKCELL_HANDOFF_FILE` for that step.

When the final in-run review completes and still blocks after repairs, implement opens the factory PR on GitHub as a draft (even with verification green) when the taskcell GitHub App opens it and a push PAT is set; GitLab, white-label and PAT-only runs, and a PR that opens as a human after the App token could not be minted or was refused, have no hand-off and keep their usual draft/ready state, posts the review and applies the same eligibility checks to the draft. It adds `needs revision` and `taskcell:needs-human-review` together using the push PAT (`TASKCELL_PUSH_TOKEN` or `VANGUARD_PUSH_TOKEN`) of an allowlisted human so the label event starts revise. Without that PAT, implement leaves the draft for a human. It snapshots routing labels before posting and checks that the PR is still a draft before editing. The hand-off leaves human-authored PRs untouched, whether draft or ready.

The word "review" means two things: `ready for taskcell review` (PR) is **Taskcell reviewing your PR** (read-only comment); `needs revision` (PR) is **Taskcell acting on your review of its own PR** (edits + pushes). `vanguard:needs-human-review` is the post-build resting state — your turn to review the PR.

```bash
# GitHub defaults
taskcell doctor --source github --github-repo owner/repo
taskcell watch --source github --github-repo owner/repo

# GitHub with custom labels/model
taskcell doctor --source github --github-repo owner/repo --label vanguard \
  --spec-label "ready for spec" \
  --agent-label "ready for agent" \
  --needs-info-label "needs info"
taskcell watch --source github --github-repo owner/repo \
  --label vanguard \
  --spec-label "ready for spec" \
  --agent-label "ready for agent" \
  --needs-info-label "needs info" \
  --spec-model haiku
```

**Linear (routes by STATES):**

| State condition | What happens |
|---|---|
| State TYPE matches `--spec-state` (e.g. `triage`) + label | Spec pass triggers. Triage runs first — vague tickets get a clarification comment + moved to Needs Info state (no model budget spent). Valid tickets: `techSpecStage` posts a `<tech_spec>` comment, issue moved to the agent-trigger state (`--agent-state`, default `Todo`). |
| State TYPE matches `--trigger-state` (default `unstarted`) + label | Agent pass triggers (next poll after spec, or for any pre-specced issue). Triage runs in `agent` mode — vague tickets moved to `--needs-info-state`. Valid tickets: Implementer → Simplifier → Reviewer → PR (draft only when a gate or configured visual proof failed, or no verify command ran). |
| Needs Info state | Parked. Human updates the ticket and moves it back. |

The two-flag split is Linear-specific: `--agent-state` sets the **state name** the spec pass moves the ticket to (`Todo`), while `--trigger-state` matches the **state type** the agent pass fires on (`unstarted`). The default `Todo` is of type `unstarted`, so they line up out of the box and `--trigger-state` rarely needs setting (hence its absence from the example below) — unlike GitHub, where a single `--agent-label` is both the move target and the trigger.

```bash
# Linear defaults
taskcell doctor --loop-v1 --label vanguard
taskcell watch --loop-v1 --label vanguard

# Linear with custom states/model
taskcell doctor --loop-v1 --label vanguard --spec-state triage --spec-state-name Spec \
  --needs-info-state "Needs Info" --agent-state Todo
taskcell watch --loop-v1 --label vanguard \
  --spec-state triage \
  --spec-state-name Spec \
  --needs-info-state "Needs Info" \
  --agent-state Todo \
  --spec-model haiku
```

## Shared behaviour (both sources)

- `taskcell doctor` runs the AFK preflight without claiming work. It checks Node 24+, LLM auth, repo remote, Docker daemon, the sandbox image, `vanguard-sandbox:latest` or `TASKCELL_SANDBOX_IMAGE` when set (including the Claude CLI version inside it — see [Keeping the sandbox image current](cli.md#keeping-the-sandbox-image-current)), source auth, GitHub routing labels, and Linear env/skills setup. On a GitHub repo it also verifies the "Allow GitHub Actions to create and approve pull requests" setting (best-effort — skipped if the token cannot read it), on a public repo warns when no active Actions policy allows `pull_request_target` for the review/revise callers (see [Public repositories](onboarding-another-repo.md#public-repositories-allow-pull_request_target-one-time); skipped for private repos or an unreadable policies endpoint) and, when Codex is selected with a `CODEX_AUTH_JSON` subscription credential, validates its shape before the run.
- Triage is deterministic (`assessTaskReadiness`) and rejects under-specified tickets before spending any model tokens.
- The spec stage is read-only: it posts a `<tech_spec>` comment but never writes code or opens a PR.
- In continuous mode, a freshly-specced ticket is implemented on the **next poll** (human intervention window). In `--once` mode spec and build complete in the same invocation.
- `--spec-only` runs just the spec pass on each tick:
  - It works with or without `--once`. The agent pass never lists, claims or runs anything.
  - `--max-tasks` caps the spec pass only.
  - Flags only the agent pass reads (`--claimed-state`, `--review-state`, `--plan`, `--flow` and similar) have no effect.
  - Use it for a human review window in scheduled `--once` jobs: a spec-only job advances specced tickets to a review state or label (`--agent-state` / `--agent-label`) that the build job does not trigger on, a human moves approved tickets to the build trigger, and a separate watch without `--spec-only` builds them. On Linear the spec pass and the build job both list issues by state type, so the review state's type must differ from the `--spec-state` type (or the spec pass specs the ticket again on every poll) and from the build job's trigger type (`unstarted` by default). With the default `--spec-state triage`, a backlog-type review state works.
  - `--spec-only` requires `--agent-state` (Linear) or `--agent-label` (GitHub, GitLab) other than the default build trigger (`Todo`, `ready for agent`), which would give no review window. Only the default is checked: Taskcell cannot see a build job that triggers on another state or label.
  - The build job must be single-pass, or its own spec trigger must point at an unused state or label: a loop-v1 build job (the `watch --source github --once` shorthand is one) specs any ticket still in the spec trigger and builds it in the same `--once` run, so that ticket never waits in review. On GitHub and GitLab the single-pass build job's `--label` must be the approval label a human applies (for example `ready for agent`), not the loop-v1 ownership `--label`: the spec pass leaves the ownership label on every ticket, so a build job on it would also build tickets still in review and tickets not yet specced.
  - Preflight for a spec-only watch (or `doctor --spec-only`) skips the checks that only guard publishing: the pr-create setting, the agent-pass claimed/review labels, and a Linear run's GitHub/GitLab publish auth.
- The human role is to write good tickets + approve the final PR. The [issue template](../.github/ISSUE_TEMPLATE/vanguard-task.md) is the intended intake path.
- External PR review is available as a one-shot `review-pr` command, an always-on `watch-prs` polling loop, or a GitHub Actions label trigger.

Operator logs stay terse and progress-oriented so always-on runs are scannable:

```text
preflight: node 24 ok
preflight: llm auth ok
preflight: github labels ok
spec: poll -> 1 ready
spec owner/repo#123: claim -> triage
spec owner/repo#123: advanced -> next poll agent
watch: poll -> 1 ready
watch owner/repo#124: claim -> running
watch owner/repo#124: pr opened -> review
```

Normal logs report source, task id, phase, outcome, and next action. Full prompts, diffs, transcripts, and proof details stay in `.taskcell/runs/`.

## External PR review

`taskcell review-pr` runs an adversarial, read-only review over an existing GitHub PR diff and posts a non-blocking GitHub review comment. It does not edit code, open another PR, or move issue labels. The review opens with its `Verdict:` line followed by `Risk: low|medium|high — <what the change can break>` (MR reviews get the same line). The risk is advisory: it never changes the verdict or the merge gate, and `review-pr` reports it in its result and the job summary next to the verdict.

The reviewer applies the repository's review guidelines (`CLAUDE.md` or `AGENTS.md`, and any document they point to). It reads them from its sandbox checkout, which `review-pr` and `review-mr` build from the local `main` branch, not from the PR or MR head. Keep that local `main` current with the target branch; guideline edits inside the diff are reviewed, not applied. This stops an author from rewriting the rules their own change is judged by only when the author cannot change the job that runs the review. A GitLab MR pipeline reads its job definitions from the MR's source branch, so the author of a same-project MR controls the whole job. They can point `main` at their own head, since the detached checkout has no local `main` until the job script makes one. They can also change the provider, model, prompt or token, or stop the review from running or posting. A GitHub workflow on `pull_request` for a branch in the same repository has the same exposure, because it takes the workflow file from the PR's merge ref. A workflow on `pull_request_target`, or on `workflow_dispatch` run from the base branch, takes it from the base branch and avoids this, provided the job checks out and runs only base-branch code. Never check out or build the PR head in a `pull_request_target` job, because that job has the repository's secrets and a write token. Where that matters, run the review from a pipeline whose configuration the author does not control. A label that a maintainer adds after reading the diff is not enough: the job definition still comes from the source branch, and the author can push a new one after the maintainer has read it.

```bash
taskcell review-pr https://github.com/owner/repo/pull/123
taskcell review-pr --github-pr 123 --github-repo owner/repo --provider codex --review-model gpt-5
```

`taskcell watch-prs` turns that reviewer into a small PR loop. It polls only PRs with an explicit trigger label, skips drafts and Taskcell/bot-authored PRs, swaps labels while reviewing, and restores the trigger label on failure so the next poll can retry; if the restore itself fails you will see a `restore failed -> manual label check` log line and should verify the PR labels by hand before the next poll. Pass `--author <login>` to restrict the loop to a single author's PRs (self-review-only). Successful reviews include a hidden `headRefOid` marker, so the loop skips the same commit if the trigger label is re-added accidentally.

```bash
taskcell doctor-prs --github-repo owner/repo --label "ready for taskcell review"
taskcell watch-prs --github-repo owner/repo --label "ready for taskcell review"
taskcell doctor-prs --github-repo owner/repo \
  --label "ready for taskcell review" \
  --reviewing-label "vanguard:reviewing" \
  --reviewed-label "vanguard:reviewed"
taskcell watch-prs --github-repo owner/repo \
  --label "ready for taskcell review" \
  --reviewing-label "vanguard:reviewing" \
  --reviewed-label "vanguard:reviewed" \
  --author owner \
  --provider codex \
  --review-model gpt-5
```

| PR label state | What happens |
|---|---|
| `ready for taskcell review` (or `ready for vanguard review`) | Picked up on the next poll. The label is removed and `vanguard:reviewing` is added before the review starts. |
| `vanguard:reviewing` | Claimed/in progress. Later polls skip it. |
| `vanguard:reviewed` | Review comment posted successfully. Re-add the trigger label after new commits if you want another review pass; the same commit is deduped by the hidden review marker. A review whose reply stated its `Verdict:` line but stopped before the completion signal counts as posted (with a truncation note), so it is deduped too. A reply that does not open with its verdict line after two passes posts an incomplete notice without the marker, and the trigger label is restored so the next sweep retries. After three incomplete attempts on the same head the watcher posts a note and leaves the label off — remove and re-add the trigger label (or run the workflow by hand) to retry. |

Operator logs stay compact:

```text
review-pr owner/repo#123: fetch -> diff
review-pr owner/repo#123: agent -> reviewing
review-pr owner/repo#123: posted -> pr review
review-pr owner/repo#123: done
watch-prs: poll -> 1 ready
watch-prs owner/repo#123: claim -> reviewing
watch-prs owner/repo#123: reviewed -> marked
```

### GitHub Actions trigger

`.github/workflows/taskcell-pr-review.yml` fires on `pull_request_target` when the `ready for taskcell review` (or `ready for vanguard review`) label is applied to a PR. It also fires when a factory PR (a `chore/taskcell-*` or `chore/vanguard-*` branch in this repo, opened by an allowed login) opens ready for review or leaves draft: a first job adds the label, so that PR is reviewed without anyone labelling it. It can also be triggered manually via `workflow_dispatch` to sweep all currently-labeled PRs.

**Required secrets:** `CLAUDE_CODE_OAUTH_TOKEN` — the Claude subscription OAuth token. The built-in `GITHUB_TOKEN` provides PR/label write access automatically.

**Security model:** the workflow uses `pull_request_target` because posting reviews requires repo secrets and write permissions. It checks out only the base branch — PR head code is never fetched or executed. The model credential stays inside the `--llm-proxy` sidecar, which also restricts sandbox egress to an allowlist, so the untrusted PR diff cannot exfiltrate the model credential. Because the review is read-only (it reviews the diff in a sandbox and only posts a comment), the job gate is an **author + sender allow-list** rather than a single login: `contains(fromJSON('["spietrza","pawelkrystkiewicz"]'), github.event.pull_request.user.login)` **and** the same check on `github.event.sender.login` — a trusted person labels a trusted person's PR. Widen the list to add reviewers; keep it tight because each entry can trigger a run on the repo's review credit. (The sibling `taskcell-revise.yml` workflow, which *pushes* code, keeps its author gate to the bot/owner only.)

**Behavior:** each run (a label event, or a factory PR that just became ready) runs `watch-prs --once` (the gate, not an `--author` filter, controls which PRs are eligible), reviewing PRs carrying the trigger label. This is idempotent: already-reviewed commits are skipped via the hidden `headRefOid` marker and the label swap.

**Re-review:** after new commits land, remove and re-add the review trigger label to trigger a fresh pass.

**A regression always blocks.** In every repo, whatever its own review guidelines say, a finding that removes or weakens something that works on the base branch is a regression and blocks, at any severity, unless the issue or PR states that removal as its purpose or it closes a security hole. Every finding carries `"regression": true` or `false`; when any is `true`, or a finding has no flag, the host posts `Verdict: BLOCKING` even if the model wrote "No blocking findings" and the comment names the finding that forced it (GitHub and GitLab). A regression is fixed in the same PR, never filed as a follow-up, and the round cap below never downgrades it.

**Review round cap (GitHub PRs).** A PR in a long review loop converges by rule: after a fixed number of reviews only a security finding (`kind: security`, or text matching the same `UNSCOPABLE_RE` safeguard that bars scoping a blocker out, so a re-filed kind or title does not escape), a regression (`regression: true`, or a new finding with basis `regression`) and failing CI still block. The round is counted from the PR's own earlier reviews, the factory's review comments carrying a `taskcell-pr-review` marker, not from a label. With the default cap of 3, rounds 1 to 3 are unchanged; from round 4 every other blocking finding is downgraded to non-blocking, the verdict is recomputed from what is left, and the host files each as a follow-up issue labelled `needs triage` and `P3` (never `ready for agent`) with a link to the PR and the finding's title and evidence. The exemption is per finding: a round with a security finding or regression still blocks on it while its ordinary blockers are downgraded and filed. The review comment says the cap applied and lists the filed issues. A hidden `taskcell-round-cap` record per issue in that comment keeps a later round from filing the same finding twice; a finding is matched by its exact title and evidence, or by the earlier finding the re-reviewer ties it to (its `finding` position on the previous row, or the one open row with its title), so a reworded restatement reuses its own issue; a finding matched by neither gets an issue of its own, never a same-title sibling's. An existing issue found by its tag counts only when a bot of the factory's identity opened it with the follow-up labels. An issue that could not be filed leaves a hidden `taskcell-round-cap-pending` record and keeps the verdict `BLOCKING`, so the PR cannot merge without it; every later review, also of the same head, retries it until filed, even when the finding is no longer reported. A finding an earlier review recorded as non-blocking (same title and evidence) stays non-blocking while its code is unchanged since the head that review was made at; a distinct finding that only shares its title is not affected. New `N` rows are numbered past every `N` id used so far, and rows sharing an id are never cleared by the cap. An `N` row written before the cap existed (a file in its `new` cell, no recorded basis) keeps blocking past the cap until a re-reviewer confirms on its row that it is no regression (`"regression": false`); one whose own words name a regression keeps blocking. CI blocks the merge on its own and is not affected. Change the cap with `"reviewRoundCap": <n>` in `.taskcell/approver.json` (read from the checkout, i.e. the base branch in the review workflow; absent or invalid means 3). GitLab MRs keep today's behaviour: no cap, no follow-ups.

**Label setup:** the workflow creates the three routing labels idempotently on every run (`gh label create --force`), so no manual label setup is needed in a fresh repo.

**Relationship to always-on `watch-prs`:** both modes watch the same label; dedupe makes running both safe but redundant — pick one per repo.

Run `taskcell gc --remote <owner/repo>` on a timer (cron or systemd) to reap stale sandboxes, worktrees, and merged branches — see [Garbage collection](deploy.md#garbage-collection-and-self-maintenance) for cron and systemd-timer examples.

### Review comment layout

The review comment is rendered by the host from the reply's verdict, risk and `<findings>` block, not printed as the model wrote it. Under the unchanged `## Taskcell Review` heading it opens with a summary alert (`[!CAUTION]` for BLOCKING, `[!TIP]` for no blocking findings, `[!WARNING]` for an incomplete review, including the dedicated "Review incomplete" notice; the approver's ESCALATE is also a `[!WARNING]`), the risk sentence and the finding counts (plus "N acceptance criteria not met"). Findings follow sorted by severity under **Blocking** and **Non-blocking** (🔴 critical/high, 🟠 medium, ⚪ low), each with a stable `F1`, `F2`, … id that a re-review table reuses; the host requires a row for each blocking one. The acceptance-criteria checklist, the "Linked issue checked" and "CI checks read" notes and the static-review disclaimer sit in a collapsed **Review details** block. The alert colour and label follow one verdict: the stated one, or, for a reply that states none (the main loop's), one read from its findings, labelled **Blocking findings** / **No blocking findings** rather than `Verdict: …` so first-pass stats still skip it. Model text is redacted before it is escaped. Finding text is escaped, so it cannot close a block, open an alert or forge a marker; model prose cannot open a tag, and a fence it never closes is escaped to plain text, so it cannot swallow the host's notes or the findings JSON. A reply with no parseable `<findings>` block keeps its prose, including any text after the verdict on its line, under the same summary, with counts read from its `[high]`-style labels.

```markdown
## Taskcell Review

> [!CAUTION]
> **Verdict: BLOCKING**
> Risk: medium — a wrong loop bound drops the last item.
> 1 high · 1 medium · 0 low · 1 acceptance criterion not met

### Blocking

- 🔴 `F1` **Off by one** _(high · correctness)_\
  src/a.ts:9 the loop stops one item early.

### Non-blocking

- 🟠 `F2` **Slow** _(medium · perf)_\
  src/c.ts:3 quadratic scan.

<details><summary>Review details</summary> … </details>
<details><summary>Machine-readable findings</summary> <findings>{…}</findings> </details>

<!-- taskcell-pr-review: <head sha> -->
```

The machine-readable findings live in the last `<details>` block as the same `<findings>` JSON the reviewer emitted; revise, the merge gate, `review-patterns`, stats and the approver read it from there. The hidden markers stay on their own lines at the end.

## Metrics and tracing

Each run appends a `run_complete` metric line per stage to `.taskcell/runs/metrics.jsonl` (cost, tokens, cache efficiency, duration, exit reason). `taskcell stats` aggregates that into a rollup — per task, per stage, per model (served, annotated with the requested one when a gateway substituted it), and a grand total — for fleet cost/time visibility (`--json` for machine output). **On an ephemeral host (GitHub Actions) that file dies with the job**, so a run there ends with `taskcell metrics push`: it appends the run's metric lines to a single `metrics.jsonl` on an orphan `taskcell-metrics` branch of the repo (git plumbing only — no checkout, no merge; idempotent, so a re-run never duplicates; needs push rights, which the implement workflow's `contents: write` already grants). Revise and review runs write lines too: `revise-pr` one per stage under the task id `revise-<owner>-<repo>-<pr>` (`revise-pr-…` before), with `runKind: revise`, `exitReason`, `turns`, `attempts`, the model and `noChanges: true` when the round ended without a push ("no changes — skipping push"), counted in `stats` as `revise:<stage>` so implement totals stay apart; `review-pr` one per review run (a retried pass folds in, `attempts: 2`) under `pr-review-<owner>-<repo>-<pr>`, with `runKind: pr-review`, `verdict` (`blocking`, `clean`, or `incomplete` when no verdict came back) and the reviewed `headSha`. Their callers push them with `persist-metrics` (below) to the same branch. Two workflows pushing at once is safe: `metrics push` fetches, appends and retries a failed push on the new tip, at most five times (any push error is retried, not only a non-fast-forward rejection, so a lasting auth or network failure costs five more attempts before the command fails), never forcing and never dropping a line. `taskcell stats --branch taskcell-metrics` then reads that durable copy from any clone — it is where the `BY MODEL` and `PROBE` tables for the factory come from. When the reviser has checked PR branches against their base, a `BASE MERGES` table shows conflicts per week (UTC Monday): merges, conflicts, auto-resolved by the agent, left for a human, plus the top conflicted files (`--json` adds it as `conflicts`; the hub Runs page shows the same totals). They come from the `base_merge` lines `revise-pr` appends, one per base check. Add `--github-repo owner/repo` for a `LEAD TIME` block: for every PR recorded in the metrics it asks `gh` for the time from the trigger label to the PR, from the PR to its merge, the revise rounds and the first-try merge rate (medians; at most six lookups at a time; failed lookups are counted and reported, so a partial sample is visible). `--json` adds it as `leadTime`.

**Langfuse / OTLP mirror (opt-in).** The same per-stage records can be exported as one OpenTelemetry trace per run: the task id is the trace, each stage is a `generation` span carrying `gen_ai.request.model`, `gen_ai.usage.{input_tokens,output_tokens,cache_read_input_tokens}`, `gen_ai.usage.cost` / `vanguard.cost_usd`, `vanguard.turns` and `vanguard.exit_reason`; flow, provider, PR URL and exit reason ride on every span as filterable Langfuse trace metadata, and the task id doubles as the Langfuse *session*, so the spec run, the implement run and each revise round of one issue group together. Switch it on with an endpoint **and** auth — endpoint without auth is off, and with nothing set nothing changes:

| Variable | Value |
| --- | --- |
| `TASKCELL_OTLP_ENDPOINT` (or the standard `OTEL_EXPORTER_OTLP_ENDPOINT`, honored only with `TASKCELL_OTEL=1`, so an inherited host-wide OTel config never starts an export) | OTLP base; for Langfuse `https://<your-langfuse>/api/public/otel` (`/v1/traces` is appended) |
| `LANGFUSE_PUBLIC_KEY` + `LANGFUSE_SECRET_KEY` | a Langfuse project key pair — Basic auth and the `x-langfuse-ingestion-version: 4` real-time header are derived; used only for a Langfuse-shaped endpoint (`TASKCELL_OTLP_ENDPOINT`, or a path containing `/api/public/otel`), so a host-wide `OTEL_EXPORTER_OTLP_ENDPOINT` never receives them |
| `TASKCELL_OTLP_HEADERS` (or `OTEL_EXPORTER_OTLP_HEADERS`, again only with `TASKCELL_OTEL=1`) | alternative for any other collector: the OTel `k=v,k2=v2` list, which must include `Authorization=…` |

The export is a hand-rolled OTLP/HTTP JSON POST from the host process (no OpenTelemetry SDK, nothing reaches the sandbox), fired from the same place the metric line is written so local and CI runs behave the same; a failure is reported once on stderr and never fails the run — `metrics.jsonl` stays the record of truth. **Self-hosting on Coolify:** deploy Langfuse from Coolify's one-click service template, create a project, copy its public/secret keys, and set the three variables where Taskcell runs (on GitHub Actions: a repository variable for the endpoint, two secrets for the keys, passed through the workflow's `env`).

## Implement issues via GitHub Actions

Run the two-pass loop straight from GitHub Actions — no always-on host. Label an issue and the workflow runs the pipeline in a sandbox, with the routing labels moving live:

- **`ready for spec`** — a rough idea: Taskcell writes a tech spec, advances the ticket to `ready for agent`, **then builds it** and opens a PR — all in one job.
- **`ready for agent`** — a written, ready ticket: Taskcell builds it directly.
- **too vague** — triage parks it at `needs info` (no budget spent); you fill it in and re-label.

Your repo carries only a **thin caller** (triggers, permissions, an actor gate and a `uses:` line); the steps live in reusable workflows in this repo (`implement.yml`, `pr-review.yml`, `research.yml`, `revise.yml`, `doctor.yml`), so a change to a default or a step reaches every repo without touching its copy. **Public repos** also need an Actions event policy allowing `pull_request_target` for the review/revise/lessons callers, or those runs end in `startup_failure`; private repos are unaffected (see [onboarding](onboarding-another-repo.md#public-repositories-allow-pull_request_target-one-time)). For the copy-paste callers, secret mapping, `allowed-actors`, the `@v1` / `@main` pin, the inputs of each workflow, the Codex-subscription setup, and the triage contract see **[onboarding-another-repo.md](onboarding-another-repo.md)**. `decision-probe`, `persist-metrics` and `upload-run-records` are off by default there: the probe ships issue text to Cloudflare, persisting metrics writes a branch into your repo, and run-record artifacts are readable by anyone who can read the repo.

The job runs `taskcell watch --source github --once` **once**: a `ready for spec` ticket is specced and built in the same invocation. Taskcell's own [`taskcell-implement.yml`](../.github/workflows/taskcell-implement.yml) is a caller of [`implement.yml`](../.github/workflows/implement.yml) (`uses: ./.github/workflows/implement.yml`). Each run processes every matching open issue (not only the one just labelled), so labelling one `ready for agent` also picks up any others already waiting — run an always-on `taskcell watch` on a host if you want continuous polling instead ([deploy.md](deploy.md)). Set `max-tasks: <n>` on the caller (or `--max-tasks <n>` on a host-run `taskcell watch`) to cap how many ready issues one run claims per phase, so a mislabelled batch cannot flood one CI runner.

**Run summary:** on Actions every run — each issue `watch` builds, each PR `watch-prs` reviews, each `revise-pr` round — also appends a markdown block to the job's **Summary** tab (via `$GITHUB_STEP_SUMMARY`): task id, flow, provider and model, a per-stage table (exit, turns, time, cost), the cost total, the PR URL, the review verdict, and how the run ended (`completed` / `verify-failed` / `secret-blocked` / `no-changes` / `error`). Several runs in one job stack. Outside Actions nothing is written. The on-disk run record under `.taskcell/runs/<taskId>/` (transcripts, diffs, bundles) still dies with the job unless the caller uploads it as an artifact.

**Required secret:** `CLAUDE_CODE_OAUTH_TOKEN` (repository or org secret). The built-in `GITHUB_TOKEN` covers git push, PR, and label writes.

**Required repo setting:** enable **Settings → Actions → General → Workflow permissions → "Allow GitHub Actions to create and approve pull requests"**. Without it the agent's `gh pr create` fails with `GitHub Actions is not permitted to create or approve pull requests` after doing all the work. (Set it via API: `gh api -X PUT repos/OWNER/REPO/actions/permissions/workflow -F can_approve_pull_request_reviews=true`.)

**Security:** the job condition restricts triggers to the maintainer's own issues (`github.event.issue.user.login` and `sender.login`), so a stranger labelling an issue cannot start a run. `--llm-proxy` keeps the model credential in a sidecar, out of the sandbox.

### Run it on another repo

The target repo does not need Taskcell installed: add the `CLAUDE_CODE_OAUTH_TOKEN` secret, enable the PR-creation setting above, and drop in a ~25-line caller that does `uses: spietrza/taskcell/.github/workflows/implement.yml@v1` — the full caller, the secret mapping and the input tables are in **[onboarding-another-repo.md](onboarding-another-repo.md)**.

Notes: the repo needs at least one commit (an empty repo has no `main` to open a PR against). The sandbox agent reads the target repo's `CLAUDE.md`, so put design/stack rules there to steer output — Taskcell does not inject your local Claude Code skills. The reusable workflow passes `--skills .vanguard-src/skills`, which injects Taskcell's bundled skills (`ponytail`, `code-review`, `simplify`), plus any skills the repo keeps in `.github/vanguard-skills/` (see [Custom skills](skills.md#custom-skills-bring-your-own)). Don't run this **and** an always-on GitHub watcher on the same labels — pick one per repo (a Linear watcher does not clash). The reusable workflow installs Taskcell with `--ignore-workspace`, so it also works when the target repo is a **pnpm workspace** (monorepo).

**Backward compatibility — `vanguard:review` label (deprecated).** The post-build resting state was renamed from `vanguard:review` to `vanguard:needs-human-review`; A repo onboarded before the rename may still carry `vanguard:review` on in-flight items — Taskcell will not migrate it automatically. The new default and the old label coexist harmlessly (`gh label create --force` adds the new one without touching the old); delete the stale `vanguard:review` once nothing in flight uses it, or pass `--review-state vanguard:review` to a host-run `taskcell watch` if you deliberately want to keep the old terminal label (the reusable workflow has no input for it).

### Cross-provider on a Codex subscription (no OpenAI key)

Want Opus to plan, Sonnet to build, and Codex to review, with Codex running on a ChatGPT Plus/Pro subscription instead of a paid OpenAI API key? Two changes to the caller.

**1. Add the subscription credential as a secret.** Run `codex login` once on your machine (a ChatGPT account, `auth_mode: chatgpt`), then push the resulting `auth.json` verbatim — it holds OAuth tokens, not an API key:

```bash
gh secret set CODEX_AUTH_JSON --repo OWNER/REPO < ~/.codex/auth.json
```

**2. Set the providers.** Map the secret in the caller's `secrets:` block and pick a provider per stage in `with:`:

```yaml
    uses: spietrza/taskcell/.github/workflows/implement.yml@v1
    with:
      allowed-actors: '["YOUR_LOGIN"]'
      spec-model: opus
      provider: claude
      provider-model: sonnet
      review-provider: codex
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      CODEX_AUTH_JSON: ${{ secrets.CODEX_AUTH_JSON }}
```

`spec-model: opus` plans, `provider: claude` + `provider-model: sonnet` implements and simplifies, `review-provider: codex` reviews (these map to `--spec-model`, `--provider`, `--provider-model`, `--review-provider`). Taskcell writes `CODEX_AUTH_JSON` to `~/.codex/auth.json` inside the sandbox (see [Providers](cli.md#providers)) and Codex runs on the subscription. `--skills` reaches both: the Claude stages get the full skill directories, the Codex reviewer gets a pointer index in its `AGENTS.md` (see [Skills](skills.md)).

`provider-model` applies only to the Claude stages; it is never handed to the cross-provider reviewer (an Anthropic model name like `sonnet` would be rejected by the ChatGPT backend). The Codex reviewer uses its own default model — set `review-model` to pick a specific one.

`llm-proxy` now covers a subscription too: a ChatGPT sidecar holds the real `auth.json` on the host and the sandbox gets only a placeholder one pointed at it (see [Host LLM proxy](security/boundaries.md#host-llm-proxy)). Turning it on keeps both the Claude token and the ChatGPT credential out of the sandbox; leaving it off puts both in the sandbox directly — acceptable on a repo you own.

One CI caveat: the stored `CODEX_AUTH_JSON` is a snapshot. Codex refreshes the short-lived access token from the embedded `refresh_token` on each run, so the secret must carry a live refresh token; re-run `gh secret set` if a run ever fails to authenticate. For long-running hosts (a `taskcell watch` on a server) the local file refreshes itself and this does not come up. Under `--llm-proxy` the run says so itself: after a rotation the log and the job summary carry `The stored CODEX_AUTH_JSON secret is now stale`, and a dead token ends the run with `the ChatGPT sign-in was refused … Sign in again (codex login)` (see [Providers](cli.md#providers)).

## Approver (shadow mode)

`taskcell approve` is the stage after review: it decides whether a factory PR is boring enough to merge without a human, deterministically and with no LLM in the loop. v1 runs in **shadow mode** — it computes and publishes the decision, and never merges, approves, or edits a label. The point is to collect a record of what it *would* have done next to what humans actually did.

**Its comment.** One alert line with the decision (`[!TIP]` APPROVE, `[!WARNING]` ESCALATE), the fired rules as a short list, and the raw `Signals` in a collapsed `<details>`; the hidden `taskcell-approver` marker is last.

```markdown
## Taskcell Approver (shadow mode)

> [!WARNING]
> **Decision: ESCALATE**

- path:irreversible (irreversible change)

<details><summary>Signals</summary> files=1, lines=2, … </details>

_Shadow mode — nothing was merged, approved or labelled._

<!-- taskcell-approver: <head sha>:<policy hash> -->
```

**What it decides.** One of two verdicts. `ESCALATE` if any rule fires, `APPROVE` only when the rule list comes back empty. The rules cover: not a same-repo `chore/taskcell-*` (or `chore/vanguard-*`) head, a closed or merged PR, draft, a required check that is not `success` from the expected app, a missing / stale / blocking / verdict-less review, a merge conflict, a head that moved under the run, git facts that could not be computed, a changed path on a sensitive surface (CI config, dependencies, deploy/migrations, security surface, the review pipeline itself, gate config, agent instructions, release config), a diff over the size ceiling, a deleted test file or a net loss of test cases, a new dependency, a removed export — plus a deterministic audit sample (10%) that escalates a share of otherwise-clean PRs so humans keep seeing normal cases, and a trailing-week per-module line ledger that escalates a drip of individually-small changes.

**Which typed facts it reads.** Only structured data, never free text from an issue, PR body, or comment. From `gh`: the PR record (`isDraft`, head/base refs and SHAs, head repo) and check runs on the head SHA matched by **both** name and app id. From the published review: the verdict line and the head-SHA marker of the latest review in the external review format whose author is on the allow-list — a body with no marker, or with more than one distinct marker SHA, is rejected, and the main loop's own in-pipeline review never counts. From git, read-only (fetch into `FETCH_HEAD`, then `show`/`diff`/`patch-id`/`merge-tree` against SHAs — the PR head is never checked out): changed files, lines and paths against the merge base, deleted test files and test-case delta, removed exports, new manifest dependencies, patch ids and ancestry, and merge-tree cleanliness. Any git fact that cannot be computed fails closed into `git-facts-failed`.

**Where records go.** One JSON line per decision, appended to `decisions.jsonl` on the orphan `taskcell-metrics` branch (the same branch `taskcell metrics push` uses — the files coexist, nothing is rewritten). Append-only and idempotent per (PR, head SHA): a rerun at the same head adds nothing, except that a `stopped` / `policy-unreadable` placeholder does not block the full decision once the stop is lifted. Each record holds the verdict, every rule id that fired, the signals behind them, the audit draw and its seed, and the `sha256` of the policy that produced it, so any decision can be replayed. The decision is also published as a `neutral` check run (`vanguard/approver`) and a PR comment. The check run and comment go out first and the record last; all three are attempted even when one fails, and any failure makes the command exit non-zero after the rest ran.

**How to run it.**

```bash
taskcell approve --pr 557 --github-repo spietrza/taskcell     # decide, publish, record
taskcell approve --pr 557 --github-repo spietrza/taskcell --json      # print the decision record
taskcell approve --pr 557 --github-repo spietrza/taskcell --dry-run   # decide and print only — publish and record nothing
```

`--github-repo` is required (the approver never infers the repo it judges), `--repo <path>` points at a local checkout of the base branch (default: cwd), and `--mode` is `shadow` (default) or `act` (below).

**In CI (this repo).** `.github/workflows/taskcell-approver.yml` runs it after the external review of a factory PR finishes (`workflow_run` on `Taskcell PR Review`), and waits for the required CI checks before deciding. That way the decision sees complete inputs once; triggering on CI as well would record a premature `review-missing` that the per-head dedupe then keeps. It builds the CLI from the default branch and never checks out PR code. Run it by hand from Actions → Taskcell Approver (shadow) with a PR number. Drafts get no decision, since the review does not run on them.

**Policy and kill switch.** Everything tunable lives in `.taskcell/approver.json`, read from the **base branch only** (`git show refs/remotes/origin/<base>:.taskcell/approver.json`) — never the working tree or the PR head, so a PR cannot widen the policy judging it; a PR that touches that file always escalates. An unreadable or invalid policy fails closed to `ESCALATE` (`policy-unreadable`). Field-by-field reference: [approver-policy.md](approver-policy.md).

Two kill switches, either one short-circuits to `ESCALATE` (`stopped`) before any diff or ledger collection:

```bash
TASKCELL_APPROVER_STOP=1 taskcell approve --pr 557 --github-repo spietrza/taskcell   # per-run, env
# or, repo-wide: set "enabled": false in .taskcell/approver.json on the base branch
```

### Act mode (opt-in)

Off by default: with `act` absent or `false`, behaviour is exactly the shadow mode above. It needs **both** `"act": true` in `.taskcell/approver.json` on the base branch **and** `--mode act` on the command line (the approver job's workflow); either one missing means shadow.

For a factory PR whose latest review on the current head says `NO BLOCKING FINDINGS`, whose required checks are green and whose decision is `APPROVE`, act mode:

1. if the base moved (the merge-base is not the base tip, or GitHub says `BEHIND`), runs `gh pr update-branch` — a merge of the base into the head, never a rebase or force-push;
2. waits (polling, 30 min cap, one update per run) for the required checks on the new head, then decides again on it;
3. appends the `APPROVE` record the merge is made on to `decisions.jsonl` (flagged `actMerge: true`, written even when that head already has a decision — the log never shows an `ESCALATE` followed by a merge with no `APPROVE`), then squash-merges with `--match-head-commit <sha>`, so a head that moved after the decision is never merged.

In act mode the decision itself goes to the check run (`vanguard/approver`, titled `(act)`) and the log, not a comment; a comment is posted only when a human has to act.

**Conditions for a merge** — act mode merges only when all of these hold; otherwise the PR is left for a human with one comment per head and reason saying why:

- **Not a draft.** Act mode never marks a draft ready: the factory opens drafts for more reasons than a failed verify, and a human may have set it as a hold.
- **No human hold.** No reviewer's latest approval/change-request review is `CHANGES_REQUESTED` (an approval after a change request releases it), and the PR does not carry the policy's `holdLabel` (default `taskcell:hold`).
- **Opened by the factory.** The API-sourced PR author (`gh pr view --json author`) is one of the policy's `factoryAuthors` logins, **and** the head is a same-repo branch with `factoryBranchPrefix`. No `factoryAuthors` in the policy means act mode acts on nothing, and neither does an empty `requiredChecks` (there would be no check gate).
- **`mergeStateStatus` is `CLEAN`** (after the update, if one was made). `BEHIND` triggers the one update; `UNKNOWN` is re-read a few times (GitHub computes it lazily) before it counts; `BLOCKED`, `UNSTABLE`, `DIRTY` or an absent status are left for a human.
- **Nothing changed since the decision.** `--mode act` reads the policy strictly from the fetched base from the start (an unreachable remote is `policy-unreadable`, never a stale local copy), and takes the base, the policy and the audit seed from the PR read after the `UNKNOWN` retries. Immediately before the merge the PR (labels, reviews, draft, state, head), the policy (strictly from the fetched base, so `enabled: false` and `act` are re-read; the `TASKCELL_APPROVER_STOP` repo variable reaches the job as env at start and is not), the base tip (`origin/<base>` as just fetched, compared to the tip the diff was computed against) and the required checks are re-read, the decision is made again on them (it must still be `APPROVE`) and the same exclusions re-run; any change leaves the PR for a human. The decision is written to the log before the merge; if that write fails nothing is merged (`error`, code `decision-log-failed`). `gh` error text in comments, the log and the error the command exits with has tokens redacted. A failed fetch of the base is `git-facts-failed` in act mode (no action), never a stale local base.
- **Review identity.** `github-actions` is the login every workflow with `pull-requests: write` posts under, so in act mode the latest verdict review must also carry the host's stamp: `review-pr` (the PR-review workflow's step, when `GITHUB_RUN_ID` is set) appends `<!-- taskcell-pr-review-run: <sha>:<runId> -->` to the review it posts, where `<sha>` is the head the host read right before it fetched the diff the reviewer was given. The approver takes a verdict only from a review that carries **exactly one** such stamp, as the last line of the body, where the host appends it (a stamp anywhere else, a second mention of it anywhere in the body, and a stamp for another SHA than the review's head marker, all mean no verdict), **and** whose GitHub commit id (the head when the review was submitted) equals the stamped SHA. A push while the review ran therefore leaves no usable verdict: the review is filed under the new head but read the old diff. The run id in the stamp says which run posted it and is not compared to anything: one PR-review run reviews every labelled PR, and a run can trigger the approver without posting a review (the `opened` run of a PR the App bot opened only adds the label). When there is no review of the head yet, act mode does nothing and posts no comment (the decision, `review-missing`, is in the check run and the log); the run of the real review acts. When the latest review is of the current head but is not one act mode accepts (no stamp, a second mention of it, a login that is not a dedicated reviewer), no later run would fix that, so act mode posts one "Left for a human: review-unusable" comment per head (logged as `left-for-human` with the code `review-unusable`) and still merges nothing; request a new review. **The stamp is not authentication**: it is a public-format comment, so any job able to post a review as `github-actions` could write one. The real boundary is that **no job handling untrusted input may hold a token that can post a review**.
- **Exact review validity.** The head is the reviewed commit, or the head's tree equals the tree of `git merge-tree --write-tree <base> <reviewedSha>` (the base merged into the reviewed commit). An equal patch-id is not enough to merge (shadow mode keeps the patch-id rule for its verdict); anything else needs a new review.
- Not a release PR (head branch or title says release), touches no CI config and no path matched by `pathRules`, and the decision is `APPROVE`.

Failures outside the merge call (update-branch, `gh` errors while polling, a failed action log after a merge) are logged (`error` action) and commented, not thrown past the PR; the stable part of the reason (its code) is part of the comment marker and the action key, so a different reason on the same head is reported, while the same reason with different `gh` error text is not repeated (a failed re-read before the merge included: code `pre-merge-read-failed`). A failure to comment or log is itself an error: the run exits non-zero after attempting both. Reasons are escaped (mentions, markup, backslashes, CI-config paths) before they reach a comment.

A base that moves again after an update, checks that fail or time out on the updated head, and a rejected merge are left for a human too. **Token caveat:** a push made with the workflow's `GITHUB_TOKEN` starts no workflows, so if the updated head gets no checks the wait times out and the PR is left for a human; use a token that triggers CI for the update if this matters. The same holds for the merge: a merge made with `github.token` starts no push workflows on the base branch (release, deploy, post-merge CI), so use a token that does if you rely on them. The polling wait is up to 30 min (60 × 30 s) plus the checks wait, inside the job's `timeout-minutes: 45`; keep the sum below the job timeout. PRs merged by act mode are left out of `taskcell stats --approver`, so the approver's own merges never validate its verdicts.

Every action (`update-branch`, `merge`, `revise`, `left-for-human`, `merge-failed`, `checks-failed`, `base-moved`, `error`) is appended to `decisions.jsonl` with the PR, head SHA, reason and timestamp (records with an `action` field and no `verdict`; the ledger and scorecard skip them). The code allow-lists three `gh` writes on top of shadow's (`pr update-branch`, `pr merge --squash --match-head-commit`, and adding or removing the `needs revision` label) plus the reads the merge order needs (`api repos/<repo>/issues/<n>`, its `dependencies/blocked_by`, and one fixed `pr list`), and requests no new permission; the token must be able to merge but cannot push `.github/**` changes, and act mode refuses such PRs anyway.

#### Merge order and dependents

Act mode only; shadow mode reads no dependencies and writes nothing for them.

- **Hold.** A PR whose task (the issue in its factory branch name) has an unmerged dependency is not merged: one "Left for a human" comment per head names the dependencies. The check runs after the other exclusions and again right before the merge. A lookup that fails holds the PR (codes `dependency-unmerged`, `dependency-invalid`, `dependency-check-failed`, `dependency-read-failed`). Issues are read only in the PR's repo and the policy's `dependencyRepos`.
- **When a held PR is decided again.** Only when the approver runs for it again: a new PR review of it completes, or a maintainer dispatches the approver workflow with its number. A dependency merging starts no run for the dependent, and a branch update made with the workflow token starts no CI or review.
- **Dependents after a merge.** The approver lists the open PRs and takes those whose task depends directly on the merged task (a dependent's own dependents are handled when it merges). A dependent is touched only if it is a same-repo factory branch by a `factoryAuthors` login, targets the same base, and passes act mode's exclusions other than the merge state and the verdict (no draft, no `taskcell:revising` label, hold label, requested change, release PR or CI config). Right before it writes, it reads the labels again: a dependent with `taskcell:revising`, or with `needs revision` applied less than 60 minutes ago (the latest `labeled` event on its timeline), has a revise round running or queued and is neither updated nor re-labelled. Any other PR is left alone and named in the job log. It reads the merge state with the `UNKNOWN` retry and compares the merge-base with the base tip, so a stale PR that GitHub reports `CLEAN` (no strict branch protection) is still updated. Behind: `gh pr update-branch`. Conflict (also when the update fails and the PR then reads `DIRTY`): one comment per head and `needs revision`, removed and re-added when it was already there from an earlier head. Each is logged under the dependent's number (`update-branch`, `revise`, or `error` with code `dependent-update-failed`). Limits per merge: 100 open PRs listed, 30 factory PRs checked, 10 dependents acted on; hitting one is written to the job log.
- **What still needs a human.** With `GH_TOKEN: ${{ github.token }}` the label starts no workflow, and the revise workflow accepts label events from the listed human logins only. Until a maintainer changes that, re-apply `needs revision` on the dependent by hand.

Workflow change for a maintainer (CI config, applied by hand):

1. `.github/workflows/taskcell-approver.yml`, the `env:` of the `approve` job (`GH_TOKEN: ${{ github.token }}`): mint a GitHub App installation token in a step (for example `actions/create-github-app-token`, pinned by SHA, with `vars.TASKCELL_APP_CLIENT_ID` / `secrets.TASKCELL_APP_PRIVATE_KEY`) and use it as `GH_TOKEN` for the `Decide` step. Consequence: everything that step writes (comments, check run, update-branch, merge, label) is done as the App and starts workflows, so an updated dependent gets CI (`taskcell-pr-review.yml` triggers on `labeled`, `opened` and `ready_for_review` only, so the push starts no review: it waits for a manual dispatch or a re-applied review label), and a merge starts the push workflows on the base. The approver recognises its own comments (shadow-mode decision comment included) by `viewerDidAuthor` only (anything the token's identity wrote; a person's account never has it), which needs no config. Do not add the App to `approverLogins`: gh reports a comment author by login only, so a user account registered under the App's name would pass. The approver must not use the App the factory runs as (its login must not be in `reviewAuthors` either), since the implement and revise jobs hold that App and read untrusted text.
2. `.github/workflows/taskcell-revise.yml`, the job `if:` line `contains(fromJSON('["spietrza","pawelkrystkiewicz"]'), github.event.sender.login)`: add the App's bot login (for example `taskcell[bot]`). The `allowed-actors` input on the same job (`'["spietrza","pawelkrystkiewicz"]'`) needs the same login: `revise.yml` checks the sender against it again in its "Enforce allowed-actors" step. Consequence: any job holding that App's token can start a revise round by labelling a PR whose author passes the author gate on the line above; the implement and revise jobs hold that token and read untrusted text, so the sender gate no longer separates "a maintainer asked" from "the factory asked". The author gate, the per-PR concurrency group and `max-rounds` still apply.

**Turning it off:** set `"act": false` (or remove it) in `.taskcell/approver.json` on the base branch, or `"enabled": false`, or set `TASKCELL_APPROVER_STOP=1`; the next run is shadow or stopped. Switching the approver job to act is a workflow edit for a human to apply: in `.github/workflows/taskcell-approver.yml`, change the last step to `node dist/cli/index.js approve --pr "$PR" --github-repo "$GITHUB_REPOSITORY" --mode act`. Nothing else: there is no run id to pass (`--review-run-id` no longer exists), and the PR-review workflow needs no edit, since `review-pr` already stamps its reviews when `GITHUB_RUN_ID` is set.

**Stop switch and manual dispatch.** `.github/workflows/taskcell-approver.yml` reads the repo variable `TASKCELL_APPROVER_STOP` (the legacy `VANGUARD_APPROVER_STOP` still works). Manual `workflow_dispatch` is allowed for the logins in the repo variable `TASKCELL_APPROVER_DISPATCHERS`, which must be a JSON array such as `["octocat"]`: a plain string would turn the check into a substring match. Unset means nobody can dispatch by hand.

#### Before you turn act mode on

- [ ] Every finding of the act-mode gating issues (the #930 follow-up and #958) is merged and the issues are closed (empty `requiredChecks`, re-read before merge, base fetch, `UNKNOWN`, review identity, escapes, verdict provenance); the hub's approver card refuses act mode until then.
- [ ] The PR-review workflow posts its review with a GitHub App token (a human edit of the workflow), and that App's login is in `reviewAuthors`, written as `gh pr view --json reviews` reports it: the bare name, without `app/` or `[bot]`. It must be a separate App from the one the factory runs as (`factoryAuthors`): the implement and revise jobs hold that App's token and read untrusted text, so its reviews are never a verdict in act mode. In act mode only a login in `reviewAuthors` other than `github-actions` / `github-actions[bot]` speaks: `github-actions` is shared by every job with `pull-requests: write`. With no such login, act mode acts on nothing (reason code `no-dedicated-reviewer`) and the hub card refuses act mode.
- [ ] `factoryAuthors` and a non-empty `requiredChecks` are set in `.taskcell/approver.json` on the base branch.
- [ ] The PR-review workflow runs `review-pr` with `GITHUB_RUN_ID` set (it does on Actions; this stamps each review with the head whose diff was read) and no job that handles untrusted input holds a token that can post a review.
- [ ] The approver workflow passes `--mode act` (human edit, above) and no `--review-run-id` (the flag was removed; passing it fails the command with an error): the verdict is bound to the stamped head SHA, not to the triggering run, because one PR-review run reviews many PRs and a run can finish without posting a review. Its `timeout-minutes` exceeds the checks wait plus the 30 min poll.
- [ ] You know whether you need a merge/update token that starts workflows (`github.token` does not).
- [ ] Branch protection requires the same checks as `requiredChecks`.
- [ ] Set `"act": true` last, and know how to turn it off (`act: false`, `enabled: false`, `TASKCELL_APPROVER_STOP`).

### Scorecard: shadow verdict vs what the human did

`taskcell stats --approver` turns the recorded decisions into the thing shadow mode exists to answer: was the verdict right? For every factory PR with a decision on `decisions.jsonl`, it joins the shadow verdict and the rules that fired to what actually happened to the PR — read from `gh pr list` (state, merge, the final head SHA) and a scan of the default branch's revert commits, never guessed:

- **merged with no commits after the verdict** — the PR's final head SHA is exactly the one the decision judged.
- **merged after revision** — more commits landed after the decision's head SHA before it merged; the verdict is stale regardless of what it said.
- **closed unmerged**.
- **reverted** — a revert commit targeting the merge commit landed on the default branch within 7 days of the merge; this overrides either merged outcome above, since a later-reverted merge was never a correct `APPROVE`.

A PR with no decision at all (the approver never ran, or hasn't yet) is listed with no verdict and excluded from every count, same as a decision whose outcome isn't resolved yet (still open). The risk class per row is whichever `path:<key>` rules fired (see `pathRules` in [approver-policy.md](approver-policy.md)), or `general` when none did — true of every `APPROVE` by construction, since any matched path rule escalates.

Per risk class, the report counts how many `APPROVE` verdicts were right (merged as-is, not reverted within the window), how many `ESCALATE` verdicts the human merged unchanged anyway (a signal the escalation was unnecessary), and the current streak of correct `APPROVE` verdicts in a row — reset to 0 by a wrong one, left untouched by an `ESCALATE` landing in between. **30 correct `APPROVE` verdicts in a row in one risk class** is the documented bar this report measures progress toward, shown as `streak/30` per class — the point at which that class of PR could be considered for opt-in auto-merge. Reaching it does nothing by itself; this command only reports, it never flips a switch.

```bash
taskcell stats --approver                                        # text report: per-PR rows, then per-risk-class rollup
taskcell stats --approver --json                                 # the same ApproverScorecardReport, machine-readable
taskcell stats --approver --branch vanguard-metrics               # read decisions.jsonl from a non-default metrics branch
```

## Retrospective memory

`taskcell memory` reads `.taskcell/runs` artifacts — failed runs, failed proofs, and reviewer notes (not diffs or transcripts) — and refreshes a short, redacted digest at `.taskcell/memory/retrospective.md`. It is deterministic (no LLM): a host-side rollup, advisory only.

Subsequent `run`, `watch`, and spec runs automatically load that digest into the implementer and tech-spec prompts as advisory context ("use only when relevant"); the digest refreshes best-effort after each run. `.taskcell/` is operational host state, not committed source — add it to your `.gitignore`.

```bash
taskcell memory                 # refresh + print the digest
taskcell memory --json          # machine-readable report
taskcell memory --limit 20      # keep the 20 most recent entries
```

### Per-PR lessons

That digest dies with a CI job, so closed factory PRs also leave **lessons** on the metrics branch. `taskcell lessons record --pr <n> --github-repo <o/r>` reads the PR's history: blocking review verdicts, revise rounds, a `vanguard:verify-failed` label and the diff stats. A clean first-round merge records nothing and makes no model call. Otherwise one cheap completion (`haiku` by default, `--provider-model` to change, no tools) writes 0-3 lessons. Each lesson has a rule the next run can act on, why it matters, an evidence link (the PR or a comment) and an optional scope of path globs and stage. Lessons are redacted and appended to `lessons.jsonl` on `taskcell-metrics`, deduplicated by rule. The command then comments them on the PR. Only comments from trusted authors (repo association, bots, `--feedback-authors`) reach the prompt.

Later `run`, `watch` and spec runs read the live lessons back into the retrospective block. A lesson is injected only after the same rule (same normalized text) has been stored from at least 2 distinct PRs: two rules are the same only when their normalized texts are equal (lowercase, punctuation and whitespace collapsed, a few filler words such as `the` or `in` removed, word order kept), so a rewording or an opposite rule (`Always` vs `Never`, `enable` vs `disable`, `deploy after test` vs `test after deploy`) counts as a different lesson; a lesson seen on one PR is kept in `lessons.jsonl` and listed, but not injected. Repeats are merged on read: the number of repeat PRs is the `violations` value, the merged lesson applies to every glob of its records (repo-wide if any record is), and dismissing any of its ids dismisses it. Existing lines parse unchanged. A lesson qualifies when it is repo-wide or when one of its globs matches a path that the issue text mentions or a file the run changes: the spec's planned files at implement time, the diff's files when a failed gate is repaired, and the PR's diff files in a revise round. The block is capped at 2 KB; when more lessons match than fit, the most specific glob wins, then the lesson with the most `violations` (an optional count on the stored lesson), then the newest, so repo-wide lessons are cut first. The ids injected are recorded as `lessonIds` on the run's stage records, and `taskcell lessons list` shows how many local runs received each lesson.

**Do skills help?** Every `run_complete` line carries `skillsUsed`: the ids the stage's agent used across all its attempts (gate repairs and resumes included), `[]` when it used none or the transcript format was not recognised, and no field at all when the transcript was withheld (the skills are then unknown). Reviewer/conformance stages also carry the review `verdict`. The host parses structured tool events only: Claude `Skill` calls, and Codex/Cursor reads of `.vanguard/skills/<id>/SKILL.md`. Ids must look like a skill name, be installed for the run, and at most 64 are kept per stage. `taskcell stats --skills` compares runs with and without each skill (see [skills.md](skills.md#do-the-skills-help-stats---skills)); runs with unknown skills are left out.

**Do lessons help?** Each implement and revise run also writes `lessonsLoaded` (the number of lessons it received, `0` when none) and `lessonIds` (omitted when none) on its `run_complete` line in `metrics.jsonl`; records from before the field have neither and are left out of the lesson numbers. `taskcell stats` prints them in a `LESSONS` section for the metrics it reads (the local file, or `--branch`): runs with at least one lesson, average lessons per run, and the **first-pass rate** — the share of factory PRs whose first review verdict (the earliest trusted `Verdict:` comment or review; `CHANGES_REQUESTED` counts as blocking) had no blocking finding, overall and split into PRs whose run loaded lessons and PRs whose run loaded none. The verdict lives on GitHub, not in `metrics.jsonl`, so the rate needs `--github-repo <owner/repo>` (and `gh`); a PR that cannot be fetched or has no verdict yet is left out. Where nothing could be measured a line says `no data`, never `0`. `--json` carries the same numbers under `lessons`. A wrong lesson is dismissed with `taskcell lessons dismiss <id>` (the id is in the PR comment and in `taskcell lessons list`), and runs no longer receive it.

On GitLab, `taskcell lessons record --gitlab-project <group/project> --mr <n>` does the same through `glab`: the history comes from the MR's notes and the `taskcell::verify-failed` label, and the lesson note is posted on the MR. GitLab notes carry no association, so only notes by the user `glab` runs as (Taskcell's own reviews and revise notes) and `--feedback-authors` logins reach the model; the model runs with tools disabled. `lessons list` and `lessons dismiss` work the same for a GitLab repo. Add the job to `.gitlab-ci.yml` by hand (agents never edit CI config):

```yaml
taskcell-lessons:
  stage: .post
  rules:
    - if: $MR_IID
  script:
    - taskcell lessons record --gitlab-project "$CI_PROJECT_PATH" --mr "$MR_IID"
```

Run it for a closed factory MR with `MR_IID` set (for example from a pipeline trigger on MR close). An MR from a fork, or on a branch other than `chore/taskcell-*` or `chore/vanguard-*`, is skipped with no model call, since its reviews quote text its author controls. The job needs `CLAUDE_CODE_OAUTH_TOKEN`, a `GITLAB_TOKEN` that can read and comment on MRs and push the metrics branch.

This repo runs the step from `.github/workflows/taskcell-lessons.yml` when a `chore/taskcell-*` or `chore/vanguard-*` PR is closed. The job needs `CLAUDE_CODE_OAUTH_TOKEN`.

## Proof of work

**Order.** The gate (verify command, spec conformance, completion) runs on the simplified output **before** the reviewer, so the review model is never spent on code a repair round would change: implementer → simplifier → gate (+ repair loop) → reviewer. A gate still red after the repair cap skips the reviewer and opens a declared-partial draft PR without a verdict. The secret scan also runs before the reviewer (and again after any repair round), but it stays a **hard stop**, never repair feedback: a hit, or a scan that errors, ends the run as `secret-blocked` exactly like the delivery-time scan — the implementer is not resumed, the reviewer never runs, nothing is committed or pushed, the run record withholds the diff, transcript and final text, and the issue gets the secret-blocked label and comment. Verify runs once for a change nothing touches afterwards; if the reviewer's fixes changed files, the final tree is verified again and the PR body carries that last result. Repair rounds are merged into the implementer's stage metric, which therefore precedes the reviewer's. A repair that ends `idle` (the agent stream went silent and was cut off as incomplete and resumable) is a hang, not a failed fix: the loop resumes that session once with the same prompt and model before the attempt counts as spent, within the run budget left after the idle call (an idle call that reported no cost counts as its whole cap). A second idle exit is not retried; a retry the usage cap or a provider limit refuses keeps the idle attempt, and the gate judges its edits. The retry shows in the implementer stage record as `attempts` and `exitReasons` (the repair's `idle` entry; `firstExitReason` keeps the stage's initial exit), so `taskcell stats` counts it.

**What the reviewer checks.** The in-run reviewer gets the issue title and description as well as the diff and the ticket comments. When the issue has an "Acceptance criteria" section (or a `<tech_spec>` lists criteria), it marks each criterion met, not met or cannot tell, and reports every unmet one as a high-severity finding; so does a regression the issue did not ask for, and a required test that could not fail. High-severity findings resume the implementer before the PR opens, so the PR reviewer should not be the first to see a missed criterion.

After the agent finishes, the host (not the agent) runs a verification command inside the sandbox, captures its stdout and stderr, computes a SHA-256 over the combined output, and stamps a Proof of Work block into the PR body and the run record. The agent cannot fake it.

Command precedence: `--verify "<cmd>"` flag > `TASKCELL_VERIFY_CMD` env > a `verify` script in the worktree `package.json` (the host builds `<pm> install --frozen-lockfile && <pm> run verify`) > auto-detect from `package.json` (if a `test` script exists, the host builds `<pm> install --frozen-lockfile [&& <pm> run typecheck] && <pm> test`) > skip (no command resolved means no block, PR body unchanged). The root `verify` script is `pnpm typecheck && pnpm lint && pnpm test:coverage && pnpm verify:desktop && pnpm verify:mobile`; `verify:desktop` installs `apps/desktop`, runs its tests and builds it (`tsc` + vite), like CI's `build` job, so a stale `packages/hub-client/src/wire.ts` or a desktop break fails the gate. The lighter `pnpm verify:gate` (meant for factory runs via `TASKCELL_VERIFY_CMD`) installs, typechecks, lints and runs `pnpm test` without coverage, then `scripts/verify-gate.ts` runs `verify:desktop` and `verify:mobile` only when the diff against the merge base with `origin/main` touches them; committed, uncommitted and untracked files count, and a rename counts as both its old and new path. Desktop runs for any change under `apps/desktop/` or `src/`, mobile for `apps/mobile/`, and both for `packages/`, the root `package.json`, `pnpm-lock.yaml`, root toolchain config (`pnpm-workspace.yaml`, `tsconfig*.json`, `vitest.*`, `eslint.config.*`, `.npmrc`, ...), `scripts/gen-desktop-wire.ts` or the gate itself (`scripts/verify-gate.ts`, `src/core/gate-scope.ts`). In a shallow clone, with no `origin/main` ref, or on any git error it runs both. Inside the factory sandbox there is no `origin/main` (the sandbox `.git` is re-seeded as a single baseline commit with no remote), so the host passes the list instead: before every gate run (baseline, pre-review, final, repairs, and a `revise-pr` gate) it computes the changed files in the worktree against the merge base with `origin/<base>` (renames list both paths; deletions, untracked and non-ASCII names count) and hands them to the sandbox command as `TASKCELL_GATE_CHANGED_FILES` (a JSON array), which `verify:gate` uses instead of git. The list is recomputed per gate run, so it is never stale after a repair or base merge. No list, an empty or unparseable one, a list too large for the environment, or a host git error (e.g. no `origin/<base>`) runs both apps. A docs-only task therefore skips desktop and mobile in the sandbox; PR CI still enforces the full `pnpm verify`. The factory also drops coverage in this gate. A repo that declares its own `verify` script (e.g. mirroring what its CI build job runs) gets exactly that gate instead of the typecheck/test guess, so verify matches CI.

On failure the PR always opens, the body carries a `FAIL` Proof of Work block (command, exit code, SHA-256, and an output tail), and a `vanguard:verify-failed` label is added to the PR (best-effort).

```bash
taskcell run --linear TES-1 --verify "pnpm typecheck && pnpm test"
# or set for all runs:
TASKCELL_VERIFY_CMD="pnpm typecheck && pnpm test" taskcell watch --label vanguard
```

## Guided review

A factory PR's body ends with a **Guided review**: the final diff in short chapters by importance (the heart of the change, then its effects, then the glue: wiring, tests, docs). Each chapter has a 1–3 sentence overview and its files, linked to their place in the PR's "Files changed" view. It costs one extra model call from the implementer's provider, made after the secret scan, and is added to the body once the PR exists (the links need the PR's URL). The reply is validated against the real diff: every changed file must be in exactly one chapter, and a chapter cannot name a file that is not in the diff. Lockfiles and other generated files the reviewer omits are grouped in one "Generated files" chapter, not summarised. A failed or invalid generation (or a failed body edit) leaves the PR body without the section and never fails the run.

## Visual proof

After the agent finishes, the host (not the agent) optionally runs a user-supplied visual proof command inside the sandbox — for UI changes that produce screenshots or visual artifacts (e.g. Playwright). It captures stdout and stderr, computes a SHA-256 over the combined output, lists the artifacts the command wrote under `/workspace/.vanguard/visual-proof`, hashes each one (a manifest of path + SHA-256 + byte size — artifacts are not copied out in this version), and stamps a Visual Proof block into the PR body and the run record.

Command precedence: `--visual-proof "<cmd>"` flag > `TASKCELL_VISUAL_PROOF_CMD` env > skip. Unlike Proof of work, there is no auto-detect — if no command is resolved, there is no visual proof and the PR body is unchanged.

Allowed artifact extensions: `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.svg`, `.html`, `.json`.

Visual proof failure never blocks the PR: the PR always opens, and on a non-zero exit — or if a configured command can't be executed at all (sandbox crash, cancel, timeout) — the body carries a `FAIL` Visual proof block (a crash is recorded with exit code `-1`) and a `vanguard:visual-proof-failed` label is added to the PR (best-effort). A requested proof is never silently dropped; only when no command is configured is there no block.

```bash
taskcell run --github 123 --visual-proof "pnpm exec playwright test --project=chromium"
# or set for all runs:
TASKCELL_VISUAL_PROOF_CMD="pnpm exec playwright test --project=chromium" taskcell watch --label vanguard
```

### Factory retro

`taskcell retro [--repo <path>] [--branch <name>] [--since <Nd|Nh>] [--json]` looks for recurring factory failures in `metrics.jsonl` and `decisions.jsonl` on the metrics branch and prints them (default window `14d`). It writes nothing and calls no model. The detector is a pure function (`src/core/retro.ts`); the catalogue and thresholds are constants that no flag or config changes. Each count is of distinct tasks or PRs, so one retried task is not recurring. Lines whose task id, PR URL (same repo only) or exit reason fail validation are skipped, and no free text from a record is printed.

| Key | Signal | Threshold |
| --- | --- | --- |
| `implement-turn-cap` | `implementer` line where `exitReason`, `firstExitReason` or any `exitReasons` entry is `maxTurns` | 3 tasks |
| `implement-ended-incomplete` | `implementer` line whose final `exitReason` is present and not `completed`, with no `stoppedBy` | 3 tasks |
| `review-no-verdict` | `reviewer` line with `verdict` `incomplete` or an `exitReason` present and not `completed`, with no `stoppedBy` | 3 tasks |
| `review-verdict-flip` | decisions with the same `prNumber` and `patchId` whose non-null `review.verdict` values include both `blocking` and `clean` | 2 PRs |
| `pr-review-missing` | a `prNumber` + `headSha` whose every decision in the window has `review.sha` null | 3 PRs |

Each finding has a priority (`P1`–`P3`, one level higher when the count is at least 3 times the threshold), count, threshold, first and last seen, and up to 10 evidence rows, newest first (timestamp, task id, issue number, PR URL where known).

To run it on your own repo, set `persist-metrics: true` in your implement caller so the metrics branch is filled, then run `taskcell retro --repo .`. The `run_complete` line records `ciUrl` (the run's CI URL, when in CI); `parseMetrics` keeps it only as an https URL, and the evidence table links it when it is a run of the same repo.

**Filing issues: `--file --github-repo <o/r> [--max-new <n>]`.** One issue per finding:

- **Format.** Title `Factory retro: <pattern title>`; labels `needs triage` (created if missing) and the priority label (`P1`–`P3`; they must exist in the repo, or the command stops before creating the issue). The body is a hidden marker `<!-- taskcell-retro: <key> -->`, a fixed Problem sentence, the signal and threshold, and an evidence block between `<!-- taskcell-retro:evidence:start -->` and `<!-- taskcell-retro:evidence:end -->` (count, first seen, last seen, a table linking the issue, PR and CI run), then a fixed line that a maintainer decides whether the factory fixes it and that closing as "not planned" mutes the pattern. The body is built only from validated ids, numbers, fixed strings and same-repo URLs: nothing a run, review, comment or model wrote is copied into it, because a retro issue may later become an agent prompt. The label set is a constant and shares nothing with the default routing labels, and a GitHub `watch` refuses a custom `--label`, `--spec-label`, `--agent-label`, `--needs-info-label` or `--spec-claimed-label` equal to one of them, so a retro issue never starts the factory.
- **Dedupe.** Issues are found by the title prefix in all states, then matched by the marker; only issues authored by the identity the command runs as count. That identity is the GraphQL `viewer` of the credential `gh` writes with (a person, or an App such as `github-actions[bot]`). When it cannot be read, the command stops and files or edits nothing; a user and an app of the same name are different identities. Filing holds a per-repo lock file on the machine (in `~/.taskcell/locks`), and the list is read again and every state (open, muted, closed as completed) decided again just before each create, so an overlapping run or a close made meanwhile does not produce a second or a muted issue; runs on different machines need the job's `concurrency` group. An open match gets only its evidence block rewritten (text outside it is kept; an issue edited since the list was read is skipped until the next run), with its current count even when that count is below the threshold; no second issue, no comment.
- **Mute.** A match closed as "not planned" mutes the pattern. A match closed as completed makes the command count only occurrences after the close; if the threshold is met again, a new issue is filed that links the closed one, and later updates of that issue keep counting only after the close. Only a close as "completed" does this.
- **Cap.** At most `--max-new` new issues per run (default 3, highest priority first, then by key); the rest are listed as skipped. Updates are not capped.
- **Write boundary.** The only mutating calls are `gh issue create`, `gh issue edit` on its own retro issues and `gh label create` for `needs triage`: no git write, no comment, no label change on any other issue or PR. The job needs `contents: read` and `issues: write` only.

### Repeated review findings

`taskcell review-patterns [--github-repo <o/r>] [--days N] [--min-prs K] [--issue]` is read-only. It reads the `<findings>` blocks in the factory reviewer's reviews and comments on PRs merged or closed in the last N days (default 30) through `gh`, groups them by normalised title and kind, and has one cheap model pass (`--provider-model`, `haiku` by default, no tools) merge groups and say whether each pattern can be a deterministic check (lint, ast-grep or grep rule, with a draft) or belongs in CLAUDE.md/AGENTS.md review guidance. Only patterns seen on at least K different PRs (default 3) are reported, as Markdown on stdout. The repo defaults to the checkout's `origin`. Only reviews and comments by a `--review-author` login (repeatable; default `github-actions`, the identity the PR review posts as) are read, compared exactly as GitHub reports the login, so `name` does not match `name[bot]`; finding text is passed to the model as untrusted data and Markdown-escaped in the report. A warning goes to stderr when the model pass fails and every group is reported on its own. At most 1000 PRs per state are read; a warning is printed when that limit is hit. The model call does not persist a session. `--issue` opens one issue with the report (also when it is empty) and no labels; the command never edits files, opens PRs or adds `ready for agent`.
