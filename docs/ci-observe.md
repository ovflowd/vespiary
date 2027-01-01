# Observe GitHub CI

Follow GitHub checks and Actions workflows for pushed jobs, the default branch and every branch the
[merge queue](merge-queue.md) lands on. When the default branch fails, you can queue a fix for
review. Observation never holds a merge, and it starts jobs by itself only where an owner turned on
[repairs](#let-vespiary-repair-it).

## Connect a project

Use a GitHub.com repository and map its [Git account](cli.md#git), or use the host default. The
account, or a GitHub App installation, needs read access to Actions, Checks and Contents. An SSH key
reaches Git but cannot read CI. On **CI needs Actions: read**, update the account and choose
**Refresh CI** in Projects. The daemon stops retrying a denied read until you refresh, publish new
work or restart it. A token that cannot read Checks still works with a list of **Workflows to
watch**, which needs only Actions.

**Observe CI**, under **Projects → Edit** for administrators, is on for GitHub projects by default.
An empty **Workflows to watch** includes all workflows and checks. To narrow it, add exact workflow
names. A list excludes standalone checks, because a check name does not name its workflow. **Notify
when main is red** (on) covers the default branch, whatever its name, and the other branches the
merge queue lands on.

## Read a result

A chip on a job or in Queue history follows the commit Vespiary pushed, even if the branch moves.
Select a linked chip to open GitHub, and hover over it for failed job names. In Projects, the badge
under the branch has its state and its tooltip the reason and time of the last read. Select it for
the current result and the last ten runs. The daemon uses the configured default branch, or
GitHub's.

Vespiary reads after a publication and a confirmed merge queue landing, and checks the default
branch tip every five minutes for direct pushes. A new tip replaces the previous observation, so a
short-lived tip can be missed, though not its failed runs. Reads are conditional and back off for
GitHub rate limits. Queued and running commits are polled after 15 seconds, then 60, then every five
minutes for at most two hours. Passing, failing and cancelled results stop the polling. **CI none**
means GitHub returned no matching runs, which also stops polling a job commit. A new default branch
tip is read for about ten minutes, in case GitHub registers a workflow late. **Refresh CI** reads
again after a rerun or later registration.

If GitHub does not answer, the tooltip, dialog and daemon log say which request failed and what
GitHub said. It tries again after five minutes, then less often, up to once an hour, and after three
failures the text no longer promises that it goes away by itself. When only a part is missing, such
as the check runs, the rest is kept: a read failure stays, but **CI unknown** replaces a pass until
everything was read.

## Respond to a failure

Vespiary keeps one record for each red step, one job of one workflow on one branch. It reads the
last 100 runs of every watched branch and opens a record for any failed run, also while newer
commits still run. Only a later pass of the step closes it. A run that skipped, was cancelled or no
longer has the step does not, so for a job you renamed or removed while red, choose **Leave it**.
That also ends repairs and messages for the step until it passes.

Only the repository's own runs count, started by a push, a schedule or `workflow_dispatch`, for a
commit still on the branch. Fork and pull request runs, runs started by comments or other workflows,
GitHub's own runs such as CodeQL's default setup and checks of other apps open and close no record.
If one of those fails on the newest commit of the default branch, you get one notice for the branch
until CI passes, as while Vespiary could not read which step of a failed run is red. On other
branches, a failure is missed if more than 100 newer runs come between two reads.

Overview and the notification center show what is red on branches you can read. Steps that fail in
one run for one cause share a notice with their number, a step name, a link and what GitHub says
about the cause:

| Cause                                                             | When                                                                                            |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| A failed payment or a spending limit stopped GitHub from starting | GitHub says so about a job that never started. All steps of a project it stops share one notice |
| GitHub lost contact with the self-hosted runner                   | GitHub says so about the job                                                                    |
| Not known yet                                                     | Everything else                                                                                 |

A later failure updates the notice, and is a new one only if a payment problem starts or ends. For
chat, choose your private channels under **Profile → Notifications** and keep **Continuous
integration** on. Job branch failures do not alert the project.

**Open run** shows it on GitHub. With queue permission, **Create fix job** queues a read-write job
on the default branch. It is offered for the newest commit only, and not for a payment or a lost
runner. Refresh first if the branch moved. The job gets the usual review, and the audit log records
`ci.fix`.

The daemon requests the first failing job's log only when you create a fix. It reads to the end of
the failed step, keeps the last 4 MiB and scrubs credentials from the up to 4,000 characters it
selects: the lines around the first error GitHub marks and the end of the step. It adds up to 12,000
characters of scrubbed changes since the last green commit, and marks missing logs, comparisons or
green history in the prompt. Treat this text as untrusted. Redaction cannot recognize every secret,
and anyone who can read the job can read the prompt. No GitHub credential or signed download link
reaches the job.

## Let Vespiary repair it

An owner can turn on **Repair CI without being asked** in **Projects → Edit** with a passkey. It is
off by default, also after an upgrade. Vespiary then works on every red step for which GitHub gives
no cause, and you hear nothing until a person is needed.

1. A read-only job on a small model looks for the cause. It gets the red commit, up to 4,000
   characters of each step's log (eight steps at most) and up to 12,000 characters of changes since
   the workflow last passed. It uses the first of `mergeQueue.repairModels`, or of the models
   Vespiary picks for conflicts, and answers with one of four words per step. Anything else asks a
   person, as does "code" without a log, unless the job saw the step fail itself.
2. What happens next depends on the answer:

| Answer    | What Vespiary does                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `code`    | One repair job for all such steps of the branch. It gets their names and the commit, never the log, and has to see them fail   |
| `flaky`   | Waits for the next run of the step. A pass closes it, another failure means `code`. After six hours without a run it tells you |
| `machine` | Tells you once. No code is changed. If the step fails again more than a day later, it looks once more, and only once           |
| `account` | The same                                                                                                                       |

The repair is reviewed and lands like other work: with your approval, a standing or automatic one or
the [orchestrator's](merge-queue.md#allow-the-orchestrator-to-approve). **A repair that changes what
can affect CI waits for a person**, whatever standing approval the project has: a pipeline, check
script, dependency, test or build tool setting and the rest of [these
files](merge-queue.md#work-that-vespiary-started-by-itself), or one that deletes or skips tests. So
do its fix rounds and reruns, one you start again yourself and what the merge queue repairs in it. A
repair of a commit that a [task added from an issue](tasks.md#tasks-from-issues) landed waits
whatever it changes. If the steps fail again in a newer run that has the landed repair, or the
repair changed nothing, a second one starts with the report of the first. One branch has one repair
at a time.

Vespiary stops and sends one message when it reaches a limit:

- two repair jobs, or eight jobs in all for one repair, with the job that looked for the cause, reviews
  and fix rounds. A repair starts only if there is room for its review. A step that is red again within
  a day belongs to the same repair, and a step that turns red meanwhile joins it;
- three jobs a day that look for a cause, or 16 jobs a day for all repairs of the project. The
  [merge queue](merge-queue.md) has three cause jobs of its own, which count towards the 16;
- three repairs of a step in seven days. Numbers in its name do not make it another step.

These numbers count what Vespiary and its agents start. Merge queue agent jobs of a repair count but
are not refused, and a job you start is no part of the repair. After such a message Vespiary leaves
the step alone until it passes, even when the day is over. Cancelling or deleting a repair job ends
the repair too.

Waiting ends too. If no job could start within six hours, because no node takes it or GitHub refuses
to answer, Vespiary tells you once and takes the job back, which is no try. Usage limit time does
not count, and your yes may take as long as you like. A red step without progress for a day is
reported like one without repairs, whatever the repair does.

When the last step of a repair passes, Vespiary cancels its queued cause and repair jobs. Finished
work still goes to its review and to you, as one pass can be luck. **Leave it**, turning repairs off
or stopping observation also cancels reviews and rounds. Work waiting in the merge queue stays for
you to decide.

**Pause all reviews**, and a [merge queue](merge-queue.md) of the branch that somebody paused, stop
new jobs and hold those in the queue, what the agent of a repair queued included, and red steps are
reported as without repairs. A queue that
stopped itself, as over a red branch, does not stop the repair.

Repairs also wait while a cluster member that can lead runs another release: an older one does not
know that a person has to approve a finished repair, and would land it under a standing approval. It
counts however long it is gone, as it can come back. The red step and the switch name it: update it,
or remove it with `vespiary nodes rm`.

Logs and step names are untrusted text and reach a job only as marked data. The job that reads a log
cannot change files and gets none of Vespiary's tools, so it cannot start jobs, send messages or
suggest memories. An agent's words never go into a message.

## Known problems

A reviewer can see a check fail that the change did not cause, such as a test red on the target too.
Vespiary records it once per project and check, with a count and the newest report, instead of a
follow-up each time. **Projects** shows the number of known problems under the branch, for any
project. The list has one row per file, which opens for several problems, with search, a past day or
week filter and sorting by newest, most reported or file. Open a problem to queue a fix or dismiss
it. One closes by itself once all of CI passes on the default branch in runs started after its last
report, or after 30 days without a report. A pass does not count when you chose **Workflows to
watch**, since the check can be elsewhere, or when every run was skipped. A new report reopens it.

## See how the checks do

In **Projects**, choose **Checks** under a project's name, or the **Checks** tab of its CI. There is
a row for each merge queue check and GitHub Actions job, with results of the last 90 days. Open a
row for its last runs, failed or slow tests and the changes it stopped.

- **Only code that landed counts**, and all runs of a commit on a branch are one result. The numbers
  cover about the last 24 commits of each branch. A check that ran on fewer than five shows only its
  runs.
- **Stopped changes** are counted apart. A check that never failed on the branch can still be the
  one that keeps bugs out. A change counts once, however often it was tried.
- **Usually** is the time of the runs that passed.
- **Without a result** means that the check ran out of time or memory, or lost its machine. That is
  no pass. If the last three or more commits of a branch have none, the row says so first.

| Label            | When                                                                           |
| ---------------- | ------------------------------------------------------------------------------ |
| **Known flaky**  | It passed and failed on the same commit of a branch, on two commits or more    |
| **Slow**         | It usually takes more than 5 minutes, or a single test more than 30 seconds    |
| **Breaks often** | It broke three times or more after it had passed, the last time within 60 days |

A label is information: no result changes and no check is left out. Beside a failed check, the job
and the merge queue show whether it or the test is known flaky or breaks often. If other tests
failed than the flaky ones, nothing speaks of chance. A flaky check can also stop work that did
nothing wrong.

**Names of single tests** come from the report of a check with a
[reader](merge-queue.md#compare-individual-tests). Only a report says that a test passed. A run that
skipped a test, or ended before it, is no pass.

Without a reader, Vespiary reads the failed tests and those over 30 seconds from what the test
runner prints, with nothing to set. It reads:

- **Node's own test runner** with its `spec` reporter, the default since Node 23
- **Vitest** 4 and later with its `default` reporter
- **Playwright** with its `list`, `line`, `dot` or `github` reporter. Only `list`, the default outside of
  CI, prints times. They are rounded (`1.5m`), so the page says "about"

Such a test can be **Slow** and, as [below](#tests-that-failed-by-chance) says, **Known flaky**.
Playwright calling a test flaky is not enough, since one that failed and was then skipped is among
them: it needs a passing line too. The names decide nothing, exit code and output do. The page shows
them to people, not to a token without a person, and only jobs are told the flaky ones. Vespiary
says nothing about a run's tests if exit code, totals and failed list do not agree, for example if:

- the check prints something after its tests, such as a report of another tool, or has two test
  runners. Vitest's own table and summary of the coverage are read past
- a test was cancelled, a file could not load, or the run stopped early, as with `--bail`
- a test of Node failed because of a test inside it, or a hook of a suite in Vitest failed
- the runner reports an error beside the tests, such as a missed limit of the coverage
- a program puts its own text before each line, or joins the two streams of Vitest into one
- the output is larger than 64 MiB, or reading it takes too long: a second for all checks of a job

A name is left out if it holds a secret, has several lines or over 600 characters, if a test printed
before it without a line end or if two tests share it. For a slow Vitest test only the suites
holding all tests of the file are named, and `…` says it can be in another, which the output does
not prove. A test's folder shows if the output names its whole path, and with several Vitest
projects the file is part of the name. A run that nothing could read, or that printed no times, does
not end **Slow**.

### Tests that failed by chance

Vespiary learns this from second runs that happen anyway: the target's check after a change failed,
a **Retry**, or a [reader](merge-queue.md#compare-individual-tests) check's retry of a test. A Retry
can make the queue build the commit again. With the same files, parents and message it counts as the
same commit, once the node that runs the check is updated. For a commit on the branch, Vespiary
compares what its checks said on one node and keeps each test that failed in one run and passed in
another:

- With a reader, the report says that the test passed. This works with every runner a reader reads.
- Without one, only Node's own test runner and Playwright with `list` can learn it: Vitest, and
  Playwright with `line`, `dot` or `github`, name no test that passed. Both runs must have run tests of
  the same names, the other run must name all of its failures, and the test must not be one of them.
  A skipped test, a `todo` and an expected failure of Node do not count as passed.

So nothing is proven for a test whose name another test has or a skipped Node suite could hold, and
a run with a multi-line test name or over 50,000 names proves nothing. A test that Playwright counts
as flaky in one run is kept too, if `list` has a passing and a failing line.

Without a reader, a test is its name, as the runner prints it. So these can give a wrong badge:

- Two tests of one full name in two files of Node, of which each run has only one, because a condition
  registers it or picks the file. Node names no file of a test that passed.
- A name that stands for other data in each run, such as `case 1` of a list in a random order.
- What decides what passing means: Playwright's `test.fail()` under a condition, or two projects without
  a name that a condition chooses between, print alike.

This is remembered for 90 days, the newest 1,000 of a project. A test is **Known flaky** if it did
so on two or more commits, the last within 30 days, and its check has five results, and **Projects →
Checks** shows when. The page is for signed in people: a token without a person gets the labels from
the runs alone, the note beside a failed check does not use this, and no result or landing reads it.

A job's prompt names up to ten of its project's tests that passed and failed on two or more commits,
the last within 30 days, so that it does not spend time on a failure that is not its own. The names
are marked as untrusted data, and nothing is skipped or accepted because of them.

Vespiary has only the word of the check. A project that prints its own lines can give one of its own
tests a wrong badge.

A changed command or job name starts a new row, and a project that gets another repository starts
without results.

## Use the CLI

```sh
vespiary projects ci demo
vespiary projects ci demo --refresh
vespiary projects checks demo
vespiary projects ci demo --job j_example
vespiary projects ci demo --fix "$FAILED_SHA"
vespiary projects ci demo --leave "$STEP_ID"
vespiary followups ls --for checks
```

Use the full failing SHA of the project result, and the ids under `red` for `--leave`. To change
settings, include the `ci` object in `providerOverrides` with `vespiary projects set`. This replaces
the whole override map, so keep existing entries.

```json
{ "ci": { "observe": true, "workflows": ["Build", "Test"], "notify": true } }
```

Repairs are a key of their own beside it, for owners only: `{ "ciRepair": { "enabled": true } }`.

With repairs on, a check of the merge queue that was left out and then fails after landing is
repaired too. One job runs the check, fixes the code and goes through review and the merge queue
like any repair, so with a standing or automatic approval it can land without a person. There is no
job for a check that names a GitHub check (`ci`), for a failure only a satellite saw, or when the
change that broke it was itself a repair. A check gets at most three such repairs in a week, and
they count in the 16 jobs a day. If the job does not start within three days, ends without landing or
leaves the check red, Vespiary asks you to fix it by hand, once. If the check passes and then
breaks again while an older repair of it is at work, the new failure waits for that work to end,
three days at most.
