# Git policy

Choose **Settings → Git policy** for defaults. In **Projects**, edit a project and change
settings under **Git policy**, or use **Edit as JSON** there. A setting you don't change follows
the defaults, and a changed one is marked and can be reset. A switch keeps what you set, also
when the default changes later. The pin beside it keeps the value it has now. Arrays replace the
default list. Use `{}` to restore all defaults. The MCP tool `git_overview`
returns the effective policy for each project. Admin clients can use `git_policy` to read or change it and `git_cleanup` to preview or confirm cleanup.

```sh
vespiary projects policy
vespiary projects policy demo
vespiary projects policy demo --set '{"delivery":"rules","rules":[{"path":".github/","action":"pull-request","human":true},{"label":"docs","action":"branch"}],"fallback":"pull-request"}'
```

With a project, `--set` replaces its policy overrides. Without one it patches the global
defaults. Review the [configuration reference](configuration.md#gitpolicy) before enabling
delivery. Policy never turns on branch pushing.

## Job branch names

By default, leave out `--branch` for `vespiary/<job-id>`. To publish names such as
`feat/ui-tabs`, an admin can edit **Job branch patterns** in **Projects** or run
`vespiary projects set demo jobBranchPatterns 'feat/ui-*,fix/api-*'`. Configure the default
branch first. This setting leaves the project's push switch and delivery policy alone.

In a project configuration, set `providerOverrides.jobBranchPatterns` to an array of up to
256 names or prefixes. Matching is case-sensitive. A single final `*` after a nonempty prefix
matches any suffix, including slashes. Use letters and digits from ASCII, underscores, dots,
hyphens and slashes, up to 200 characters. Git branch rules still apply. The names
`vespiary`, `vespiary/*` and `vespiary-*` stay reserved. An empty list turns custom pushes off.

Anyone who can queue writable work can now choose matching names. A new branch may start CI
or a deployment that trusts its name. Use narrow prefixes, protect deployment branches on
the host and check [executor protections](security.md#git-policy). Custom branches stay out
of automatic cleanup. Only the job that created a custom branch can move it, so a later fix of
its work publishes to `vespiary/<fix-job-id>-r1`. The orchestrator can see each project's list with `list_projects`.

## Delivery

A node with the store checks [commit addresses](security.md#peoples-own-git-accounts) before it
pushes a job branch, so that no job uses the name of a person who connected a Git account. A
satellite does not. A refused commit stays saved, and the reason says how to go on. **Push** and
automatic retries check it again, and so does a follow-up for earlier commits the host lacks.
Merging a branch that is on the host keeps its authors.

Before an automatic push or retry to a network remote, Vespiary needs a GitHub or GitLab
account for the project and a successful protection lookup. Existing branches must be
unprotected. For new branches it checks both GitHub rulesets and classic protection
patterns, or GitLab protected branch patterns. Incomplete lookups block the push.
Keep server-side protection enabled and disable bypass for the account.
Local repositories have no host API.

If stored project overrides are unreadable or invalid, Vespiary refuses new jobs, push
grants, delivery and cleanup for that project. Run `vespiary doctor` to identify it.

The default is `branch`. On the primary, `pull-request` opens a pull request on GitHub or
Gitea, or a merge request on GitLab, after an executor push using the project's HTTPS account
([what each host supports](git-hosts.md#delivery-and-ci)). Set `pullRequest.base` or the project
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

Every 30 minutes the leader deletes job branches whose work is on their target branch, in GitHub
projects with branch pushes enabled. The target is the branch the job started from, such as
`release/1.x` for a backport, or else the default branch. A branch stays for
`gitPolicy.retentionDays` (2 by default, 0 keeps every branch), counted from its landing in the merge
queue or, if the work got there any other way, from when cleanup first found it on its target. A
later change to the job starts the count again. Set `gitPolicy.deleteMerged` to false to turn cleanup
off. It needs Contents write and Pull requests read access, and does nothing while GitHub deletes
head branches itself.

A branch counts as landed in one of these cases:

- Its commit is in the history of its target.
- The merge queue landed this job on its target, alone or in a batch, and the commit that landed is
  still in the history of that branch. The same commit in another job proves nothing. Work whose
  failing checks the queue repaired lands with the repair, and earlier rounds of the same review
  land with the last one.
- Merging it into its target would change nothing. This covers a pull request or a
  commit of your own that holds the complete change.

Everything else stays as **not on the target**, also after a cancelled or failed job or while the
target branch is missing. If you land several jobs in one commit and the target changed the same
lines, Git cannot show that the work is there. Delete such branches yourself.

A landed branch also stays while something needs it: an unfinished job that uses it, an open
review, an entry in the merge queue, an open pull request, a pending approval or a branch
rule. Only the names `vespiary/<job-id>` and, for a fix that got a branch of its own,
`vespiary/<job-id>-r1` qualify, and only while the branch points to the commit which that job
recorded. The branches of **Queue fix** have the name of the original job, so they stay.

Use **Preview cleanup** in the project Git policy or run
`vespiary projects policy demo --cleanup`. Inspect the names and commit IDs under
`remove`. The `groups` field lists counts and names by reason for deletion and retention.
Confirm the batch with `vespiary projects policy demo --confirm DIGEST`.
The daemon rebuilds the preview, checks everything again and deletes a branch only if it
still points to the listed commit. Each removal records `git.branch.deleted`.

Each sweep removes up to 20 branches. Cleanup observes GitHub account cooldowns. After three
consecutive errors it pauses that project and sends one alert. Correct the problem and
confirm a fresh preview to resume. If there is nothing to delete, the dashboard offers
**Resume automatic cleanup** if it is paused, and **Close** dismisses the preview.

Before deletion the daemon keeps a copy of each branch in the `branch-archive` directory of
its node. For 30 days, use **Restore branches** in the preview or run
`vespiary projects policy demo --restore vespiary/JOB_ID` on the same primary. Restoring
never overwrites an existing branch and starts the retention again. Use **Filter branches**
to find kept or archived branches by name, or archived branches by commit hash. Hover over
an abbreviated hash or use its copy button to get the full value.

## Queued GitHub Actions runs

When Vespiary advances or deletes a generated job or integration branch, the leader looks for
queued push runs on that branch at the displaced commit. It checks the run again before asking
GitHub to cancel it. A branch restore, a landing that makes the commit a branch tip, or a merge
queue still using it prevents cancellation. Custom branch names, manual dispatches, reruns and
runs already in progress are left alone.

When GitHub gives only a short ref name, Vespiary checks the workflow at the displaced commit
for branch-only push filters. Workflows that also run on tag pushes stay queued.

Vespiary keeps the run when the default branch or a merge queue target has required checks.
Workflow and job token permissions cannot establish which checks a runner or script might
publish using other credentials. Vespiary considers live queue entries and required checks,
including `mergeQueue.requiredChecks`, across projects sharing the same GitHub repository.
A project using a custom SSH port can share an installation with an HTTPS project.
Vespiary uses the project's Git account mapping and keeps the run if it cannot establish that
both endpoints serve the same repository.

Vespiary also keeps runs that mention secret scanning in the workflow file, workflow name,
jobs or steps. Give a scan hidden inside a script a descriptive job name such as **Secret scan**,
or make it a required check. A later push may cover a different range of commits.

Cancellation is best effort and does not block publication or landing. If GitHub cannot confirm
an individual run, its jobs or workflow, Vespiary leaves that run queued and checks the others.
An incomplete list of runs, missing branch protection evidence, lost access or a rate limit
stops the cancellation sweep for that update. See
[GitHub permissions](git-hosts.md#delivery-and-ci) for account setup.

## Hooks and landing

For example, set `prePush` to
`[{"command":["npm","test"],"cwd":".","timeoutSeconds":600,"failure":"block"}]`.
The isolated wrapper runs commands in order after the agent exits successfully and the
[completion checks](review-convergence.md#completion-checks-and-moving-bases) pass, before
the executor commits remaining files and pushes. Output goes to job stderr. The end of a
failing command's output goes back to the agent, which gets two repair turns for checks and
hooks together. If they still fail, the job fails and Vespiary commits and pushes nothing.
Hooks need a node with a separate [agent user](security.md#agent-user). Writing jobs of a project
with hooks wait for one, and the primary's hooks hold
[on its satellites](cluster.md#rules-from-the-primary) too. A merge queue entry waits as well while
such a node is busy, draining or offline. If no registered node has an agent user, it fails and says
so. Remove a node that is gone for good.
Hooks see an empty `/proc` when the host prevents Bubblewrap from mounting a fresh one.
Use `warn` to continue on failure. Repository hook mode invokes Git's pre-push hook
without a ref update stream. Manual retry pushes are blocked when hooks require a new isolated job.

### Network for hooks

The commands before a push and the repository's pre-push hook have **no network**. Change that with
`hookNetwork`, for all projects or one (**Network for hooks** in the Git policy):

| `hookNetwork` | What they reach                                                             |
| ------------- | --------------------------------------------------------------------------- |
| `none`        | Nothing outside their own sandbox. The default                              |
| `allowlist`   | The hosts in `hookHosts`, such as `["registry.npmjs.org"]`, through a proxy |
| `all`         | Everything the node reaches, also its own local services                    |

With `allowlist`, the sandbox still has no network of its own: its one way out is an HTTP proxy that
Vespiary runs, named in `HTTP_PROXY` and `HTTPS_PROXY`. A program that ignores these, such as `ssh`,
reaches nothing. Node.js, npm, curl and Git over HTTPS use them. A host is an exact name or IPv4
address, without wildcard or port, and every port of it is open, so list a registry's download hosts
too. A listed name is trusted with whatever address it resolves to, this machine's own included. The job's log names each host that was refused. The proxy connects directly, also on a machine
that needs a proxy of its own to get out.

A [satellite](cluster.md#rules-from-the-primary) applies its own `hookNetwork` as well, so allow the
network there too. A command with its own `network` keeps it, whatever `hookNetwork` says: `true` is
all traffic, `false` none. The setting does not cover [checks](review-convergence.md#completion-checks-and-moving-bases),
setup commands, or the hooks an agent's own `git commit` runs: these have the network the job has.
A command that cannot be given what it may reach, for example where Bubblewrap cannot make a
sandbox, does not run and counts as failed.

A queue delivery raises an alert. Use the [merge queue](merge-queue.md) to enroll
reviewed jobs. It has its own settings. Git policy stores landing preferences,
auto-merge and pre/post-merge hooks for planning only. Its retention is active: branches of
landed work are deleted as [Cleanup](#cleanup) describes.
