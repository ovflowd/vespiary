# Git policy

Choose **Settings → Git policy** for defaults. In **Projects**, edit a project and set
its JSON overrides under **Git policy**. Omit a field to inherit it. Arrays replace
the default list. Use `{}` to restore inheritance. The MCP tool `git_overview`
returns the effective policy for each project. Admin clients can use `git_policy` to read or change it and `git_cleanup` to preview or confirm cleanup.

```sh
vespiary projects policy
vespiary projects policy demo
vespiary projects policy demo --set '{"delivery":"rules","rules":[{"path":".github/","action":"pull-request","human":true},{"label":"docs","action":"branch"}],"fallback":"pull-request"}'
```

With a project, `--set` replaces its policy overrides. Without one it patches the global
defaults. Review the [configuration reference](configuration.md#gitpolicy) before enabling
delivery. Policy never turns on branch pushing.

## Delivery

Before an automatic push or retry to a network remote, Vespiary needs a GitHub or GitLab
account for the project and a successful protection lookup. Existing branches must be
unprotected. For new branches it checks both GitHub rulesets and classic protection
patterns, or GitLab protected branch patterns. Incomplete lookups block the push.
Keep server-side protection enabled and disable bypass for the account.
Local repositories have no host API.

If stored project overrides are unreadable or invalid, Vespiary refuses new jobs, push
grants, delivery and cleanup for that project. Run `vespiary doctor` to identify it.

The default is `branch`. On the primary, `pull-request` opens a GitHub PR after an
executor push using the project's HTTPS account. Set `pullRequest.base` or the project
default branch. GitHub updates the PR when the same head is pushed. The job shows the
state recorded at delivery, refreshed every 30 minutes until closed. The template accepts `{why}` (job title), `{job}` (link
when a public URL exists), `{reviews}` and `{trailers}`. Vespiary scrubs credentials and neutralizes mentions in PR titles and bodies.
Labels, assignees and reviewer requests are opt-in. The account needs corresponding
permissions. GitHub applies its own CODEOWNERS and notification rules.

Rules run in order. All conditions on a rule must match. The first match wins, then
`fallback`. Conditions include `kind`, `label`, `target`, repository-relative `path`
prefix, `minFiles`, `minLines`, `requester` and `approved`. At publication approval is
false. Only the owner and CLI actor names count as owner. A human rule forces PR
delivery. Enforce mandatory reviews in GitHub branch protection. Comparisons with
300 or more files stop delivery because the host may truncate paths.

## Cleanup

Use **Clean up now** to preview saved settings. The CLI equivalent is
`vespiary projects policy demo --cleanup`. Inspect the names and commit IDs under
`remove`, then pass the returned digest to `vespiary projects policy demo --confirm DIGEST`.
The daemon rebuilds the plan and rejects changes. Each successful removal records
`git.branch.deleted`. A failure can leave part of the list deleted. Preview again.

Every 30 minutes the leader checks projects with recorded creations. Automatic deletion
requires a recent observation, an unchanged tip merged into the remote default branch,
and the same GitHub activity ID recorded at creation. A missing branch, a different
tip or a gap longer than `ownershipMaxAgeMinutes` (default 60) invalidates the receipt.
If continuity cannot be verified, **Clean up now** marks otherwise eligible branches
**ownership unverified**. Check these names before confirming the whole list.
Host-managed deletion takes precedence. Protected branches and queue bases stay. Older branches without creation evidence appear under
`keep`. Review these manually. Squashed, abandoned and other unmerged tips stay
even past the retention preference. Worktrees follow the existing janitor schedule.

## Hooks and landing

For example, set `prePush` to
`[{"command":["npm","test"],"cwd":".","timeoutSeconds":600,"failure":"block"}]`.
The isolated wrapper runs commands in order after the agent exits successfully,
before the executor commits remaining files and pushes. Output goes to job stderr.
Use `warn` to continue on failure. Repository hook mode invokes Git's pre-push hook
without a ref update stream. Manual retry pushes are blocked when hooks require a new isolated job.

[Protected landing remains disabled](merge-queue.md). Landing preferences, auto-merge,
retention expiry and pre/post-merge hooks are stored for planning. No integration worker
executes them. A queue delivery raises an alert. Use the host to approve and merge.
