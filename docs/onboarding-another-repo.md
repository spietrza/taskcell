# Run Taskcell on your own repo (GitHub Actions)

> **Label rename.** Labels and comment markers are now `taskcell:*` / `taskcell-*`. The old `vanguard:*` labels and `<!-- vanguard-... -->` markers are still accepted everywhere they are read, and on a repo that has only the old labels Taskcell keeps using them. `taskcell migrate-labels --github-repo <owner/repo>` renames a repo's old labels (dry-run by default; `--apply` to rename). The PR-review trigger is now `ready for taskcell review`, and both names are read everywhere. GitHub starts the review workflow on the label's name, so on a repo that already has `ready for vanguard review` Taskcell keeps writing that one until `migrate-labels` renames it; only a repo with neither gets the new one. Before you migrate, make every workflow that gates on the old name accept `ready for taskcell review` too (the current `templates/github/pr-review.yml` does); `migrate-labels` prints a warning about it. New factory branches are `chore/taskcell-…`; `chore/vanguard-…` branches are still recognised.


`vanguard` is the old name of `taskcell` and still works (variables: [environment-variables.md](environment-variables.md)).

Label a GitHub issue, get back a reviewed draft PR. The target repo does not need Taskcell installed and does not carry the workflow steps: each workflow in your repo is a **thin caller** (triggers, permissions, an actor gate, a `uses:` line) of a **reusable workflow** that lives in `spietrza/taskcell`. The reusable workflow checks Taskcell out beside your code, builds it, and runs it in a Docker sandbox on the GitHub runner (`taskcell-sandbox:latest` for local builds; CI pins the built image ID).

You drop in **one or two thin callers** (implement, plus the optional doctor), set **one secret** and **one repo setting**, run the doctor once, then label an issue. A ready-made **issue template** is optional — it is just a convenient way to produce issues that pass triage; bring your own or none, as long as your issues meet [the triage contract](#what-an-issue-must-contain-the-triage-contract).

> **Cost:** each run uses ~15-20 GitHub Actions minutes — **unlimited on public repos**, 2000/month free on private. To avoid Actions minutes entirely, run an always-on `taskcell watch` on your own host (see [Cost & limits](cli.md#cost-and-limits) and [docs/deploy.md](deploy.md)).

---

## 1. The files

### How it fits together

| You own (in your repo) | Taskcell owns (`spietrza/taskcell/.github/workflows/`) |
|---|---|
| `on:` triggers, `permissions`, `concurrency` | the steps: checkout, build, label bootstrap, the CLI call |
| the `if:` actor gate, the `allowed-actors` list | timeouts, runner, flag assembly |
| model choices, secret mapping | defaults, label colours, the sandbox image build |

When Taskcell changes a default or a step, you get it on your next run (or when you move your pin) without touching your callers. Reusable workflows exist for `implement.yml`, `pr-review.yml`, `research.yml`, `revise.yml` and `doctor.yml`.

Things to know before copying:

- **Pin the ref.** `uses: spietrza/taskcell/.github/workflows/implement.yml@v1` follows the moving `v1` tag (moved by hand once Taskcell's own factory is green on `main`). `@main` follows the tip immediately — a bad change then hits every repo at once, so prefer `@v1`.
- **`vanguard-ref` follows the workflow ref.** Leave the `vanguard-ref` input empty and the CLI is built at the same revision as the YAML, so a caller pinned `@v1` builds Taskcell at `v1` too. Set it only to build a different revision (for example to test a branch). On GitHub Enterprise Server `job.workflow_sha` / `job.workflow_repository` are not available, so set `vanguard-ref` explicitly there or the run fails at the "Resolve taskcell source ref" guard.
- **No `secrets: inherit`.** Each secret is mapped explicitly in the caller, so you can see exactly which credentials reach the run. Every secret is optional on the reusable side; map only what your setup needs.
- **`allowed-actors` is mandatory.** It is a JSON array of GitHub logins, passed as a string. The reusable workflow checks `github.event.sender.login` against it as a backstop to your own `if:`; a caller that omits it fails at startup, and a sender not in the list fails the run loudly (red, with an error) rather than skipping it, so a typo in the list cannot hide as a green no-op. Keep your caller's `if:` as well — it also gates on the issue or PR author, which the backstop does not.
- **Inputs never reach a shell as text.** The reusable workflows pass every input through `env:` and build the CLI arguments as a bash array, so a hostile value cannot inject a command.

### Permissions the caller must grant

Each reusable workflow's job declares the permissions it needs, as a ceiling: it never gets more, and GitHub refuses to start it (`The nested job … is requesting …`) when the calling job grants less. Grant them on the calling job and keep the workflow-level block at `permissions: {}` — OpenSSF Scorecard (Token-Permissions) scores write permissions at workflow level as high risk. What each one needs:

| Reusable workflow | `contents` | `pull-requests` | `issues` | `actions` | `checks` |
|---|---|---|---|---|---|
| `implement.yml` | write | write | write | read (the `max-parallel` slot step) | read (the base-CI skip reads check runs on the base SHA) |
| `doctor.yml` | read | read | write | — | — |
| `pr-review.yml` | read | write | write | — | — |
| `research.yml` | read | — | write | — | — |
| `revise.yml` | write (pushes the revision commit) | write | write | — | — |

**Required from 1.16.1:** an `implement` caller must grant `actions: read`, even without `max-parallel` — GitHub checks the declared permissions before the job starts, so a caller without it fails with `The nested job 'implement' is requesting 'actions: read', but is only allowed 'actions: none'`. Add it before moving to a `v1` that includes 1.16.1. Any other caller with a workflow-level block keeps working as long as it grants every scope above.

**Required from 1.17.7:** an `implement` caller must also grant `checks: read`. Without it the run fails at startup with `The nested job 'implement' is requesting 'checks: read', but is only allowed 'checks: none'`. Add it before moving to a `v1` that includes 1.17.7.


### `.github/workflows/taskcell-implement.yml` — does the work

The **minimal** form: Claude does plan/implement/review/simplify, and the model credential stays in a sidecar (`llm-proxy`). Replace every `YOUR_LOGIN`.

```yaml
name: Taskcell Implement
on:
  issues:
    types: [labeled]
  workflow_dispatch:
permissions: {}
jobs:
  implement:
    permissions:
      contents: write
      pull-requests: write
      issues: write
      actions: read
      checks: read
    if: >-
      (github.event_name == 'workflow_dispatch' && github.actor == 'YOUR_LOGIN') ||
      (github.event_name == 'issues' &&
      contains(fromJSON('["ready for spec","ready for agent"]'), github.event.label.name) &&
      github.event.issue.user.login == 'YOUR_LOGIN' &&
      github.event.sender.login == 'YOUR_LOGIN')
    # On the job, not the workflow: a label event the `if:` skips (the factory's own vanguard:*
    # labels) then never enters the group, so it cannot cancel a pending real run.
    concurrency:
      group: taskcell-implement-${{ github.repository }}
      cancel-in-progress: false
    uses: spietrza/taskcell/.github/workflows/implement.yml@v1
    with:
      allowed-actors: '["YOUR_LOGIN"]'
      llm-proxy: true
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

**Two Anthropic plans?** Put both tokens in the one `CLAUDE_CODE_OAUTH_TOKEN` secret, one per line (no workflow change). The run starts on the first; when it hits its plan limit the run continues on the next, and Codex fallback or parking happens only once every token is out. With `llm-proxy: true` the proxy holds the list and the sandbox never sees a token. Caveat: Anthropic's Claude Code terms say plan limits "assume ordinary, individual usage", so rotating several subscription accounts may breach them. See [Several Claude subscription tokens](cli.md#providers).

To run Opus-spec / Sonnet-impl / Codex-review on a ChatGPT subscription instead, see [Full: cross-provider](#full-cross-provider-on-a-codex-subscription) below.

The reusable workflow installs Taskcell with `pnpm install --ignore-workspace`, which is what keeps this working when **your repo is a pnpm workspace (monorepo)**: otherwise `pnpm install` inside `.vanguard-src` would be captured by your root `pnpm-workspace.yaml`, leave `.vanguard-src/node_modules` empty, and the Taskcell build would fail. You do not need to do anything for this.

#### Inputs of `implement.yml`

| Input | Type | Default | Meaning |
|---|---|---|---|
| `allowed-actors` | string, **required** | — | JSON array of logins allowed to trigger the run |
| `provider` | string | `''` (CLI default) | implementation provider (`--provider`) |
| `provider-model` | string | `''` | implementation model (`--provider-model`) |
| `spec-model` | string | `''` | model for the spec pass (`--spec-model`) |
| `review-provider` | string | `''` | cross-provider reviewer, e.g. `codex` (`--review-provider`) |
| `review-model` | string | `''` | reviewer model (`--review-model`) |
| `escalate-model` | string | `''` (off) | model escalated to on the 2nd+ gate repair (`--escalate-model`); must be a model of the implementation provider |
| `fallback-provider` | string | `''` (off) | `--fallback-provider`: provider the implementer (and every other stage on its provider) retries on when the primary one throws (outage, usage limit, revoked credential); must be on a different transport, e.g. `codex` for a `claude` implementer |
| `fallback-model` | string | `''` (provider default) | `--fallback-model`: model for the fallback implementer |
| `conformance` | boolean | `false` | opt-in conformance review pass (`--conformance`) |
| `conformance-model` | string | `''` | model for the conformance pass |
| `llm-proxy` | boolean | `false` | keep the model credential in a sidecar (`--llm-proxy`) |
| `decision-probe` | boolean | `false` | opt in to the decision-model probe (see below) |
| `persist-metrics` | boolean | `false` | push run metrics to an orphan branch (see below) |
| `metrics-branch` | string | `''` (`taskcell-metrics`) | branch used by `persist-metrics` |
| `upload-run-records` | boolean | `false` | upload `.taskcell/runs/` as a workflow artifact (see below) |
| `skills` | string | `.vanguard-src/skills` | `--skills`: Taskcell's bundled skills; keep the default. Your repo's own skills go in `.github/vanguard-skills/<name>/SKILL.md` and are merged in automatically, no input needed ([Custom skills](skills.md#custom-skills-bring-your-own)). GitHub, GitLab and Projects runs used to ignore this input; they now read it, so a custom path that does not exist fails the run at startup |
| `max-tasks` | string | `''` (no cap) | `--max-tasks`: cap ready issues claimed per phase in one run |
| `issue` | string | `''` (sweep) | `--issue`: run only this issue. The template passes the labelled issue, so every issue gets its own run and its own concurrency group instead of queueing behind one shared group |
| `max-parallel` | string | `''` (no limit) | with `issue`: at most this many runs work at once; later runs wait for a slot, first come first served (the cap can overshoot by one when two runs start in the same minute). Uses the `actions: read` every `implement` caller grants |
| `sandbox-memory-mb` | string | `''` (CLI default: 2048–4096 by host RAM, 8192 with a read-only rootfs) | sandbox memory cap in MB (`TASKCELL_SANDBOX_MEMORY_MB`). A GitHub-hosted runner has 16 GB; long agent sessions or a full test suite inside the sandbox may need `'8192'` (at 2048 MB they can die with exit 134). Also on `revise.yml` |
| `sandbox-readonly` | boolean | `false` | read-only root filesystem for the sandbox (`TASKCELL_SANDBOX_READONLY=1`); the default sandbox memory then rises to 8192 MB. Also on `revise.yml` and `pr-review.yml` |
| `timeout-minutes` | number | `90` | job timeout. It also covers the wait for a free slot under `max-parallel`, so raise it for large tasks or a long queue (GitHub's ceiling is 360) |
| `vanguard-ref` | string | `''` (the workflow's own ref) | Taskcell source ref to build |

Secrets: `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_AUTH_JSON`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_AUTH_TOKEN` (all optional).

Empty model inputs mean "use the CLI default", so the defaults live in one place (the CLI), not duplicated in YAML.

#### `decision-probe`, `persist-metrics` and `upload-run-records` are off by default — on purpose

- **`decision-probe`** is the experimental, log-only [difficulty probe](cli.md#decision-models): it asks a decision model how hard the task is and whether the first attempt will pass, logs the answer, and changes nothing about routing. It **sends the issue title, labels, description and comments to Cloudflare Workers AI** from the host, outside the sandbox, `--egress` and `--llm-proxy`. With it off (the default) the Cloudflare secrets are not even exposed to the run, even if you map them. Turn it on only if you accept that, and map `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_AUTH_TOKEN`.
- **`persist-metrics`** pushes the run's `metrics.jsonl` lines to an orphan `taskcell-metrics` branch **in your repo** (`taskcell stats --branch taskcell-metrics` reads it back). That writes a branch into your repository and leaves a trace, which conflicts with white-label or zero-trace setups. Without it, metrics die with the job. It runs after the loop step finished, pass or fail (`always()` plus the step conclusion), but not after a blocked gate or a failed build, and needs the `contents: write` your caller already grants.
- **`upload-run-records`** uploads the job's `.taskcell/runs/` (per-stage JSON records, agent transcripts, diffs, `metrics.jsonl`) as a `vanguard-runs` workflow artifact kept for 14 days, so a run can be inspected after the job is gone: `gh run download <run-id> -n vanguard-runs`. Artifacts are downloadable by anyone with read access to the repository, which on a public repo means any signed-in GitHub user. Three guards apply regardless: transcripts and `finalText` are written through `redactTokens` (known token shapes masked), a secret-blocked run or a stage whose diff the scan flags leaves no `.diff`, `.bundle` or transcript on disk (`diffOmitted` on the record says why), and git bundles are never uploaded (the PR already carries that history). The scan exempts test paths (`*.test.ts`, `tests/**`, see `isTestPath`), so a credential the agent put in a fixture is in the stored diff exactly as it would be in the PR. Everything else the agent read or printed is in the transcript. Same gate as `persist-metrics`; `revise.yml` takes the same input.

Taskcell's own callers turn all three on; client repos should decide deliberately.

### `.github/workflows/taskcell-doctor.yml` — validate before your first issue

```yaml
name: Taskcell Doctor
on:
  workflow_dispatch:
permissions: {}
concurrency:
  group: taskcell-doctor-${{ github.repository }}
  cancel-in-progress: true
jobs:
  doctor:
    permissions:
      contents: read
      issues: write
      pull-requests: read
    if: github.actor == 'YOUR_LOGIN'
    uses: spietrza/taskcell/.github/workflows/doctor.yml@v1
    with:
      allowed-actors: '["YOUR_LOGIN"]'
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

Inputs: `allowed-actors` (required), `provider`, `review-provider`, `vanguard-ref`. Pass the same `provider` / `review-provider` as your implement caller (and map `CODEX_AUTH_JSON` if you review with Codex) so it validates the credentials the real run will use.

Run it from **Actions → Taskcell Doctor → Run workflow** (clickable from the GitHub mobile app). It processes no issues; it just checks Node, auth, labels, Docker, the sandbox image, and the repo remote, then goes green or red. Run it once on a fresh repo before you label anything.

### `.github/workflows/taskcell-pr-review.yml` — review a PR (optional)

Adds a visible, adversarial `gh pr review` when you put `ready for taskcell review` (or the old `ready for vanguard review`) on your own PR. This example reviews with Codex and falls back to Claude if Codex fails (a usage limit, a bad model name). `watch-prs` has no provider fallback of its own, so `pr-review.yml` retries with `fallback-provider` / `fallback-model` when you set them.

```yaml
name: Taskcell PR Review
on:
  pull_request_target:
    types: [labeled]
  workflow_dispatch:
permissions: {}
concurrency:
  group: taskcell-pr-review-${{ github.repository }}-${{ github.event.pull_request.number || 'sweep' }}
  cancel-in-progress: false
jobs:
  review:
    permissions:
      contents: read
      pull-requests: write
      issues: write
    if: >-
      (github.event_name == 'workflow_dispatch' && github.actor == 'YOUR_LOGIN') ||
      (github.event_name == 'pull_request_target' &&
      contains(fromJSON('["ready for vanguard review","ready for taskcell review"]'), github.event.label.name) &&
      github.event.pull_request.draft == false &&
      github.event.pull_request.user.login == 'YOUR_LOGIN' &&
      github.event.sender.login == 'YOUR_LOGIN')
    uses: spietrza/taskcell/.github/workflows/pr-review.yml@v1
    with:
      allowed-actors: '["YOUR_LOGIN"]'
      pinned-only: true # one run per labelled PR (the per-PR concurrency group above)
      author: YOUR_LOGIN
      provider: codex
      review-model: gpt-6.2-sol
      fallback-provider: claude
      fallback-model: opus
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      CODEX_AUTH_JSON: ${{ secrets.CODEX_AUTH_JSON }}
```

**One run per labelled PR.** The concurrency group carries the PR number and `pinned-only: true` makes each run review only its own PR. With one shared group, GitHub keeps a single pending run, so a third PR labelled while a review runs and another waits cancelled the waiting one, and that PR never got a review (#1070). A `workflow_dispatch` run has no event PR, shares the `-sweep` group and still reviews every labelled PR. Several PRs labelled at once now review in parallel (one runner each), so plan for that many concurrent model sessions. A pinned run that fails retries its own PR in the same job, up to three passes in all (the incomplete-review cap still posts its "stopped automatic review retries" comment); if the pin is still not reviewed after that, the job is red. Remove and re-add the trigger label to retry (after the cap, or a rate-limit hold, the label is not put back automatically).

Inputs: `allowed-actors` (required), `pinned-only`, `provider`, `review-model`, `fallback-provider`, `fallback-model`, `author` (`--author`), `llm-proxy`, `skills` (default `.vanguard-src/skills`, as for `implement.yml`: keep the default; a custom path that does not exist fails the review step), `vanguard-ref`. Leave the fallback inputs empty for no fallback. The fallback provider is preflighted too; if its *credential* is missing the job warns (step annotation + run summary) and reviews without a fallback rather than failing before the primary provider runs, so a Codex primary keeps working while the Claude secret is unset. Any other fallback preflight failure — an unknown provider name, a malformed `CODEX_AUTH_JSON` — fails the run, as for the primary. The fallback fires whenever the first attempt exits non-zero. **When the fallback reviews, it says so:** the review comment opens with a note naming the failed provider and a one-line reason (for a refused Codex credential: run `codex login` and update the `CODEX_AUTH_JSON` secret), the run summary carries the same line, and a `::warning::` annotation gives the run a warning badge. The failed attempt leaves its provider and failure kind in `$RUNNER_TEMP` for the retry to read; no workflow change is needed. Each review also writes a run record whose metric line carries `primaryFailed` / `primaryAuthRefused` (provider names only), as does the implement path's reviewer stage. The hub reads local records directly and CI reviews from the metrics branch, so both `pr-review.yml` and `revise.yml` take a `persist-metrics` input (boolean, default `false`) and a `metrics-branch` input (string, default `''` = `taskcell-metrics`). In `revise.yml` a "Persist run metrics" step runs right after the revise step, as in `implement.yml`. In `pr-review.yml` the review job keeps `contents: read`, because it runs the model on untrusted PR text: with `persist-metrics: true` it only uploads its `metrics.jsonl` as a one-day `taskcell-review-metrics` artifact. The push is a separate job in your caller that uses the reusable `persist-metrics.yml` (`needs: review`, `contents: write`, no model, no PR code: it checks out the default branch, builds the CLI and runs `metrics push`, with an optional `metrics-branch` input). The pr-review template carries that job commented out. Callers that leave `persist-metrics` off need no permission change.

The push runs after the main step fails too: `review-pr` records an incomplete review and then exits non-zero. Both callers write to the same branch as the implement workflow. A review run writes one line (a retried pass folds into it, `attempts: 2`) with `runKind: pr-review`, `verdict` (`blocking`, `clean`, `incomplete`) and the reviewed `headSha`; a revise round writes one line per stage under `revise-<owner>-<repo>-<pr>` with `runKind: revise`, `attempts`, the model and `noChanges` for rounds that pushed nothing. `taskcell stats` lists revise stages as `revise:<stage>`, apart from the implement totals. The hub shows a chip on the run, a note in run detail, and one "Credential refused" item under Waiting for you once two of the last five reviewed runs show the primary's credential refused. It keeps the event hint, so the just-labeled PR is found even when the label search lags behind the label restore the failed attempt made; a head the first attempt already reviewed no longer carries the trigger label and is skipped. The one residual: a review that posted but whose label update then failed gets a second review. Do not combine `llm-proxy` with a Codex subscription (see the Full tier below).

**Blocked factory PRs go to revise.** A `Verdict: BLOCKING` review of a factory PR adds `needs revision` (see [autonomous-loop.md](autonomous-loop.md)). `github.token` labels start no workflow, so map the optional `VANGUARD_PUSH_TOKEN` secret (the PAT of a login in your revise caller's sender gate): a last step with no model and no PR code re-fires the label with it when the PR's head is still the reviewed one. The review step never sees that token. Without it the label waits for you. Better: set the `revise-workflow` input to your revise caller's file name (for example `taskcell-revise.yml`) and give that caller a `workflow_dispatch` input `expected_head` passed on as `expected-head:` to `revise.yml`. The step then dispatches revise with the PR number and the reviewed SHA instead of touching the label, so a cancelled job can never drop `needs revision`, and revise posts nothing if the head moved before it ran. Also set `revise-authors` to the PR authors your revise caller's label gate accepts (for example `'["YOUR_LOGIN","github-actions[bot]"]'`): a dispatch carries no PR author for that gate, so only those PRs are dispatched and any other PR gets the label re-fire. Dispatching uses a separate secret, `TASKCELL_DISPATCH_TOKEN`: a fine-grained token for this repository with **Actions → Read and write** and nothing else (keep it off the push token, which the reviser uses), mapped in the review caller's `secrets:`. The dispatch runs as that token's owner, so the owner must be in your revise caller's allowed actors. Without the secret, or when GitHub refuses the dispatch (HTTP 4xx), the step falls back to the label re-fire; any other failed dispatch (it may have gone through) leaves the label for you.

**CI results in the review.** The reviewer sees the reviewed head's check runs (name, status, conclusion) as of review time, and flags claims in the PR description that the diff or the checks contradict. Pending or missing checks count as unknown, never as passed. The reusable workflow's job does not ask for `checks: read` (adding it would refuse every caller that does not grant it), so on a public repository the checks are read through the job token, and on a private one the review says the checks could not be read and goes on without them.

### `.github/workflows/taskcell-approver.yml` — the approver (optional)

Copy `templates/github/approver.yml`: a thin caller of the reusable `spietrza/taskcell/.github/workflows/approver.yml@v1` (`workflow_call`; it builds the taskcell CLI at its own ref, so `@v1` callers run the approver at the release they are pinned to; `@v1` has it once a release containing `approver.yml` moves the tag), triggered when `Taskcell PR Review` finishes. Needs `.taskcell/approver.json` on the default branch (see `docs/approver-policy.md`). Roll out in this order:

1. **Observe** — leave `mode: shadow` for 1–2 weeks; the `vanguard/approver` check is `neutral` and decisions go to the metrics branch. Compare with `taskcell stats --approver`.
2. **Enforce** — set `mode: enforce`; the check is `success` on APPROVE and `failure` on ESCALATE. It never merges.
3. **Re-judge open PRs** — `taskcell approve --github-repo OWNER/REPO --rerun-open --mode enforce`.
4. **Require** the `vanguard/approver` check in branch protection. **Before requiring it:** a required status check applies to every PR into the branch, but the approver only runs for factory PRs (`chore/taskcell-*` / `chore/vanguard-*` heads), so a human's PR never gets the check and cannot merge. Require it only where every PR is a factory PR, or use a repository ruleset that lets maintainers bypass the check (or applies it to the factory branch patterns only). `taskcell doctor` verifies the policy and that `requiredChecks` app ids match branch protection.

### `taskcell-research.yml` and `taskcell-revise.yml` (optional)

Same shape: a caller with its triggers, permissions, `concurrency` and `if:`, plus `uses: spietrza/taskcell/.github/workflows/research.yml@v1` or `.../revise.yml@v1`.

| Workflow | Inputs | Secrets |
|---|---|---|
| `research.yml` | `allowed-actors`, `number` (issue number, required), `provider`, `research-model`, `vanguard-ref` | `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_AUTH_JSON` |
| `revise.yml` | `allowed-actors`, `comment-authors` (JSON array of extra logins whose PR comments count as change requests, e.g. an outside contributor without write access; they cannot start a run and are never trusted for round or cap markers), `number` (PR number, required), `provider`, `llm-proxy`, `upload-run-records`, `skills` (default `.vanguard-src/skills`; keep it, a missing custom path fails the run), `sandbox-memory-mb` (as for `implement.yml`), `max-rounds` (default 2, allowed 1–5: revise rounds before a human takes over; raise it only from a trusted caller), `verify-cmd` (gate command, as for `implement.yml`; the reviser is told not to run it itself, only the type check and the tests for what it changed), `timeout-minutes` (default 90), `vanguard-ref` | `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_AUTH_JSON`, `VANGUARD_PUSH_TOKEN` |

`research.yml` fetches the `taskcell-metrics` (or legacy `vanguard-metrics`) branch into the checkout when it exists, so research can read the factory's run history offline; with `provider: codex` set `research-model` to a Codex model (this repo uses `gpt-6.3-astra`) and pass `CODEX_AUTH_JSON`.

Inside a called workflow the `inputs` context means the `workflow_call` inputs, not your `workflow_dispatch` ones, so the caller passes the number in: `number: ${{ github.event.issue.number || inputs.issue }}` for research, `number: ${{ github.event.pull_request.number || inputs.pr }}` for revise. Revise runs at most 2 rounds.

**Needs a human edit — `revise.yml` has no `fallback-provider`/`fallback-model` inputs yet.** `revise-pr` (the CLI `revise.yml` calls) now accepts `--fallback-provider`/`--fallback-model` and retries a rate-limited or otherwise-unavailable primary provider on the fallback inside the one CLI call — unlike the PR-review path, there is no separate preflight or shell-level retry to add. Taskcell cannot make this edit itself (`.github/workflows/**` is a hard constraint); apply it by hand to `revise.yml`:

```yaml
# workflow_call.inputs: add alongside `provider`

> **Label rename.** Labels and comment markers are now `taskcell:*` / `taskcell-*`. The old `vanguard:*` labels and `<!-- vanguard-... -->` markers are still accepted everywhere they are read, and on a repo that has only the old labels Taskcell keeps using them. `taskcell migrate-labels --github-repo <owner/repo>` renames a repo's old labels (dry-run by default; `--apply` to rename). The PR-review trigger is now `ready for taskcell review`, and both names are read everywhere. GitHub starts the review workflow on the label's name, so on a repo that already has `ready for vanguard review` Taskcell keeps writing that one until `migrate-labels` renames it; only a repo with neither gets the new one. Before you migrate, make every workflow that gates on the old name accept `ready for taskcell review` too (the current `templates/github/pr-review.yml` does); `migrate-labels` prints a warning about it. New factory branches are `chore/taskcell-…`; `chore/vanguard-…` branches are still recognised.

      fallback-provider:
        description: 'Provider to retry revision stages on when the primary one throws (outage, usage limit, rate limit, revoked credential). Empty = no fallback. Must be on a different transport than `provider`.'
        type: string
        default: ''
      fallback-model:
        description: 'Model for the fallback provider. Empty = its default.'
        type: string
        default: ''
```

and in the `Revise the PR from review comments` step, add the two inputs to its `env:` and forward them as flags:

```yaml
          IN_FALLBACK_PROVIDER: ${{ inputs.fallback-provider }}
          IN_FALLBACK_MODEL: ${{ inputs.fallback-model }}
        run: |
          ...
          [ -n "$IN_FALLBACK_PROVIDER" ] && args+=(--fallback-provider "$IN_FALLBACK_PROVIDER")
          [ -n "$IN_FALLBACK_MODEL" ] && args+=(--fallback-model "$IN_FALLBACK_MODEL")
```

Then set them on your `taskcell-revise.yml` caller the same way as `pr-review.yml`'s (e.g. `fallback-provider: claude`, `fallback-model: opus` behind a `codex` primary).

**Separately, this repo's own `taskcell-pr-review.yml` caller already could set a fallback and doesn't.** `pr-review.yml` has accepted `fallback-provider`/`fallback-model` since before this change (see the example above) — no code or schema edit needed there, only a `with:` value. The Claude-subscription 429 that stalled #609 would have retried immediately on a fallback provider/model if one had been configured on that caller. This is a plain config value, not a workflow-structure change, but it still lives under `.github/workflows/` and so still needs a human to add it.

The revise gate differs from the PR-review one: Taskcell's own PRs are authored by `github-actions[bot]`, so the **author** list must include it while the **sender** list stays human. A caller that copies the PR-review gate (`pull_request.user.login == 'YOUR_LOGIN'`) can never run:

```yaml
name: Taskcell Revise
on:
  pull_request_target:
    types: [labeled]
  workflow_dispatch:
    inputs:
      pr: { description: "PR number", required: true }
permissions: {}
jobs:
  revise:
    permissions:
      contents: write          # pushes the revision commit to the PR branch
      pull-requests: write
      issues: write
    if: >-
      (github.event_name == 'workflow_dispatch' && github.actor == 'YOUR_LOGIN') ||
      (github.event.label.name == 'needs revision' &&
       contains(fromJSON('["YOUR_LOGIN","github-actions[bot]"]'), github.event.pull_request.user.login) &&
       github.event.sender.login == 'YOUR_LOGIN')
    # (With the App, `templates/github/revise.yml` also lists `YOUR_APP_SLUG[bot]` as a PR author; see step 4 of "Alternative: the taskcell GitHub App" below.)
    # On the job and per PR: skipped label events never enter a group, and revisions of
    # different PRs do not queue behind each other.
    concurrency:
      group: taskcell-revise-${{ github.repository }}-${{ github.event.pull_request.number || inputs.pr }}
      cancel-in-progress: false
    uses: spietrza/taskcell/.github/workflows/revise.yml@v1
    with:
      allowed-actors: '["YOUR_LOGIN"]'
      number: ${{ github.event.pull_request.number || inputs.pr }}
      llm-proxy: true
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      VANGUARD_PUSH_TOKEN: ${{ secrets.VANGUARD_PUSH_TOKEN }}
```

`revise.yml` checks your default branch out with `persist-credentials: false` and feeds git a credential helper from `VANGUARD_PUSH_TOKEN` (falling back to the workflow token), so it also works on **private repos** where the engine's own `git fetch` of the PR branch needs auth.

### `.github/ISSUE_TEMPLATE/vanguard-task.md` — optional, the issue shape triage accepts

**Optional.** You are not required to copy this. You can use your own issue template, or none — what matters is that the issues you label meet [the triage contract](#what-an-issue-must-contain-the-triage-contract). This template is simply the shortest path to issues that pass: it pre-fills the `## Acceptance Criteria` heading and the `ready for agent` label. Without any template, **New issue** gives a blank form and it is easy to omit the heading triage requires.

```markdown
---
name: Taskcell Task / Agent Implementation
about: Submit a well-defined task ready for automatic implementation by Taskcell.
title: "[TASK] "
labels: ready for agent
assignees: ''
---

## 🎯 What are we building? (Context & Goal)
<!-- 1-2 sentences: the goal, and why. -->

## ✅ Acceptance Criteria
<!-- The MOST IMPORTANT section. Replace the examples with real, testable criteria. -->
- [ ] Feature X functions as intended.
- [ ] Tests cover the change.
- [ ] CI passes.

## 🛠 Technical Context / Scope of Changes
* **Main files/modules to modify:** `src/path/to/file.ts`
* **Known constraints:** `...`

---
### 🤖 Triage Instructions (For Humans)
* Change the label to `ready for spec` if this is a high-level idea Taskcell should research and write a Tech Spec for first.
* Leave it `ready for agent` if it is precisely scoped and Taskcell should implement straight away.
```

---

## 2. Secrets and repo setting (one-time)

1. **Secret `CLAUDE_CODE_OAUTH_TOKEN`** — Settings → Secrets and variables → Actions → New repository secret. Generate it locally with `claude setup-token`.
2. **Repo setting** — Settings → Actions → General → Workflow permissions → enable **"Allow GitHub Actions to create and approve pull requests"**. Without it the agent does all the work and then `gh pr create` fails. (CLI: `gh api -X PUT repos/OWNER/REPO/actions/permissions/workflow -F can_approve_pull_request_reviews=true`.)
3. (Full tier only) **Secret `CODEX_AUTH_JSON`** — see below.
4. (Recommended) **Secret `VANGUARD_PUSH_TOKEN`** — see [CI on factory PRs and revision pushes](#optional-vanguard_push_token--ci-on-factory-prs-and-revision-pushes).

Replace `YOUR_LOGIN` in the callers with your GitHub login, and set `allowed-actors` to the logins that may trigger runs. The `if:` gate restricts runs to your own issues, so a stranger labelling an issue cannot start a run; `allowed-actors` is the second lock behind it.

### Hub unstick actions run as the hub's `gh` user

The hub's one-click actions on a stopped item (Queue again, Send to revise, Review again, Close; see [hub.md](hub.md) § Waiting for you) change labels as the hub's `gh` identity, not as the person who clicked. A label event is only picked up if its sender passes the workflow's actor gate, so that login must be in `allowed-actors` of the implement, revise and review caller workflows (and, for implement, the issue author must be in it too); otherwise the label lands and nothing starts. The hub cannot check this. Any hub member with `canStartTask` acts as that identity, the same as Reply and Start task.

### Optional: `VANGUARD_PUSH_TOKEN` — CI on factory PRs and revision pushes

**When you need it:** your default branch is protected **and** its required status checks gate merges. Only then does this token buy hands-free CI on factory PRs and revisions. No branch protection, or no required checks? Skip this section; PRs still merge, they just miss a CI run.

**The problem.** GitHub's recursion guard means **events created by `GITHUB_TOKEN` trigger no workflows**. The implement pass opens its PR with the workflow's built-in `GITHUB_TOKEN`, so a new factory PR gets no CI run; the revise pass (`needs revision` label) pushes fix commits with it, so a revised PR gets no fresh CI run either. The same guard applies when revise un-drafts the PR at the end of a round: a `ready_for_review` event from `GITHUB_TOKEN` starts no review either. If the repo has branch protection with required checks, the PR sits `BLOCKED` until a human nudges it (an empty commit, or close/reopen); without protection it can be merged with stale or no CI.

**The fix.** A fine-grained Personal Access Token: a PR opened and pushes made with a PAT count as user events, so `pull_request: opened` / `synchronize` fire and CI runs normally. The factory PR then shows the PAT's owner as its author (the commit author is unchanged), and that account cannot approve it if your branch protection requires approvals. This is **provider-independent** — it is about the git push, not about which model (Claude, Codex, …) wrote the revision. Do not confuse it with `CODEX_AUTH_JSON` (LLM auth for the Codex reviewer); they are unrelated secrets.

1. Create the PAT: github.com → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate. Repository access: **Only select repositories** → this repo (add every repo that runs Taskcell if you want one token for all of them). Permissions: **Contents → Read and write** and **Pull requests → Read and write** (to open the factory PR) — nothing else (Metadata: Read is added automatically). Do **not** grant Workflows: that would let the autonomous reviser rewrite the very workflows that carry its actor gates and secrets. A revision that touches `.github/workflows/` is rejected by GitHub by design; apply such edits by hand. Set an expiration (e.g. 90 days).
2. Store it: `gh secret set VANGUARD_PUSH_TOKEN --repo OWNER/REPO` (repeat per repo — Actions secrets are per-repo, even when the PAT itself covers several).
3. Map it in the `secrets:` block of your implement and revise callers:

   ```yaml
   secrets:
     CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
     VANGUARD_PUSH_TOKEN: ${{ secrets.VANGUARD_PUSH_TOKEN }}
   ```

Both runs pick it up automatically when present, on the host only (it never enters the sandbox), and fall back to `GITHUB_TOKEN` when absent (PRs and pushes still work — they just don't trigger CI). A token without Pull requests write makes the implement run log a warning and open the PR with `GITHUB_TOKEN`. Push errors are redacted so the token cannot leak into logs or comments.

**Renewal.** Fine-grained PATs expire; GitHub emails you before expiry. Renew = generate a new token with the same scope and re-run `gh secret set` for each repo. Nothing else to change.

**Trust note.** The PAT acts as you, limited to `contents: write` and `pull_requests: write` on the selected repos. It cannot edit workflows (no `workflow` scope) and cannot bypass branch protection required checks.

### Alternative: the taskcell GitHub App

Instead of a PAT, the CLI can mint a short-lived GitHub App installation token right before each use: the PR creation, the revise push and the undraft. Each token is scoped to this one repo with **Contents** and **Pull requests** write only (whatever else the App is granted), and is revoked right after its one use. When the App is configured it takes precedence over `VANGUARD_PUSH_TOKEN`; if a mint fails (after one retry) the run warns and uses `VANGUARD_PUSH_TOKEN` when set, otherwise the ambient credential, rather than losing its work. The new-branch push of an implement run still uses the checkout's credential (a second Authorization header would be rejected); the PR itself is opened with the App token.

1. Create a **dedicated** GitHub App for the factory (do not reuse one that serves anything else). Repository permissions: **Contents → Read and write**, **Pull requests → Read and write**, plus **Checks → Read-only** and **Commit statuses → Read-only** for the CI watch; nothing else (no Workflows, no Administration, no Issues). No webhook needed. Install it **only** on the repos that run Taskcell.
   An existing installation does not pick up new permissions on its own: the App's owner adds them under Settings → Developer settings → GitHub Apps → *your App* → Permissions & events, and the installing account then approves the request (Settings → Applications → Installed GitHub Apps → Configure, or the "Review request" link in the notification email). Until approved, the old permissions keep working.
2. Store its client ID as repo **variable** `TASKCELL_APP_CLIENT_ID` and a private key as repo **secret** `TASKCELL_APP_PRIVATE_KEY` (the PEM as-is, or with `\n` escapes).
3. **Workflow edit (by hand — CI config).** The shipped reusable workflows do not yet carry these values, so the App path is inert until a maintainer applies this edit:
   - `.github/workflows/implement.yml` and `.github/workflows/revise.yml`: declare `TASKCELL_APP_PRIVATE_KEY: { required: false }` under `on.workflow_call.secrets`, next to `VANGUARD_PUSH_TOKEN`, and add to the `env:` of the step that runs the CLI (where `VANGUARD_PUSH_TOKEN` is mapped):

     ```yaml
     TASKCELL_APP_CLIENT_ID: ${{ vars.TASKCELL_APP_CLIENT_ID }}
     TASKCELL_APP_PRIVATE_KEY: ${{ secrets.TASKCELL_APP_PRIVATE_KEY }}
     ```
   - The callers (`taskcell-implement.yml`, `taskcell-revise.yml`): map `TASKCELL_APP_PRIVATE_KEY: ${{ secrets.TASKCELL_APP_PRIVATE_KEY }}` in their `secrets:` block.
4. **Actor gates (by hand — CI config).** With the App, a factory PR's author is the App's bot login, `<your-app-slug>[bot]` (use your App's actual slug, never a hard-coded name: allow-listing another slug admits someone else's App), and so is the event sender of the `opened` and `ready_for_review` events the CLI causes. The existing gates then skip those PRs:
   - `taskcell-pr-review.yml` (`label-factory-pr` and `review`): both `pull_request.user.login` and `sender.login` must be in the human list, so neither the first review nor the review after a revise round starts. Admit `<your-app-slug>[bot]` there **only together with** the existing `head.ref` starts-with `chore/taskcell-` (or `chore/vanguard-`) and same-repo checks, as a separate condition — do not add it to the human list itself. That list is what the review policy in `CLAUDE.md` calls the author gate ("bots do not" pass it), which exempts CI-config edits from being a finding; a bot must never pass it.
   - `taskcell-revise.yml`: add `<your-app-slug>[bot]` to the **PR-author** list (next to `github-actions[bot]`), not to the sender list — `needs revision` is still added by a human. The caller Enable factory generates (`templates/github/revise.yml`) already has the placeholder `YOUR_APP_SLUG[bot]` there: replace it with your App's slug. Until you do, it matches no account, because GitHub logins cannot contain `_`.
   - The reusable workflows' "Enforce allowed-actors" step (`pr-review.yml`, `revise.yml`) checks the event sender. For the `ready_for_review`-triggered review the sender is the bot, so it would fail; but `allowed-actors` is also passed as `--feedback-authors`, so adding the bot there would make its text trusted review feedback. Prefer leaving `allowed-actors` human-only and having the caller's `review` job re-dispatch for bot-sent events, or accept that a revised PR needs a human to re-add the review trigger label.
5. Until steps 3–4 land, keep using `VANGUARD_PUSH_TOKEN`; the App variables are ignored when absent.

**App trust note.** The private key is more powerful than the PAT: it can mint tokens for **every** installation of the App with **all** of the App's granted permissions; the per-repo, per-permission scoping is applied by the CLI, not by GitHub. Hence a dedicated App, minimal permissions and minimal installations. The CLI reads the key once at start and removes it from its process environment, so the sandbox and the `docker`/`git`/`gh` children never inherit it; the key and every minted token are redacted from logs, comments and run records. Rotate the key from the App settings if it may have leaked.

### Public repositories: allow `pull_request_target` (one-time)

Since 2026-12-02 GitHub blocks `pull_request_target` in **public** repositories unless a repository (or org) Actions event policy allows it. Without one, every review, revise and lessons run ends in `startup_failure` ("GitHub restricts `pull_request_target` on public repositories by default") and labelling a PR does nothing visible. Private repositories are unaffected.

UI: Settings → Actions → Policies → New policy. Set the workflow paths to `taskcell-pr-review.yml`, `pr-review.yml`, `taskcell-revise.yml`, `revise.yml` and `taskcell-lessons.yml`, the allowed events to `pull_request_target`, `workflow_dispatch` and `workflow_call`, and the allowed actors to the maintainers plus the Taskcell App. CLI:

```bash
gh api -X POST repos/<owner>/<repo>/actions/policies \
  -f name='taskcell' \
  -f 'workflow_paths[]=taskcell-pr-review.yml' -f 'workflow_paths[]=pr-review.yml' \
  -f 'workflow_paths[]=taskcell-revise.yml' -f 'workflow_paths[]=revise.yml' \
  -f 'workflow_paths[]=taskcell-lessons.yml' \
  -f 'allowed_events[]=pull_request_target' -f 'allowed_events[]=workflow_dispatch' -f 'allowed_events[]=workflow_call' \
  -f 'allowed_actors[]=<maintainer-login>' -f 'allowed_actors[]=<taskcell-app>[bot]'
```

`taskcell doctor` reads `GET /repos/{owner}/{repo}/actions/policies` on a public repo and warns when no active policy allows `pull_request_target` for the review/revise workflows. A private repo, or a token that cannot read policies, is skipped with a note.

---

### Optional: `.taskcell/gate-config.json` — extra gate globs and rule files

Commit this file on your base branch (it is read from there, never from a PR). `extraGlobs` adds paths to the gate-config list whose changes are disclosed and flagged for the approver. `ruleFiles` is `"disclose"` (default) or `"drop"`: whether factory changes to `CLAUDE.md`, `AGENTS.md`, `CODEOWNERS`, `.claude/**`, `.cursor/**`, `.taskcell/{flows,approver.json,gate-config.json}` and `.husky/**` are kept and disclosed, or dropped from the commit with a note in the PR. `taskcell doctor` warns while `ruleFiles` is unset. Details: [skills.md](skills.md#gate-config-taskcellgate-configjson).

## 3. Validate, then use it

1. **Validate:** run **Taskcell Doctor** once. Green means secrets, labels, Docker, and the sandbox image are all in place.
2. **Create an issue:** New issue → the **Taskcell Task** template. Fill in real Acceptance Criteria (replace the placeholders).
3. **Label it:**
   - `ready for agent` — the task is precisely scoped (you wrote the criteria); Taskcell builds it directly.
   - `ready for spec` — a rough idea; Taskcell writes a Tech Spec first, then builds it.
4. Taskcell opens a **draft PR** and moves the issue through `taskcell:running` → `taskcell:needs-human-review`. Its title is prefixed with a Conventional-Commits type (`fix:` for an issue carrying a `bug` label, `feat:` otherwise, plus an optional scope) — if your repo runs [release-please](https://github.com/googleapis/release-please) with squash-merge set to **"Default to pull request title"**, that prefix is what lands in the squash commit release-please reads, so the PR's changes reach the changelog and version bump without a human retitling it by hand first.

---

## Choosing the models

Models are set once, in the `with:` block of your implement caller — globally for the repo, not per issue. Empty means the CLI default (all-Claude). Override with inputs:

| Stage | Input | Example |
|---|---|---|
| Plan (spec) | `spec-model` | `opus` |
| Implement + simplify | `provider` / `provider-model` | `claude` / `sonnet` |
| Review | `review-provider` (+ `review-model`) | `codex` / `gpt-6.2-sol` |
| Escalation | `escalate-model` | `claude-fable-5-1` (example; off unless set) |
| Revise (fixes after review) | `provider` / `provider-model` in the **revise** caller | `claude` / `claude-opus-5-5` (empty = the account's Claude Code default) |

To change which models run, edit the caller's `with:` block. A cross-provider reviewer (e.g. Codex) takes its own model names — never pass it an Anthropic model name. On a ChatGPT subscription only Codex-flavoured names work (e.g. `gpt-6.2-sol`); a bare `gpt-6` is rejected with a 400, and `gpt-6.2-sol` needs a Codex CLI that knows it (the sandbox pin is 0.169.0).

### Full: cross-provider on a Codex subscription

To run **Opus** spec / **Sonnet** impl / **Codex** review with Codex on a ChatGPT Plus/Pro subscription (no OpenAI API key):

1. Add the credential as a secret (it holds OAuth tokens from `codex login`, not an API key):
   ```bash
   gh secret set CODEX_AUTH_JSON --repo OWNER/REPO < ~/.codex/auth.json
   ```
2. In the implement caller, set the model inputs, map the secret, and **drop `llm-proxy`** when Codex is the only provider (the run refuses to start: the proxy needs a Claude, Z.ai or OpenRouter credential). Keep it when Codex is only the reviewer or the fallback: a ChatGPT sidecar then holds the real `auth.json` ([Host LLM proxy](security/boundaries.md#host-llm-proxy)). This path has no recorded live run yet:
   ```yaml
       uses: spietrza/taskcell/.github/workflows/implement.yml@v1
       with:
         allowed-actors: '["YOUR_LOGIN"]'
         provider: claude
         provider-model: sonnet
         spec-model: opus
         review-provider: codex
         review-model: gpt-6.2-sol
       secrets:
         CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
         CODEX_AUTH_JSON: ${{ secrets.CODEX_AUTH_JSON }}
   ```

The stored `CODEX_AUTH_JSON` is a snapshot; Codex refreshes the access token from the embedded refresh token each run, so the secret must carry a live refresh token. Re-run `gh secret set` if a run ever fails to authenticate. With `llm-proxy` on, the job summary says `The stored CODEX_AUTH_JSON secret is now stale` when a run rotated the token, and a dead token ends the run with `the ChatGPT sign-in was refused … Sign in again (codex login)`.

---

### Keeping a reserve of your plan (usage cap)

If the factory shares your Claude or ChatGPT subscription with your own work, cap it: `--usage-cap 80` (env `TASKCELL_USAGE_CAP_PCT=80`, or the hub's Settings **Usage cap %**) lets it spend up to 80% of the provider's window and leaves the last 20% to you. The factory stops *starting* tasks and stages at the cap (running stages finish), labels the task `taskcell:rate-limited` and `resume-rate-limited` retries it after the window resets. See [cli.md](cli.md#cost-and-limits). On GitHub Actions a revise run that cannot post its rate-limit comment, or cannot set the `taskcell:rate-limited` hold after posting it, re-applies `needs revision` with `TASKCELL_PUSH_TOKEN` (a label from `github.token` starts no workflow), at most three times an hour; the token's account must be in the revise caller's allowed actors. With no push token set, the label stays and the run log says to re-apply it by hand. The reusable workflows have no `usage-cap` input yet — Taskcell cannot edit `.github/workflows/**`, so add the input by hand (passing it as `--usage-cap` to the CLI call) or set `TASKCELL_USAGE_CAP_PCT` in the job env.

## One run, spec and build

`watch --once` does a spec pass then an implement pass in the same invocation. A `ready for spec` ticket is specced and built in one job: the spec pass generates the tech spec and advances the ticket to `ready for agent`, and the implement pass immediately picks it up without relying on GitHub's label index (which has eventual-consistency lag). A `ready for agent` ticket that was already labelled before the run is also picked up in the same pass.

## What an issue must contain (the triage contract)

This is the only hard requirement on issue content — independent of whether you use the template, your own, or none. Before spending model budget, the implement pass refuses an under-specified ticket. To pass, a `ready for agent` issue needs **one** of:

- a `## Acceptance Criteria` markdown heading (any level, emoji prefix is fine) followed by at least one **real** bullet (the template's example bullets do not count — replace them), **or**
- a Taskcell `<tech_spec>` comment, which the spec pass writes automatically for tickets you label `ready for spec`.

What does **not** pass: a plain `Acceptance criteria:` line with no `#` heading, or only the placeholder bullets. A ticket that meets neither condition is moved to `needs info` with a comment explaining what to add; fill it in and re-label.

So: do whatever you like for issue authoring (template, your own, freehand) — just make sure a `ready for agent` issue carries that heading + real bullets, or hand it to the spec pass with `ready for spec`.

**Trusted authors, and vouching by label.** An issue is built when its author is trusted (a repo member or a login in `--feedback-authors`). An outsider's issue is also built when a trusted user applied its latest `ready for agent` label: the maintainer's label vouches for the title and body **as of labelling time**. The labeller is read from the issue timeline, never from issue text, and a bot/App label never vouches. If the author edits the title or body at or after the label (including between the sweep and the run), the issue is not built and a log line says why; re-apply the label to vouch for the new text. In a vouched run the outsider's own comments get no issue-author trust, so comments from untrusted authors, the reporter included, stay out of the prompt. An outsider's issue labelled `ready for spec` stays skipped: vouching applies to the agent pass only. The `taskcell-implement.yml` issue-event gate should check the sender alone (drop the `issue.user.login` condition) so the label event reaches the watcher; the sweep enforces the author/labeller rule.

## Label reference: routing vs enrichment

| Label | Set by | Bot state | Meaning | Bot action | Auto-advance? |
|---|---|---|---|---|---|
| `ready for spec` | Human | `taskcell:speccing` | Ticket is ready to be specced | Generate tech spec, post `<tech_spec>` comment, advance to `ready for agent` | Yes → `ready for agent` |
| `ready for agent` | Human or spec pass | `taskcell:running` | Ticket is ready to implement | Implement and open a draft PR | Yes → `taskcell:needs-human-review` |
| `needs info` | **Taskcell triage** (`assessTaskReadiness`) | — | Ticket is too vague to proceed — **rejected/parked** | Post clarification comment, stop | No — human must add content |
| `needs research` | **Human** (manually) | `taskcell:researching` | Ticket is a valid idea needing **external context** before speccing | Run external research, post findings comment, **REST** | No — human sets `ready for spec` or `ready for agent` next |

The labels above go on **issues**. Two more go on a **pull request** and fire the `pull_request_target: labeled` workflows — these need the `taskcell-pr-review.yml` and `taskcell-revise.yml` callers added alongside the implement/doctor pair.

| Label | On | Set by | Bot state | Bot action |
|---|---|---|---|---|
| `ready for taskcell review` (old `ready for vanguard review` still accepted) | PR (trusted author's, non-draft) | Human | `taskcell:reviewing` → `taskcell:reviewed` | Adversarial **read-only** review — posts a comment, never edits code. Re-apply for a fresh pass. |
| `needs revision` | PR (trusted author's) | Human | `taskcell:revising` | Reads your review → pushes fix commits to the PR branch → un-drafts → back to `taskcell:needs-human-review`. Iterative: re-apply to loop. Needs `VANGUARD_PUSH_TOKEN` (section above) or the revised PR gets no CI. |

`ready for taskcell review` reviews *your* PR (read-only); `needs revision` has Taskcell *edit* a trusted author's draft per your review. Both gate on a trusted PR author **and** label-setter, same allowlist as the issue workflows.

### `needs research` vs `needs info`

These are orthogonal signals and must not be conflated:

- **`needs info`** is an automated *rejection* for under-specified tickets. Taskcell sets it when `assessTaskReadiness` fails (description too short, no acceptance criteria). The human must add content before the ticket can be picked up again.
- **`needs research`** is a human-initiated *enrichment* request for a well-formed ticket that would benefit from external context (prior art, standards, library docs). Taskcell does not apply the `needs_info` gate to the research pass — external research is valuable even for a one-line idea, and gating it would conflate the two signals.

The research pass is **iterative and resting**: each time a human re-applies `needs research`, Taskcell posts a new research comment that builds on prior findings (appends — never replaces). The issue rests with no routing label after each run; the human decides what comes next.

### Egress note for `needs research`

The research sandbox runs under the same egress allowlist as the spec and agent passes by default (`api.anthropic.com` + package registries — no general web). The `--web` CLI flag declares that the operator has widened egress to allow web search/fetch. Without `--web`, the agent conducts model-knowledge research and the comment header says so. To enable true web research, add the following hosts to a research-specific egress extension (do **not** widen `DEFAULT_EGRESS_ALLOWLIST` for the build passes):

- Common documentation hosts: `developer.mozilla.org`, `docs.github.com`, `pkg.go.dev`, `docs.rs`
- Standards bodies: `datatracker.ietf.org`, `www.w3.org`, `tc39.es`
- General search/fetch: your preferred search API endpoint

`research.yml` does not offer `--web` as an input: widening egress is a deliberate, per-host decision, not a toggle.

## Nightly factory retro (optional)

`taskcell retro --file` turns recurring factory failures (turn caps, reviews without a verdict, flipping verdicts) into one deduplicated `needs triage` issue per pattern; see [autonomous-loop.md](autonomous-loop.md#factory-retro). It needs `persist-metrics: true` in your implement caller (and the review caller, for the review patterns) so the `taskcell-metrics` branch is filled. It needs no secrets and makes no model call. Paste this into `.github/workflows/taskcell-retro.yml`:

```yaml
name: Taskcell retro
on:
  schedule:
    - cron: '17 3 * * *'
  workflow_dispatch:
    inputs:
      file:
        description: 'File or update the retro issues (otherwise print only)'
        type: boolean
        default: false

permissions: {}

concurrency:
  group: taskcell-retro
  cancel-in-progress: false

jobs:
  retro:
    if: github.event_name == 'schedule' || github.actor == 'YOUR_LOGIN'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
      issues: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
        with:
          repository: spietrza/taskcell
          ref: v1
          path: .taskcell-src
      - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1
        with:
          package_json_file: .taskcell-src/package.json
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v6
        with:
          node-version: 24
      - name: Build the CLI
        working-directory: .taskcell-src
        run: pnpm install --frozen-lockfile --ignore-scripts --ignore-workspace && pnpm build
      - name: Retro
        env:
          GH_TOKEN: ${{ github.token }}
          EVENT: ${{ github.event_name }}
          FILE: ${{ inputs.file }}
        run: |
          args=()
          if [ "$EVENT" = schedule ] || [ "$FILE" = true ]; then args+=(--file); fi
          node .taskcell-src/dist/cli/index.js retro --repo "$GITHUB_WORKSPACE" --github-repo "$GITHUB_REPOSITORY" --since 14d "${args[@]}"
```

Replace `YOUR_LOGIN` with the maintainer allowed to start a manual run. Your repo does not carry Taskcell, so the job checks it out beside your code (`.taskcell-src`) and builds it, as the reusable workflows do. The `concurrency` group keeps two runs of this workflow from filing at once (on one machine, `retro --file` also takes a per-repo lock). The checkout's `origin` must be the repo given to `--github-repo`. Create the `P1`, `P2` and `P3` labels first (the command stops rather than file an issue without its priority); `needs triage` is created for you. Closing a retro issue as "not planned" mutes that pattern.

## GitLab: the CI watch

On GitLab the scheduled review sweep from the CI template (`templates/gitlab/taskcell.yml`, hub "GitLab CI"; the job that runs `watch-mrs --once` in a pipeline with `TASKCELL_SWEEP=true`) is also the CI watch: after reviewing, it asks for a revision (`needs revision` plus a `## CI failed on <sha>` or `## Conflicts with <base> on <sha>` note) on factory MRs whose latest pipeline failed or that conflict with their target. Pass `--no-ci-watch` to turn it off and `--dry-run` to preview it. A revise job runs `taskcell revise-pr <iid> --gitlab-project "$CI_PROJECT_PATH" --feedback-authors "<login>"`; only the logins in `--feedback-authors` (and the CI watch's own notes) become change requests. See [cli.md](cli.md) ("CI watch") and [hub.md](hub.md#gitlab-ci). This repo's own `.gitlab-ci.yml` and `.gitlab/` are not touched.
