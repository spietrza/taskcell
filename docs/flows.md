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
- Flow HCL (`.taskcell/flows/*.hcl`) stays factory-writable; it is a rule file (disclosed, or dropped with
  `"ruleFiles": "drop"`). On its own it cannot execute anything: a `ref` needs a target module.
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
