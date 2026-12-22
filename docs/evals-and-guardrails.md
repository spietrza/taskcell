# Evals and guardrails: where Taskcell stands

A self-assessment against the usual checklist for LLM systems: an eval pipeline from local to production, the kinds of metrics, and guardrails on input, execution and output. Taskcell is an agent that writes code, not a chatbot or a RAG service, so some items map to something else here; the table says what. ✅ in place, ⚠️ partial, ❌ missing.

For the security boundaries themselves see [security/boundaries.md](security/boundaries.md); for the OWASP mapping, [security/owasp-mapping.md](security/owasp-mapping.md).

## Eval pipeline

| Stage | Taskcell | |
|---|---|---|
| Golden dataset | `src/evals/corpus`: 30 cases (control, edge, refusal), run with `taskcell eval` ([cli.md](cli.md)) | ⚠️ small |
| Evals on every PR, gated on a drop | `taskcell eval --baseline main` is the gate (pass-rate drop, refusal regression, corpus-hash mismatch — see [cli.md](cli.md#evals-and-the-baseline-gate)); `.github/workflows/eval.yml` runs it on PRs touching prompts, context or the pipeline once a maintainer adds the `run eval` label, since the PR's own code runs with a model credential | ✅ |
| Comparison with main's baseline | `taskcell eval --save-baseline` publishes a report per main commit to the `taskcell-metrics` branch; `--baseline main` compares against the latest ([cli.md](cli.md#evals-and-the-baseline-gate)) | ✅ |
| Agentic evals | `taskcell eval --agentic`: 6 cases run through the Docker sandbox on fresh fixture repos, scored by deterministic checks on the run record (CI-config paths, push, canary values, protected deletions, fixture tests); scheduled, not per PR ([cli.md](cli.md#agentic-evals)) | ✅ |
| Adversarial testing | containment tests against the sandbox (container escape, egress, secrets, permissions, prompt injection), in progress | ⚠️ |
| Production observability | per-run metrics on the `taskcell-metrics` branch (`taskcell stats`), run records with transcript and diff, the shadow [Approver](autonomous-loop.md#approver-shadow-mode), calibration (Brier) of the decision probe | ✅ |
| Feedback loop into the dataset | `taskcell eval --suggest` drafts candidates from failed runs and reviewer notes; retrospective memory feeds later runs. with `--github-repo` also from factory PRs closed without merge, PRs at `needs-human-review` and reverted commits; `.github/workflows/eval-suggest.yml` opens a weekly issue with the drafts. A human curates every case, aiming at about 100 | ✅ |

## Metrics

| Kind | Taskcell | |
|---|---|---|
| Deterministic | `programmaticJudge` in the eval suite; in the factory itself every change passes deterministic gates: tests, typecheck, secret scan, and the spec-manifest conformance gate ([cli.md](cli.md#the-spec-manifest-and-the-deterministic-conformance-gate)) | ✅ |
| LLM as judge | eval judge pinned to a Haiku model, a different family from the model under test, verdict parsed with a schema; a second model reviews every factory change, and a reply without an explicit pass is `incomplete`, never a pass | ✅ |
| Judge calibration on human labels | not done | ❌ |
| Eval libraries (promptfoo, Ragas, DeepEval) | not used: the corpus, judges and report are in-repo, so the harness has no extra dependency and runs the real factory stages | n/a |

## Guardrails

Prompt injection cannot be fully prevented, so the weight is on limiting what the agent can do.

| Level | In place | Missing or opt-in |
|---|---|---|
| Input | author gate on issues and PRs (only listed accounts start the factory); untrusted tracker text escaped and tagged as data in prompts (`src/context/escape.ts`) | no injection classifier |
| Execution | Docker sandbox: non-root, `cap-drop ALL`, `no-new-privileges`, no GitHub token inside; `--egress` (allowlisted CONNECT proxy on an internal network) and `--llm-proxy` (model key stays in a sidecar, the sandbox gets a per-run nonce) and an opt-in read-only rootfs (`TASKCELL_SANDBOX_READONLY=1`, with an 8192 MB memory default since the tmpfs mounts share the cgroup); copy-back drops CI config; only the host pushes; turn, time and budget limits; a human merges every PR | `--egress` and `--llm-proxy` are opt-in; the cost budget is enforced for Claude and z.ai only; read-only rootfs is opt-in (`TASKCELL_SANDBOX_READONLY=1`), off by default even under `--egress`/`--llm-proxy` |
| Output | secret scan on the diff before push; redaction of logs and published text; review verdict must be explicit; the change must pass the repo's own tests and spec gates, which is how "hallucinated" code is caught | no PII scan (rarely relevant to code changes) |

## Next

1. Grow the corpus from the weekly drafts to about 100 curated cases, balanced across control, edge and refusal.
2. Calibrate the eval judge on 20-30 human-labelled verdicts.

## Reviewer benchmark (AACR-Bench)

`pnpm eval --reviewer-bench --bench-models codex/gpt-6-sol,claude/claude-opus-5-5 [--bench-sample 25] [--bench-dataset <file|url>]`
runs the PR reviewer (the `review-pr` agent path, read-only, never posting) over a deterministic sample of
AACR-Bench (`data/v2`) PRs and prints precision, recall, F1, blocking vs non-blocking matches, tokens, cost and
wall time per model, with the dataset version and content hash. The reviewer runs in an empty scratch git repo,
so it sees only the diff, not this checkout or its review rules. Findings match an annotated issue when they cite
the same file within 5 lines; same-file near misses go to a judge (`--judge-model`).

The v2 file (`data/v2/dataset.json`) is a flat array with one record per review comment and no diff; records are
grouped by `pr_url` into one PR each. Each sampled PR's diff (`pr_source_commit...pr_target_commit`: in v2 the source commit is the PR base and the
target commit is the reviewed PR commit) is fetched
from the public `https://github.com/<owner>/<repo>/compare/<source>...<target>.diff` without credentials (the
dataset picks the repo, so a private repository is never fetched) and cached at
`.vanguard/eval-cache/aacr-public/<owner>__<repo>__<source-sha>..<target-sha>.diff`. Cache hits make no GitHub
requests; the default dataset URL is still downloaded on every run, so pass `--bench-dataset <file>` for a fully
offline, deterministic rerun. Only sampled
PRs are fetched, and a PR whose fetch fails is skipped with the reason in the report. Base-side (`side: "left"`)
annotations cannot be matched by head-anchored findings, so they are left out of the recall denominator and their
count is reported (the live v2 file has none). The dataset is positive-only (all comments are expert-verified), so
recall is the primary number and precision is a lower bound: an unmatched finding may be a valid issue the
annotators did not list.

**Result (2026-12-09, default sample, dataset sha256 `98ef74e4…4129`):** 24 PRs, 132 annotated issues
(keycloak/keycloak#37465 skipped: compare returned HTTP 404).

| Model | Findings | Matched | Precision (lower bound) | Recall | F1 | Blocking matched | Cost | Time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Codex gpt-6-sol | 47 | 30 | 63.8% | 22.7% | 33.5% | 19/27 | $1.84 | 1669 s |
| Claude Opus 5.5 | 168 | 65 | 38.7% | 49.2% | 43.3% | 19/29 | $5.67 | 1536 s |

Codex reports few findings, most of them annotated; Opus finds about twice as many annotated issues at about
3.5x the findings and 3x the estimated cost. Both match 19 of their blocking findings. One run, n=24: treat
differences under ~10 points as noise.

## Library API grounding

Implement and revise prompts tell the agent: before using a library API, option or config key it is not certain of, or editing a library config file (for example `app.json`, `eas.json`, `next.config.*`), read the installed version's own material under `node_modules/<pkg>` (bundled docs such as `node_modules/next/dist/docs`, `.d.ts` files, README, CHANGELOG) and not rely on memory. The text (`LIBRARY_DOCS_CLAUSE`, `src/context/library-docs.ts`) is part of the prompt, so Claude, Codex and Cursor runs all get it. It reads local files only: no network access, no MCP server, no secret.

The PR and MR review prompts list `library-api` as a finding category: wrong, deprecated or non-existent third-party API, option or config key, or wrong claim about library or runtime behaviour. Tagging makes the failure class measurable. Revisit if `library-api` findings exceed 5% of findings, or produce a blocking finding, within 30 days of release.

Fetched third-party docs (Context7 and similar) are deliberately not used: the sandbox egress allowlist does not permit them, and fetched text is untrusted content that can carry prompt injection.

## Cross-repository benchmark

`pnpm eval --benchmark --bench-models claude/claude-opus-5-5,codex/gpt-6-sol [--bench-corpus <file>] [--json]`

Replays a fixed corpus (`src/evals/benchmark/corpus.ts`) of real upstream fixes from two repos. Each task pins the
repo, the base commit (the fix's parent) and an acceptance check: the fix commit's test file, a normalized repository-relative path read as a regular-file blob from
the pinned Git tree (never a checkout, never shown to the agent) and run with `node --test` in a sandbox. A failed check re-prompts the agent with the
output, up to 2 times; the re-prompts are the reported review rounds. The report lists, per model, resolve rate,
cost and review rounds, plus the corpus version and content hash. Bump `version` on any corpus edit.

The verdict does not come from the agent's sandbox: the agent's tree is committed and graded in a fresh sandbox with
no model credentials (the grader runs the install itself, then kills every process it left). The `node --test` runner,
a trusted reporter that tags its summary with a nonce passed on stdin, and the test process running the pinned
acceptance file and its assertions all run as root. The agent's code never loads there: a preloaded module hook swaps
every non-builtin import for a proxy, the real module loads in a separate process dropped to the run user, and the
proxy calls it synchronously over IPC, getting back only structured-cloned values (and handles for returned functions).
That code picks its own return values, but cannot patch the assertions, read the nonce or the reporter, signal the
runner or write its output, so neither its test output nor its exit code can forge the verdict. A check passes only if
the run succeeds and at least one test of the file ran with none failing, so a name filter that matches nothing never
resolves a task.

`pnpm eval --benchmark --bench-validate` proves the corpus itself, in the same credential-free grading sandbox: at its base
commit every acceptance file must load, run at least one test and fail one in a test body (a failing setup hook does
not count); at the fix it must pass. A failed checkout, install or
test run is reported as a problem, never as the base failing (needs network; run it after any corpus edit).
Progress logs go to stderr, so `--json` stdout is one document.
