# Environment variables: old and new names

Taskcell was called Vanguard. Every `VANGUARD_*` variable now has a `TASKCELL_*` name; the old name is still read as a fallback, and the new name wins when both are set. An empty `TASKCELL_*` value counts as unset, so it does not switch a setting off while the `VANGUARD_*` name still holds a value: clear both, or set the new name to the off value the setting documents. An install that sets only the old names keeps working unchanged. Rename them when convenient.

| Old name (still works) | New name |
| --- | --- |
| `VANGUARD_APPROVER_AUDIT_SEED` | `TASKCELL_APPROVER_AUDIT_SEED` |
| `VANGUARD_APPROVER_STOP` | `TASKCELL_APPROVER_STOP` |
| `VANGUARD_CHAT_ALLOWED_ORIGINS` | `TASKCELL_CHAT_ALLOWED_ORIGINS` |
| `VANGUARD_CLI_VERSION_CHECK` | `TASKCELL_CLI_VERSION_CHECK` |
| `VANGUARD_DECISION_MODEL` | `TASKCELL_DECISION_MODEL` |
| `VANGUARD_DECISION_PROBE` | `TASKCELL_DECISION_PROBE` |
| `VANGUARD_DECISION_TOKEN` | `TASKCELL_DECISION_TOKEN` |
| `VANGUARD_DECISION_URL` | `TASKCELL_DECISION_URL` |
| `VANGUARD_HUB_ADMIN_GITHUB_LOGINS` | `TASKCELL_HUB_ADMIN_GITHUB_LOGINS` |
| `VANGUARD_HUB_ALLOWED_HOSTS` | `TASKCELL_HUB_ALLOWED_HOSTS` |
| `VANGUARD_HUB_ALLOW_ADD` | `TASKCELL_HUB_ALLOW_ADD` |
| `VANGUARD_HUB_ALLOW_FLEET` | `TASKCELL_HUB_ALLOW_FLEET` |
| `VANGUARD_HUB_AUTH_GITHUB_CLIENT_ID` | `TASKCELL_HUB_AUTH_GITHUB_CLIENT_ID` |
| `VANGUARD_HUB_AUTH_GITHUB_CLIENT_SECRET` | `TASKCELL_HUB_AUTH_GITHUB_CLIENT_SECRET` |
| `VANGUARD_HUB_AUTH_GITLAB_CLIENT_ID` | `TASKCELL_HUB_AUTH_GITLAB_CLIENT_ID` |
| `VANGUARD_HUB_AUTH_GITLAB_CLIENT_SECRET` | `TASKCELL_HUB_AUTH_GITLAB_CLIENT_SECRET` |
| `VANGUARD_HUB_AUTH_GITLAB_ISSUER` | `TASKCELL_HUB_AUTH_GITLAB_ISSUER` |
| `VANGUARD_HUB_AUTH_GOOGLE_CLIENT_ID` | `TASKCELL_HUB_AUTH_GOOGLE_CLIENT_ID` |
| `VANGUARD_HUB_AUTH_GOOGLE_CLIENT_SECRET` | `TASKCELL_HUB_AUTH_GOOGLE_CLIENT_SECRET` |
| `VANGUARD_HUB_AUTH_SECRET` | `TASKCELL_HUB_AUTH_SECRET` |
| `VANGUARD_HUB_BROWSE_ANYWHERE` | `TASKCELL_HUB_BROWSE_ANYWHERE` |
| `VANGUARD_HUB_BROWSE_ROOT` | `TASKCELL_HUB_BROWSE_ROOT` |
| `VANGUARD_HUB_CLONE_HOSTS` | `TASKCELL_HUB_CLONE_HOSTS` |
| `VANGUARD_HUB_CONFIG_DIR` | `TASKCELL_HUB_CONFIG_DIR` |
| `VANGUARD_HUB_EXIT_ON_STDIN_EOF` | `TASKCELL_HUB_EXIT_ON_STDIN_EOF` |
| `VANGUARD_HUB_HOST` | `TASKCELL_HUB_HOST` |
| `VANGUARD_HUB_MAX_QUEUE` | `TASKCELL_HUB_MAX_QUEUE` |
| `VANGUARD_HUB_PORT` | `TASKCELL_HUB_PORT` |
| `VANGUARD_HUB_PUBLIC_URL` | `TASKCELL_HUB_PUBLIC_URL` |
| `VANGUARD_HUB_SECRET` | `TASKCELL_HUB_SECRET` |
| `VANGUARD_HUB_SERVER_MODE` | `TASKCELL_HUB_SERVER_MODE` |
| `VANGUARD_HUB_SIGNUP_ALLOW` | `TASKCELL_HUB_SIGNUP_ALLOW` |
| `VANGUARD_HUB_TOKEN_FILE` | `TASKCELL_HUB_TOKEN_FILE` |
| `VANGUARD_HUB_TRUST_PROXY` | `TASKCELL_HUB_TRUST_PROXY` |
| `VANGUARD_HUB_UI_DIR` | `TASKCELL_HUB_UI_DIR` |
| `VANGUARD_HUB_WATCH_INTERVAL_MS` | `TASKCELL_HUB_WATCH_INTERVAL_MS` |
| `VANGUARD_HUB_WATCH_POLL` | `TASKCELL_HUB_WATCH_POLL` |
| `VANGUARD_LOG_LEVEL` | `TASKCELL_LOG_LEVEL` |
| `VANGUARD_MAX_SANDBOXES` | `TASKCELL_MAX_SANDBOXES` |
| `VANGUARD_OPENAI_BASE_URL` | `TASKCELL_OPENAI_BASE_URL` |
| `VANGUARD_OTEL` | `TASKCELL_OTEL` |
| `VANGUARD_OTLP_ENDPOINT` | `TASKCELL_OTLP_ENDPOINT` |
| `VANGUARD_OTLP_HEADERS` | `TASKCELL_OTLP_HEADERS` |
| `VANGUARD_OVERLAP_HOLD_HOURS` | `TASKCELL_OVERLAP_HOLD_HOURS` |
| `VANGUARD_OWNER_LABEL` | `TASKCELL_OWNER_LABEL` |
| `VANGUARD_PNPM_STORE` | `TASKCELL_PNPM_STORE` |
| `VANGUARD_PNPM_STORE_DIR` | `TASKCELL_PNPM_STORE_DIR` |
| `VANGUARD_PUSH_TOKEN` | `TASKCELL_PUSH_TOKEN` |
| `VANGUARD_SANDBOX_CAP_ADD` | `TASKCELL_SANDBOX_CAP_ADD` |
| `VANGUARD_SANDBOX_CAP_DROP` | `TASKCELL_SANDBOX_CAP_DROP` |
| `VANGUARD_SANDBOX_CPUS` | `TASKCELL_SANDBOX_CPUS` |
| `VANGUARD_SANDBOX_IMAGE` | `TASKCELL_SANDBOX_IMAGE` |
| `VANGUARD_SANDBOX_INIT` | `TASKCELL_SANDBOX_INIT` |
| `VANGUARD_SANDBOX_MEMORY_MB` | `TASKCELL_SANDBOX_MEMORY_MB` |
| `VANGUARD_SANDBOX_NO_NEW_PRIVILEGES` | `TASKCELL_SANDBOX_NO_NEW_PRIVILEGES` |
| `VANGUARD_SANDBOX_PIDS` | `TASKCELL_SANDBOX_PIDS` |
| `VANGUARD_SANDBOX_READONLY` | `TASKCELL_SANDBOX_READONLY` |
| `VANGUARD_SIDECAR` | `TASKCELL_SIDECAR` |
| `VANGUARD_SIDECAR_MEMORY_MB` | `TASKCELL_SIDECAR_MEMORY_MB` |
| `VANGUARD_SKIP_IMAGE_CHECK` | `TASKCELL_SKIP_IMAGE_CHECK` |
| `VANGUARD_USAGE_CAP_PCT` | `TASKCELL_USAGE_CAP_PCT` |
| `VANGUARD_VERIFY_CMD` | `TASKCELL_VERIFY_CMD` |
| `VANGUARD_VISUAL_PROOF_CMD` | `TASKCELL_VISUAL_PROOF_CMD` |

## Notes

- **Secret names.** The repository secret is still called `VANGUARD_PUSH_TOKEN`: the published `@v1` workflows declare it by that name, and renaming a secret or workflow input would break existing callers. The CLI reads `TASKCELL_PUSH_TOKEN` first, then the `VANGUARD_PUSH_TOKEN` the workflows export.
- **Branches.** New factory branches are named `chore/taskcell-…`. Branches and open PRs on the old `chore/vanguard-…` prefix are still recognised by revise, review, overlap, the approver, `gc`, `--reuse` and the linked-issue lookup. A caller workflow whose own gate matches `chore/vanguard-` only must also accept `chore/taskcell-`.
- **Metrics branch.** `taskcell-metrics` is the default; an existing `vanguard-metrics` branch is still read.
- **Labels and `.vanguard/`.** `vanguard:*` labels and a `.vanguard/` directory keep working; see [cli.md](cli.md).

## Base-CI skip: `TASKCELL_BASE_CI_CHECKS`

Before running the baseline itself, a run asks the forge whether CI on the base commit is already green and skips the baseline if so. On GitHub, by default every check run on the commit except those of Taskcell's own workflows must be completed and `success`/`skipped`/`neutral`. Non-CI check runs (CodeQL, Scorecard, labelers) count as real CI there, so a slow or failing one keeps the skip from firing.

Set `TASKCELL_BASE_CI_CHECKS` to a comma-separated list of check-run names (e.g. `test,lint`) to make exactly those checks decide: each must be present, and every run with that name must be green. **Set it whenever non-CI checks run on the default branch.** GitLab ignores it: the newest pipeline for the SHA that is not Taskcell's own (marked by the `TASKCELL_SWEEP`/`TASKCELL_DOCTOR` variables or, for a scheduled sweep, whose schedule variables the API does not return, by its `taskcell-*` jobs) decides, over up to 500 pipelines. Forge calls are bounded by a 30 s timeout, after which the child `gh`/`glab` process is killed and the baseline runs.
