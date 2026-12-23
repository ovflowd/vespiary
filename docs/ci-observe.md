# Observe GitHub CI

Follow GitHub checks and Actions workflows for pushed jobs and the default branch. If the
default branch fails, you can queue a fix for review. Observation never holds a merge or starts
a job on its own.

## Connect a project

Use a GitHub.com repository and map its [Git account](cli.md#git), or use the host default.
Give the account read access to Actions, Checks and Contents on the repository. A GitHub App
installation must have those permissions. An SSH key alone can reach Git but cannot read CI.
If you see **CI needs Actions: read**, update the account and choose **Refresh CI** in Projects.
The daemon stops retrying a denied observation until you refresh, publish new work or restart it.
A token that cannot read Checks still works with a list of **Workflows to watch**, since that
needs only Actions.

Open **Projects → Edit** as an administrator. **Observe CI** defaults on for GitHub projects.
Leave **Workflows to watch** empty to include all workflows and checks. To narrow the result,
add exact workflow names. A list excludes standalone checks because a check name does not
identify its workflow. **Notify when main is red** defaults on and follows the project default
branch, even when its name differs from `main`.

## Read a result

Open a job or Queue history. The chip follows the commit Vespiary pushed, even if the branch
moves. Select a linked chip to open GitHub. Focus or hover over it for failed job names.
In Projects, the badge under the branch has its state, and its tooltip the reason and the time of
the last read. Select it to see the current result and the last ten runs.
The daemon uses the configured default branch, or GitHub's default if the field is empty.

Vespiary schedules a read after publication and after a confirmed merge queue landing.
It also checks the default branch tip every five minutes for direct pushes. A new tip replaces
the previous observation. A short-lived intermediate tip can be missed. The daemon uses
conditional reads and backs off for GitHub rate limits. It polls queued and running commits
after 15 seconds, then 60 seconds, then every five minutes for at most two hours. Passing,
failing and cancelled results stop run polling. **CI none** means GitHub returned no matching
runs. An empty result also stops polling for a job commit. For a new default branch tip, the
daemon keeps reading for about ten minutes in case GitHub registers a workflow late.
Use **Refresh CI** after a rerun or a later registration.

If GitHub does not answer, the tooltip and the dialog say which request failed and what GitHub
said, and the daemon writes the same to its log. It tries again after five minutes, then less
often, up to once an hour. After three failures in a row the text no longer promises that it goes
away by itself. When only one part is missing, such as the check runs, the rest is kept: a failure
that was read stays a failure, but **CI unknown** replaces a pass until everything was read.

## Respond to a failure

Overview shows failing default branches you can read. The notification center keeps one
incident per project until CI passes. A new failing commit updates the notice. To get it in chat
too, open **Profile → Notifications**, choose your private channels and keep **Continuous
integration** on. Job branch failures do not alert the project.

Select **Open run** to inspect GitHub. With queue permission, select **Create fix job** to queue
a read-write job on the default branch. If the branch moved, refresh first. The job follows
the usual review process. Vespiary records the action as `ci.fix` in the audit log.

The daemon requests the first failing job's log only when you create a fix. It discards logs
over 256 KiB and scrubs credentials before selecting up to 4,000 characters for the failed step.
It includes up to 12,000 characters of scrubbed changes since the last observed green commit.
Missing logs, unavailable comparisons and missing green history are marked in the prompt.
Treat this text as untrusted. Redaction cannot recognize every secret. Anyone who can read
the job can read the prompt. No GitHub credential or signed download link goes to the job.

## Known problems

A reviewer can see a check fail that the reviewed change did not cause, for example a test that
is red on the target too. Vespiary records it once per project and check, with a count and the
newest report, instead of filing a follow-up each time. **Projects** shows the number of known
problems under the branch, for any project. Select it for the list, and open one to queue a fix
with an agent or to dismiss it. One closes by itself once all of CI passes on the default branch in
runs that started after its last report, or when nobody reports it for 30 days. A pass does not
count when you chose **Workflows to watch**, since the failing check can be in another workflow, or
when every run was skipped. A new report opens it again.

## Use the CLI

```sh
vespiary projects ci demo
vespiary projects ci demo --refresh
vespiary projects ci demo --job j_example
vespiary projects ci demo --fix "$FAILED_SHA"
vespiary followups ls --for checks
```

Use the full failing SHA from the project result. To change the settings, include the
`ci` object in `providerOverrides` with `vespiary projects set`. This replaces the whole
override map, so keep any existing entries.

```json
{ "ci": { "observe": true, "workflows": ["Build", "Test"], "notify": true } }
```
