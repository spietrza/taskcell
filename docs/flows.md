# Flows: who may change `.taskcell/flows/**` and `ref` targets

A flow stage `ref = "scripts/x.ts#name"` is `import()`ed by `lowerFlow` (`src/flows/lower.ts`) into the
**controller** process, which holds the run's tokens (`CLAUDE_CODE_OAUTH_TOKEN`, `VANGUARD_PUSH_TOKEN`, the App key).
A ref target is therefore arbitrary code with controller privileges.

## Decision

Repo flows with code refs stay a feature, but the code is **human-applied only**:

- Flow HCL (`.taskcell/flows/*.hcl`) stays factory-writable; it is a rule file (disclosed, or dropped with
  `"ruleFiles": "drop"`). On its own it cannot execute anything: a `ref` needs a target module.
- Copy-back treats every JS/TS file (`.js .mjs .cjs .ts .mts .cts .jsx .tsx`) under `.taskcell/` / `.vanguard/`
  — everything a `ref` can reach, since refs are confined to `.taskcell/` by `resolveRef` — as CI config
  (`CI_CONFIG_RULE` in `src/sandbox/copy-back.ts`). Factory runs cannot land them; the drop is reported like a
  CI-config drop and a human applies the edit in a reviewed change.
- `workflowPaths()`, the approver and base-merge checks share that rule, so these paths are also held on an
  approved/merged diff.
- Running `--flow` on a hostile clone locally remains trusted-repo-only, like `app.json`'s `runCommand`.
