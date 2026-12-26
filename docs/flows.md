# Flows: who may change `.taskcell/flows/**` and `ref` targets

A flow stage `ref = "scripts/x.ts#name"` is `import()`ed by `lowerFlow` (`src/flows/lower.ts`) into the
**controller** process, which holds the run's tokens (`CLAUDE_CODE_OAUTH_TOKEN`, `VANGUARD_PUSH_TOKEN`, the App key).
A ref target is therefore arbitrary code with controller privileges.

## Decision

Repo flows with code refs stay a feature, but **off by default**, and the code is **human-applied only**:

- `lowerFlow` refuses any stage with a `ref` unless the operator enabled refs for the run, outside the repository:
  the CLI flag `--allow-flow-refs` (`run` / `watch`) or the hub run option `allowFlowRefs` (a `createRun` param).
  The switch is never read from a file in the repository, so without the operator's opt-in no repository code
  loads in the controller, whatever its import syntax.
- With refs enabled, **everything the ref module imports runs with the controller's tokens**: the ref and its whole
  transitive import graph (including `src/**` and `node_modules`) are the operator's stated trust decision. Taskcell
  does not scan or confine the imports; enable refs only for a repository whose code you trust.
- Flow HCL (`.taskcell/flows/**`, legacy `.vanguard/flows/**`) is **human-changed only**: copy-back holds it like CI
  config (same `CI_CONFIG_RULE`), so a factory run cannot rewrite the flow that governs later runs. The drop is
  reported in the PR body. The desktop editor writes the file; a human commits it in a reviewed PR.
- Copy-back treats every JS/TS file (`.js .mjs .cjs .ts .mts .cts .jsx .tsx`) under `.taskcell/` / `.vanguard/`
  — everything a `ref` can reach, since refs are confined to `.taskcell/` by `resolveRef` — as CI config
  (`CI_CONFIG_RULE` in `src/sandbox/copy-back.ts`). Factory runs cannot land them; the drop is reported like a
  CI-config drop and a human applies the edit in a reviewed change.
- A symlink at or under `.taskcell/` / `.vanguard/` (e.g. `.taskcell/scripts -> ../src`) is held the same way:
  it could point a ref at factory-writable code. `resolveRef` also refuses a module reached through any symlink
  below the state dir (`assertStatePath`), so a checkout that already has one cannot be used either.
- `workflowPaths()`, the approver and base-merge checks share that rule, so these paths are also held on an
  approved/merged diff.
- Running `--flow` on a hostile clone locally remains trusted-repo-only, like `app.json`'s `runCommand`.

## Human gates

A stage can carry one `gate` block:

```hcl
stage {
  name = "planner"
  gate {
    approve = true                      # or: ask_when = "the goal is unclear"
  }
}
```

- `approve`: the run always stops after the stage. A reply of `approve` (also `lgtm`, `ok`, `yes`, `ship it`,
  `go ahead`, `looks good`) continues at the next stage. Any other reply is feedback and runs the gated stage again.
- `ask_when`: the agent may stop with a question when the condition holds. The answered run runs that stage again
  (it stopped before doing its work); the stages before it are not repeated.
  If the run ends before an `approve` stage (a red check, a spent budget), it stops there too and delivers nothing;
  the answer continues from the first stage that never ran. On a flow with `next` blocks, a stage without a record may
  have been jumped over, so it continues after the last stage that ran (never past the `approve` stage).
- A GitHub Projects item stays in the claimed status while it waits: move it back to the trigger status with the answer.
- A stopped run delivers nothing and keeps no sandbox. It records its stage outputs and file changes: on GitHub in an
  issue comment (and the issue gets `needs info`, or the watch's `--needs-info-label`), for a hub-board card in `.taskcell/gates/` on the hub's machine.
  Answer in the hub's needs-you list, or comment on the issue and apply `ready for agent`. Only replies from people
  with write access count (the rule PR comments use); without one, the run does not resume.
- If the task's title or body changed since the gate, or the recorded changes no longer apply, the run starts from the
  first stage and says so.
- A hub-board gate file that is damaged (cut short, or not a gate record) fails the run and the card shows why; it is not
  taken as "no gate", which would drop the answers. A restored copy resumes the run only if the card has not changed since
  the gate and no run has started on the card since; otherwise delete the file to start from the first stage. The warning
  is logged once per file, until the file is next written or read cleanly.
- An `approve` gate is never dropped with its stage: `--no-simplify` on a gated simplifier, or an issue without a trusted
  spec on a gated conformance stage, fails the run. The cheap review tier keeps a gated conformance stage.
- Gates work for GitHub issues and hub-board tasks, not with `--commit-author`. A gated stage cannot be in a loop,
  and an `approve` gate cannot come after a loop's first stage: a later round could change the approved code.
- The record must fit in one issue comment (65536 characters); a run whose changes are too large to store fails.

## Branching: `next`

A stage can list the stages the agent may go to when it finishes:

```hcl
stage {
  name = "planner"
  next {
    to   = "implementer"
    when = "the task is clear"
  }
  next {
    to   = "end"
    when = "the task is a duplicate"
  }
}
```

- At the end of the stage the agent names one target and a one-line reason. A missing or undeclared target, or a
  missing reason, fails the run. The implementer is first asked once more, in the same session, for the choice only (not
  when it stopped to ask at an `ask_when` gate, has no session to resume, or its budget is spent). Without `next`, the
  run goes to the following stage.
- `end` is reserved: the run finishes without a PR and posts the reason on the task (not with `--commit-author`).
- A target is declared after its stage; stages repeat only through a `loop` block. Every stage must be reachable.
- A target cannot skip a `reviewer`, `conformance`, loop or `approve`-gated stage. The verify gate and secret scan run
  on every path to a PR. A loop stage cannot have `next`.
- The run summary lists the path taken and each choice's reason.

## Picking the repository's default flow

Set `flow` in `.taskcell/app.json` to a built-in name or a committed `.taskcell/flows/<name>.hcl`, and commit both
through a reviewed PR. The target file of every `ref` stage must be committed too. `.taskcell/*` is usually git-ignored, so
add negations (one for each `ref` target under `.taskcell/`, here `.taskcell/stage.ts`):

```gitignore
.taskcell/*
!.taskcell/app.json
!.taskcell/flows/
!.taskcell/stage.ts
```

The GitHub watcher (`watch --source github`, which the Actions factory runs) picks each implement run's flow in this
order, and the run summary names which one applied:

1. **input**: the `flow` workflow input (`--flow` / `--plan`);
2. **label**: the issue's [`flow:<name>` label](#picking-one-issues-flow-the-flowname-label);
3. **app.json**: `flow` in `app.json` as committed on the default branch;
4. **built-in**: the standard flow.

A default branch or `app.json` that cannot be read fails the run rather than falling back. A repo flow's file in
the worker's checkout must match the default branch's, else the run fails: update the checkout. A flow with a `ref`
stage also needs its target file to match; modules the target imports are not checked. A repo flow picked by a
`flow:` label gets the same check. The default is
looked up once per run. A factory edit to `app.json` is disclosed and escalated like other rule files.

## Picking one issue's flow: the `flow:<name>` label

Label a GitHub issue `flow:<name>` (e.g. `flow:plan`) to pick the flow of its implement run: a built-in one or a repo
`.taskcell/flows/<name>.hcl` flow. The `flow` workflow input (`--flow` / `--plan`) beats the label, and the label beats the
repository default. The run summary names the flow as `(from label)`.

A `flow:` label counts only when the latest application of it was by a person with write access to the repository (or a
`--feedback-authors` user), because it can replace a default flow that has a human gate. Any other `flow:` label,
including one added by a bot or an issue template, is ignored: the run shows a warning and comments on the issue with the
label and the flow used instead (no comment with `--commit-author`).

A name no flow declares, or two different `flow:` labels, stops the run before any model call: one comment on the issue
lists the available flows and the issue gets `needs info` (the watch's `--needs-info-label`). Fix the label and apply
`ready for agent` again.

The label works for GitHub issues (including GitHub Projects items). A hub-board card has no labels: choose its flow with
**Run with flow…** ([hub.md](hub.md)). GitLab, Linear and Jira ignore the label and keep the repository default.

## Per-stage prompt and skills

A stage can carry its own instructions and skills:

```hcl
stage {
  name   = "reviewer"
  prompt = "Focus on security: authorization checks, injection and secret handling."
  skills = ["security-review"]
}
```

- `prompt` is added to that stage's prompt only, escaped, inside `<stage_instructions>`. It is never expanded as a
  template. At most 4096 bytes. In a quoted HCL string, `${` and `%{` are template syntax and cannot be saved.
- `skills` are ids from the run's skill registry (`--skills` / `SKILLS_DIR` plus `.github/vanguard-skills/`); only that
  stage is told to load and follow them. At most 20. Installed skills stay discoverable by every stage, including a stage
  pinned to another provider (`provider` or a flow pool): they are installed for that provider too.
- An unknown id is an error naming it: in the flow list and on save (against the hub's `SKILLS_DIR`), and at run start
  (against the run's registry), before any model call.
