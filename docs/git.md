# Git policy

**Settings → Git policy** has the defaults. To change them for a project, edit it under **Projects**
and set fields under **Git policy**, or use **Edit as JSON**. An unset field follows the defaults,
and a changed one is marked and can be reset. A switch keeps what you set when the default changes,
and its pin keeps the current value. Arrays replace the default list, and `{}` restores all
defaults. The MCP tool `git_overview` returns each project's effective policy. Admin clients use
`git_policy` to read or change it and `git_cleanup` to preview or confirm cleanup.

```sh
vespiary projects policy
vespiary projects policy demo
vespiary projects policy demo --set '{"delivery":"rules","rules":[{"path":".github/","action":"pull-request","human":true},{"label":"docs","action":"branch"}],"fallback":"pull-request"}'
```

With a project, `--set` replaces its overrides, and without one it patches the global defaults.
Review the [configuration reference](configuration.md#gitpolicy) before you enable delivery. Policy
never turns on branch pushing.

## Say which agent assisted

**Say which agent assisted**, under **Commit messages** in a project's **Git policy**, ends the
commits Vespiary writes with a line like this one, as Node.js does:

```text
Assisted-by: Claude Opus 5.6 <noreply@anthropic.com>
```

The switch adds `"Assisted-by": "{agent}"` to the project's `providerOverrides.commitTrailers` and
keeps the other trailers. An `Assisted-by` trailer that you set by hand turns it on too, as you
wrote it. From the CLI, include the project's other provider overrides:

```sh
vespiary projects set demo providerOverrides '{"commitTrailers":{"Assisted-by":"{agent}"}}'
```

- A listed model has its readable name. An alias or a model Vespiary does not list keeps its id,
  and a run with no known model names only the agent, such as `OpenAI Codex`.
- The address is the maker's: `noreply@anthropic.com` for Claude models and Claude Code,
  `noreply@openai.com` for GPT models and Codex. Others have none.
- A [merge queue](merge-queue.md) squash or rebase that copies a reviewed commit keeps its line.
  With [conflict repair](merge-queue.md) off, a squash writes the message anew. Its `{provider}`,
  `{model}` and `{agent}` are those of the reviewed job only, not of earlier jobs whose work it
  builds on.

The line takes the place of `Co-Authored-By`. While it is on, jobs are told not to add such lines
and to leave their changes for Vespiary to commit, and Claude Code's own co-author line is turned
off ([`attribution.commit`](https://code.claude.com/docs/en/settings-reference#attribution-commit)).
Codex, GitHub Copilot, Grok and OpenCode get no setting from Vespiary, only the instruction. For
GitHub Copilot, you can set
[`includeCoAuthoredBy`](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference)
to `false` in the repository's `.github/copilot/settings.json`.

A commit that an agent makes itself all the same is corrected when Vespiary writes the job's
[final commits](architecture.md#final-commits), before it signs them. Co-author lines with an
agent's address (Anthropic, OpenAI or GitHub Copilot) go, lines that name people stay, and the
`Assisted-by` line is added if the commit has none. Signed commits and those of merge queue jobs
stay as they are. So does a commit on a satellite, and one of a job without a
[git profile](cli.md#git) while `executor.signing` is off: nothing writes those again.

A satellite on an older version would commit `{agent}` as it is, so it gets no writing job of a
project with that trailer. Such a job waits for another node, and says why. Update the satellite.

## Job branch names

Without `--branch`, a job publishes `vespiary/<job-id>`. To allow names such as `feat/ui-tabs`, an
admin edits **Job branch patterns** in **Projects** or runs `vespiary projects set demo
jobBranchPatterns 'feat/ui-*,fix/api-*'`. Configure the default branch first. This leaves the push
switch and delivery policy alone.

`providerOverrides.jobBranchPatterns` holds up to 256 names or prefixes, matched case-sensitively. A
single final `*` after a nonempty prefix matches any suffix, slashes included. Use ASCII letters and
digits, underscores, dots, hyphens and slashes, up to 200 characters. Git's branch rules apply.
`vespiary`, `vespiary/*` and `vespiary-*` stay reserved. An empty list turns custom pushes off.

Anyone who can queue writable work can choose a matching name. A new branch may start CI or a
deployment that trusts its name, so use narrow prefixes, protect deployment branches on the host and
check [executor protections](security.md#git-policy). Custom branches stay out of automatic cleanup.
Only the job that created one can move it, so a later fix publishes to `vespiary/<fix-job-id>-r1`.
The orchestrator sees each project's list with `list_projects`.

## Delivery

A node with the store checks [commit addresses](security.md#peoples-own-git-accounts) before it
pushes a job branch, so that no job uses the name of a person who connected a Git account. A
satellite does not. A refused commit stays saved, and the reason says how to go on. **Push**,
automatic retries and follow-ups for earlier commits the host lacks check it again. Merging a branch
that is on the host keeps its authors.

Before an automatic push or retry to a network remote, Vespiary needs a GitHub or GitLab account for
the project and a successful protection lookup. Existing branches must be unprotected. For new ones
it checks GitHub rulesets and classic protection patterns, or GitLab protected branch patterns.
Incomplete lookups block the push. Keep server-side protection on and disable bypass for the
account. Local repositories have no host API.

If a project's stored overrides are unreadable or invalid, Vespiary refuses its new jobs, push
grants, delivery and cleanup. `vespiary doctor` names it.

The default delivery is `branch`. On the primary, `pull-request` opens a pull request (GitHub,
Gitea) or merge request (GitLab) after an executor push with the project's HTTPS account ([what each
host supports](git-hosts.md#delivery-and-ci)). Set `pullRequest.base` or the project's default
branch. GitHub updates the PR when the same head is pushed. The job shows the state recorded at
delivery, refreshed every 30 minutes until closed. The template takes `{why}` (job title), `{job}`
(link, with a public URL), `{reviews}` and `{trailers}`. Vespiary scrubs credentials and neutralizes
mentions in titles and bodies. Labels, assignees and reviewers are opt-in and need the account's
permissions, and GitHub applies its own CODEOWNERS and notification rules.

Rules run in order, the first whose conditions all match wins, then `fallback`. Conditions include
`kind`, `label`, `target`, a repository-relative `path` prefix, `minFiles`, `minLines`, `requester`
and `approved`, which is false at publication. Only the owner and CLI actor names count as owner. A
human rule forces PR delivery. Enforce mandatory reviews in GitHub branch protection. Comparisons of
300 or more files stop delivery, because the host may cut paths.

## Cleanup

Every 30 minutes the leader deletes job branches whose work is on their target branch, in GitHub
projects with branch pushes on. The target is the branch the job started from, such as `release/1.x`
for a backport, or the default branch. A branch stays `gitPolicy.retentionDays` (2 by default; 0
keeps every branch) from its landing in the merge queue, or else from when cleanup first found it on
its target. A later change to the job starts the count again. `gitPolicy.deleteMerged: false` turns
cleanup off. It needs Contents write and Pull requests read, and does nothing while GitHub deletes
head branches itself.

A branch counts as landed in one of these cases:

- Its commit is in the history of its target.
- The merge queue landed this job on its target, alone or in a batch, and the landed commit is still
  in that branch's history. The same commit in another job proves nothing. Work whose failing checks
  the queue repaired lands with the repair, and earlier review rounds land with the last one.
- Merging it into its target would change nothing, as when a pull request or your own commit holds
  the complete change.

Everything else stays as **not on the target**, also after a cancelled or failed job or while the
target branch is missing. If you land several jobs in one commit and the target changed the same
lines, Git cannot show that the work is there, so delete such branches yourself.

A landed branch also stays while something needs it: an unfinished job that uses it, an open review,
a merge queue entry, an open pull request, a pending approval or a branch rule. Only
`vespiary/<job-id>` and, for a fix with its own branch, `vespiary/<job-id>-r1` qualify, while the
branch points to the commit the job recorded. **Queue fix** branches have the original job's name,
so they stay.

Use **Preview cleanup** in the project's Git policy or `vespiary projects policy demo --cleanup`.
Check names and commit IDs under `remove`. `groups` counts names by reason for deletion and
retention. Confirm with `vespiary projects policy demo --confirm DIGEST`. The daemon rebuilds the
preview, checks everything again and deletes a branch only if it still points to the listed commit.
Each removal records `git.branch.deleted`.

A sweep removes up to 20 branches and observes GitHub account cooldowns. After three errors in a row
it pauses the project and sends one alert. Correct the problem and confirm a fresh preview to
resume. With nothing to delete, the dashboard offers **Resume automatic cleanup** if paused.

Before a deletion the daemon copies each branch into `branch-archive` on its node. For 30 days,
**Restore branches** in the preview or `vespiary projects policy demo --restore vespiary/JOB_ID` on
the same primary restores it. It never overwrites an existing branch and starts the retention again.
**Filter branches** finds kept or archived branches by name, and archived ones by commit hash.

## Queued GitHub Actions runs

When Vespiary advances or deletes a generated job or integration branch, the leader looks for
queued and running GitHub Actions workflows from the displaced push. It checks each run again
before asking GitHub to cancel it. A branch restore, a landing that makes the commit a branch
tip or a merge queue still using it prevents cancellation. Custom branches, manual dispatches,
pull requests and reruns stay untouched.

With [CI write access](git-hosts.md#delivery-and-ci), the leader also looks for older pushes on
projects with branch pushes enabled. Between updates it scans one page at a time, up to 1,000
runs per state per pass. It matches the repository, generated branch and commit to a successful
writing job and checks that the branch belongs to the job or its recorded series. A deleted job
or missing publication record can leave an old run in place.

When GitHub gives only a short ref name, Vespiary checks the workflow at the displaced commit for
branch-only push filters, and keeps runs of workflows that also run on tag pushes.

Vespiary keeps the run when the default branch or a merge queue target has required checks, since
workflow and job token permissions cannot show which checks a runner or script publishes with other
credentials. It considers live queue entries and required checks, `mergeQueue.requiredChecks`
included, across projects on the same GitHub repository. A project with a custom SSH port can share
an installation with an HTTPS project. Vespiary uses the project's Git account mapping and keeps the
run if it cannot establish that both are the same repository.

Vespiary keeps runs of workflows with a job that names an `environment`, so that no deployment is cut
half way.

Vespiary also keeps runs that mention secret scanning in the workflow file or name, jobs or steps.
Give a scan hidden in a script a descriptive job name such as **Secret scan**, or make it a required
check. A later push may cover another range of commits.

Cancellation is best effort and blocks no publication or landing. Missing or incomplete evidence
leaves the run alone. The leader spaces out work according to the number of GitHub requests and
retries throttled updates after the account's shared cooldown.

### Keep optional workflows off job branches

If a costly workflow supplies no required checks or scans, a project can restrict its push
trigger to the branches that need it. For example, to run it on pushes to `main` and release
branches and still run it for pull requests, use this in that workflow:

```yaml
on:
  push:
    branches: [main, 'release/**']
  pull_request:
```

Keep any other triggers the project needs. Generated job and integration branches use the same
names, and a reviewed job tip can itself be the landing candidate. Leave every workflow that
supplies a required check enabled for those pushes. Keep `pushBranches` on for the merge queue.

## Hooks and landing

For example, set `prePush` to
`[{"command":["npm","test"],"cwd":".","timeoutSeconds":600,"failure":"block"}]`. The isolated
wrapper runs the commands in order after the agent succeeds and the
[completion checks](review-convergence.md#completion-checks-and-moving-bases) pass, before the
executor commits remaining files and pushes. Output goes to the job's stderr. The end of a failing
command's output goes back to the agent, which gets two repair turns for checks and hooks together.
If they still fail, the job fails, and nothing is committed or pushed. Hooks need a node with a
separate [agent user](security.md#agent-user). Writing jobs of a project with hooks wait for one,
and the primary's hooks hold [on its satellites](cluster.md#rules-from-the-primary) too. A merge
queue entry waits while such a node is busy, draining or offline, and fails if no registered node
has an agent user. Remove a node that is gone for good. Hooks see an empty `/proc` when the host
stops Bubblewrap from mounting a fresh one. `warn` continues on failure. Repository hook mode runs
Git's pre-push hook without a ref update stream. Manual retry pushes are blocked when hooks need a
new isolated job.

### Network for hooks

The commands before a push and the repository's pre-push hook have **no network**. Change that with
`hookNetwork`, for all projects or one (**Network for hooks** in the Git policy):

| `hookNetwork` | What they reach                                                             |
| ------------- | --------------------------------------------------------------------------- |
| `none`        | Nothing outside their own sandbox. The default                              |
| `allowlist`   | The hosts in `hookHosts`, such as `["registry.npmjs.org"]`, through a proxy |
| `all`         | Everything the node reaches, also its own local services                    |

With `allowlist`, the sandbox still has no network of its own: its one way out is an HTTP proxy of
Vespiary, named in `HTTP_PROXY` and `HTTPS_PROXY`. Node.js, npm, curl and Git over HTTPS use them,
and a program that ignores them, such as `ssh`, reaches nothing. A host is an exact name or IPv4
address, without wildcard or port, and every port of it is open, so list a registry's download hosts
too. A listed name is trusted with whatever address it resolves to, this machine's own included. The
job's log names each refused host. The proxy connects directly, also on a machine that needs a proxy
of its own to get out.

A [satellite](cluster.md#rules-from-the-primary) applies its own `hookNetwork` too, so allow the
network there as well. A command with its own `network` keeps it: `true` is all traffic, `false`
none. The setting does not cover [checks](review-convergence.md#completion-checks-and-moving-bases),
setup commands or the hooks of an agent's own `git commit`, which have the job's network. A command
that cannot be given what it may reach, such as where Bubblewrap cannot make a sandbox, does not run
and counts as failed.

A queue delivery raises an alert: use the [merge queue](merge-queue.md), which has its own settings,
to enroll reviewed jobs. Git policy only stores landing preferences, auto-merge and pre/post-merge
hooks, for planning. Its retention is active: [Cleanup](#cleanup) deletes branches of landed work.
