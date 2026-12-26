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

## Picking the repository's default flow

Set `flow` in `.taskcell/app.json` to a built-in name or a committed `.taskcell/flows/<name>.hcl`, and commit both
through a reviewed PR. `.taskcell/*` is usually git-ignored, so add negations:

```gitignore
.taskcell/*
!.taskcell/app.json
!.taskcell/flows/
```

The GitHub watcher (`watch --source github`, which the Actions factory runs) picks each implement run's flow in this
order, and the run summary names which one applied:

1. **input**: the `flow` workflow input (`--flow` / `--plan`);
2. **app.json**: `flow` in `app.json` as committed on the default branch;
3. **built-in**: the standard flow.

A default branch or `app.json` that cannot be read fails the run rather than falling back. A repo flow's file in
the worker's checkout must match the default branch's, else the run fails: update the checkout. A flow with a `ref`
stage also needs its target file to match; modules the target imports are not checked. The default is
looked up once per run. A factory edit to `app.json` is disclosed and escalated like other rule files.
