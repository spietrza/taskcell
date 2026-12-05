# Onboarding: Jira Cloud

Taskcell's Jira support targets Jira Cloud (REST API v3, email + API token). Data Center / Server is not supported; OAuth 2.0 (3LO) is a follow-up.

## Use it

```bash
taskcell run --jira ENG-7
taskcell watch --source jira --label "ready for agent"            # trigger by label
taskcell watch --source jira --trigger-state-name "Ready for Agent" # or by status
taskcell watch --source jira --spec-label "ready for spec" --agent-label "ready for agent"   # loop v1
taskcell doctor --source jira --label "ready for agent" --trigger-state-name Ready
```

Jira labels cannot contain spaces, so `ready for agent` is stored as `ready-for-agent`. Set `JIRA_PROJECT` to scope the poll and the doctor checks to a project.

The review surface is chosen by the repo's `origin` as for Linear (a PR, or an MR on gitlab.com / `GITLAB_HOST`), and the link is commented on the Jira issue.

The hub board lists Jira tasks (choose **Jira** as the task source in Settings), with their "is blocked by" dependencies and an "Open in Jira" link; `JIRA_PROJECT` scopes it as it scopes `watch`.

## Credentials

Create an API token at <https://id.atlassian.com/manage-profile/security/api-tokens>, then set on the host (never in the sandbox):

```bash
export JIRA_SITE_URL=https://acme.atlassian.net
export JIRA_EMAIL=bot@acme.com
export JIRA_API_TOKEN=...
export JIRA_PROJECT=ENG   # optional: doctor checks project access
```

`JIRA_API_TOKEN` is in the outgoing secret scan, so a diff or comment containing it is blocked or redacted.

## Check it

```bash
taskcell doctor --setup --source jira
```

`doctor --source jira` (and `--setup`) checks the site URL (https), the credentials, project access, the trigger label (`--label` / `--spec-label`), the trigger status (`--trigger-state-name`) and that the transition targets (`--claimed-state` default In Progress, `--review-state` default In Review, `--needs-info-state`) are statuses of the project's workflow.

## Comment trust

Jira has no author-association model. As on GitLab, comments count as instructions only from the issue reporter, accounts listed in `--feedback-authors` (by Jira account id), and Taskcell's own account (the token's user). Unlike GitLab, an outsider's comment is ignored even when `--feedback-authors` is unset. Deterministic triage and prompt escaping apply unchanged.

## Transitions

Claim (`In Progress`), review (`In Review`), needs-info and Done state changes are workflow transitions, matched by transition name or target status name. Each poll, `watch` moves an issue in the review status to `Done` once the PR/MR Taskcell linked on it is merged. When the project's workflow does not allow the move, the error lists the transitions it does offer.
