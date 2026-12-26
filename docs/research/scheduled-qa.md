# Scheduled QA run that tests the product and files issues (epic #1909)

Status: **proposal**. Nothing here is implemented. Checked 2026-12-26.

**Recommendation.** A weekly `taskcell qa` run: one agent stage exercises the hub's demo web build and the landing page in the sandbox, and the host files at most 3 findings as `needs triage` issues. About **$1 per run** (estimate, not measured), capped at $3.

Not checked: the text of epic #1909 and its companion issues (no GitHub access from the research run). Reconcile the flow and stage names below with them.

## 1. What can a QA run exercise without new infrastructure?

Tried by hand in a factory run's sandbox, without model or GitHub credentials, after `pnpm install`, `pnpm build`, `pnpm build:ui`:

| Surface | How | Result | In v1 |
|---|---|---|---|
| Desktop app web build | `taskcell hub --demo --no-open`, open the printed URL in `/usr/bin/chromium` | Home renders, no console errors | yes |
| Landing page | `npm run check` in `landing/`, serve `landing/dist` from a small Node server | check passes; `/`, `/hosting/`, `/pl/` return 200 with no console errors or horizontal scroll at 390 px | yes |
| Hub HTTP API | same demo hub, `fetch` `/rpc/<cmd>` with `x-vanguard-hub-token` and an `Origin` header | 401 without the token, 200 with both | no |
| CLI on a fixture repo | `node dist/cli/index.js` in a fresh `git init` directory | `--help`, `run --help`, `stats`, `memory` work; `doctor`, `history`, `audit`, `skills` without arguments exit 1 with a usage message | no |

Limits:

- `--demo` answers from in-browser fixtures (`apps/desktop/src/dev/mockBackend.ts`). It tests the UI, not the hub backend. A real hub over a fixture repo was not tried.
- `pnpm test:e2e` in `apps/desktop` fails in the sandbox: Playwright looks for its own downloaded browser. A script must pass `executablePath: '/usr/bin/chromium'`, as `src/runners/ui-screens.ts` does.
- The sandbox image has no `curl`, `gh` or Docker. So anything that starts a sandbox (`run`, `watch`, `eval --agentic`) is out.
- Under `--egress`/`--llm-proxy`, `registry.npmjs.org` is allowlisted, so dependencies can be installed; other downloads (Playwright browsers) are not.
- A deployed build (the live taskcell.dev, a staging hub) needs widened egress and, for a hub, a credential. Out of scope.

## 2. How does it file findings safely?

**The agent never writes to GitHub.** It runs with `copyBack: false` and no GitHub token, like `taskcell research`, and returns findings as JSON. The host validates them and files them.

Finding fields: `surface` (`hub-web` | `landing`), `check` (one of the fixed values below), `location`, `title`, `steps`, `expected`, `actual`, `acceptanceCriteria` (at least one), `security` (boolean). Anything that does not match is dropped.

- `check` is one of `crash`, `console-error`, `broken-link`, `layout-overflow`, `missing-content`, `wrong-behavior`, `accessibility`.
- `location` is `<page>#<element>`, where `<element>` is a slug of the control or section at fault. For `landing`, `<page>` is the path without query string (`/pl/#pricing-table`). The hub routes by query (`?screen=…&section=…`, `apps/desktop/src/screenUrl.ts`) and every screen has path `/`, so for `hub-web`, `<page>` is `/<screen>`, plus `/<section>` when there is one (`/board#empty-state`). The demo hub URL carries its token in the fragment (`/#token=…`); the fragment of a URL is never copied. At most 120 characters of `a-z 0-9 / . _ - #`, so it cannot close the HTML comment that holds it.

Issue the host writes (title `QA: <title>`):

```markdown
<!-- taskcell-qa: <surface>/<check>/<location> -->

Found by the scheduled QA run at <commit sha>. Not verified by a human.

## Problem
<expected vs actual>

## Steps to reproduce
<steps>

## Acceptance criteria
- <criterion>
```

Rules, all enforced by the host:

- **Labels** are the constants `needs triage` and `qa`. Never `ready for agent`, `ready for spec` or `needs research`. Issues created with `GITHUB_TOKEN` also start no workflows.
- **Dedup.** The hidden `surface/check/location` marker is matched exactly against the run's own QA issues in all states: open skips, closed as "not planned" mutes, closed as completed allows a new issue. This follows `src/cli/retro-file.ts`. Each skipped or muted finding is logged with its marker key and the matched issue number, so a wrong match is visible (the key is validated first: fixed `surface` and `check` values, `location` in its format); a `security` finding is never logged this way. A model may still word `location` differently for the same bug, so the prompt also gets the titles of all open issues and of muted QA issues (as escaped, untrusted data) and is told not to repeat them. Muted titles accumulate, so only the 50 most recently closed go in, each cut to 120 characters.
- **Caps.** At most 3 new issues per run. When 10 QA issues are already open, the run exits before any model call.
- **Text is untrusted**, because a human may later promote it to an agent prompt. Bound each field's length, put steps and actual output in code fences, neutralise `@mentions` (`neutralizeMentions` in `src/context/escape.ts`) and HTML comments, and drop a finding that matches the secret patterns in `src/core/secret-scan.ts`.
- **Security findings are not filed.** The repo is public: a finding marked `security` is counted in the log without its content, before dedup. No failure path may print the agent's output either (below). The flag is the model's judgement, so this is not a guarantee. Triage should watch for it.
- **No agent output in the log, on success or failure.** The only exceptions: validated marker keys and matched issue numbers are logged (a marker's `location` is model-chosen, within its format); `--dry-run` prints the agent-written findings, so it is for local use only, never in CI; and the PR description of a change gets the dry run's cost, duration and finding count only. The Actions log is public, and `redactForPublish` masks credentials, not vulnerability details. Today these paths print it:
  - `src/agents/claude-stream.ts`, when the CLI exits without a result: `console.error` prints up to 20,000 characters of raw stdout and 5,000 of stderr.
  - The errors thrown there carry output tails (or, for a provider error, the reply text), and `src/cli/index.ts` prints the whole error, `cause` included (a stage timeout wraps the crash error as its `cause`).
  - A `JSON.parse` error message quotes the reply it failed on.
  - `runAgent` logs each agent turn when `TASKCELL_LOG_LEVEL=debug`.

  So the QA stage needs a new stage option, passed to the provider, that turns off the `console.error` dump in `claude-stream.ts` and the debug turn log. `taskcell qa` must also catch every error from the stage and the parser, print a fixed message for its class plus the CLI's exit code (when there is one), and exit non-zero. The classes are `StageTimeoutError`, `ProviderLimitError`, `AgentError` and parse failure; anything else gets a generic message.

## 3. How does it fit the epic?

The target is a `qa` flow chosen by the trigger, with two stages: `explore` (drive the surfaces, collect candidates) and `verify` (fresh session reproduces each candidate and drops those it cannot). Filing is a host step, not a stage.

What is missing today:

- Flow selection (`--flow`, `flow:<name>` label, `app.json`, built-in; see [flows.md](../flows.md)) happens for a run **of a task**. A QA run has no task.
- A normal run ends in a PR or a comment on its task. A QA run ends in new issues.

So v1 is a `taskcell qa` command shaped like `src/cli/research.ts`, with one `explore` stage. When the companion issues give flows a task-less trigger and stage prompts, the command's prompt moves into the `qa` flow and `verify` is added. The filer stays as it is. The human who adds the cron workflow is the trigger.

## 4. Cost per run and schedule

Estimate for one `claude-sonnet-5-6` stage of about 40 turns, at the rates in `src/core/openrouter-pricing.ts` ($2 input, $10 output, $0.10 cache read per million tokens). The token counts are **assumptions**; cache writes are assumed at 1.25 × the input rate.

| Part | Assumed tokens | Cost |
|---|---|---|
| Cache reads | 2.4 M | $0.24 |
| New input, written to cache | 200 k | $0.50 |
| Output | 30 k | $0.30 |
| **Total** | | **about $1.04** |

- Plausible range $0.50 to $3. The stage gets `maxBudgetUsd` 3 and `timeoutMs` 15 minutes. Without that timeout, the 30-minute default (`DEFAULT_TIMEOUT_MS`, `src/core/taskcell.ts`) equals the job timeout, which also covers install and build.
- Weekly: about $4.50 a month, $13 at the cap. On a subscription token it is plan usage, not a per-token charge.
- Actions time: assume 15 minutes per run (install, build, image, agent), job timeout 30. The stage timeout of 15 leaves the other 15 for setup and filing.
- Schedule: **Tuesdays 05:23 UTC**. Weekly matches how fast the two surfaces change and how fast 3 issues can be triaged; the odd minute avoids GitHub's busy slots; it stays clear of the Monday eval-suggest run.
- Before raising the frequency, look at the first 4 runs: real cost, and how many issues were accepted or closed as "not planned".

## Smallest first version

`taskcell qa`, two surfaces (hub demo web, landing), one `explore` stage, the filer, a weekly cron. No new infrastructure, no deployed environment, no flow changes. Built as the two issues below, in order.

A cheaper option is a fixed script with no model ($0 in tokens). It is not recommended: a fixed check is a test and belongs in CI, and it finds only what someone already thought of.

## Proposed issues

Not opened. A human opens them, **without** `ready for agent`.

### Issue 1: File QA findings as `needs triage` issues

Host-side filer only: it reads findings from JSON and writes issues as described in section 2.

## Acceptance criteria

- A module takes the findings JSON, a repo slug and `--max-new` (default 3) and creates issues in the format of section 2, including `## Acceptance criteria`.
- The module returns the titles of muted QA issues for the prompt of issue 2.
- The only labels applied are `needs triage` and `qa`; a test proves they share nothing with the routing labels.
- `check` is validated against the fixed list and `location` against its format (section 2); for `hub-web` it is built from screen and section.
- A finding whose `surface/check/location` marker is on an open or "not planned" QA issue is not filed, and is logged with that issue number (`security` findings excepted); one closed as completed can be filed again. Only issues authored by the run's own identity count.
- No more than `--max-new` issues per call, and none when 10 QA issues are open.
- Invalid findings and findings matching a secret pattern are dropped; `security` findings are not filed and their content is not logged.
- Tests use a fake `gh` runner and cover each rule, plus `@mention`, HTML comment and code-fence escaping.

### Issue 2: `taskcell qa` command that tests the hub demo and the landing page

Depends on issue 1.

## Acceptance criteria

- `taskcell qa --github-repo <owner/repo> --repo <path> [--llm-proxy] [--provider-model <m>] [--max-new <n>] [--dry-run]` runs one sandboxed `explore` stage with `copyBack: false`, a 40-turn cap, a $3 budget cap and `timeoutMs` of 15 minutes (well below the job's `timeout-minutes: 30`).
- The prompt names the two surfaces of section 1, how to start them and the Chromium path, passes open issue titles and muted QA issue titles (the 50 most recently closed, each cut to 120 characters) as escaped untrusted data, lists the allowed `check` values and the `location` format, and asks for findings as JSON.
- No agent transcript or unparseable reply is printed on any failure path, at any log level. This includes the crash path in `src/agents/claude-stream.ts` (CLI exits without a result: stdout/stderr tails and the thrown error), provider errors, stage timeouts and JSON parse errors (see section 2). Tests put a sentinel string in the agent output and prove it appears in no log line and no printed error.
- A failure prints a fixed message per error class (`StageTimeoutError`, `ProviderLimitError`, `AgentError`, parse failure) plus the exit code.
- The log holds no agent-written text except validated marker keys and issue numbers. `--dry-run` is for local use only.
- The sandbox gets no GitHub token; only the host calls `gh`, through the filer of issue 1.
- With 10 QA issues open, no model is called.
- `--dry-run` prints the issues it would file and writes nothing.
- A final reply that is not valid findings JSON makes the command exit non-zero.
- `docs/cli.md` documents the command. The cost, duration and finding count of one manual local `--dry-run`, and nothing else from it, are in the PR description.

## The cron workflow a human adds

Add as `.github/workflows/taskcell-qa.yml` **after both issues are merged** (`qa` does not exist before). It has not been run.

```yaml
name: Taskcell QA
# Weekly: test the hub demo and the landing page, file at most 3 `needs triage` issues (epic #1909).

on:
  schedule:
    - cron: '23 5 * * 2'
  workflow_dispatch:

permissions: {}

concurrency:
  group: taskcell-qa-${{ github.repository }}
  cancel-in-progress: false

jobs:
  qa:
    if: github.event_name == 'schedule' || contains(fromJSON('["spietrza","pawelkrystkiewicz"]'), github.actor)
    runs-on: ubuntu-latest
    timeout-minutes: 30 # keep well above the 15-minute stage timeout in `taskcell qa`
    permissions:
      contents: read
      issues: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
        with:
          persist-credentials: false
      - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v6
        with:
          node-version: 24
          cache: pnpm
      - run: pnpm install --frozen-lockfile --ignore-scripts
      - run: pnpm build
      - name: Build sandbox image
        env:
          GH_TOKEN: ${{ github.token }}
        run: docker/build.sh
      - name: Run QA
        env:
          GH_TOKEN: ${{ github.token }}
          CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
        run: >-
          node dist/cli/index.js qa --github-repo "$GITHUB_REPOSITORY" --repo "$GITHUB_WORKSPACE"
          --llm-proxy --provider-model claude-sonnet-5-6 --max-new 3
```

The `needs triage` and `qa` labels must exist; the filer of issue 1 should create them if missing, as `retro --file` does.
