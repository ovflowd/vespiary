# Observe GitHub CI

Follow GitHub checks and Actions workflows for pushed jobs, the default branch and every branch the
[merge queue](merge-queue.md) lands on. If the default branch fails, you can queue a fix for review.
Observation never holds a merge. It starts jobs on its own only where an owner turned on
[repairs](#let-vespiary-repair-it).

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
identify its workflow. **Notify when main is red** defaults on and covers the project default
branch, even when its name differs from `main`, and the other branches the merge queue lands on.

## Read a result

Open a job or Queue history. The chip follows the commit Vespiary pushed, even if the branch
moves. Select a linked chip to open GitHub. Focus or hover over it for failed job names.
In Projects, the badge under the branch has its state, and its tooltip the reason and the time of
the last read. Select it to see the current result and the last ten runs.
The daemon uses the configured default branch, or GitHub's default if the field is empty.

Vespiary schedules a read after publication and after a confirmed merge queue landing.
It also checks the default branch tip every five minutes for direct pushes. A new tip replaces
the previous observation. A short-lived intermediate tip can be missed, but not its failed runs. The daemon uses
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

Vespiary keeps one record for each red step, which is one job of one workflow on one branch. It
reads the last 100 runs of every watched branch and opens a record for any run that failed, also
while newer commits are still running. Only a later pass of the same step closes it. A run that
skipped, cancelled or no longer has the step does not. So a job you renamed or removed while it was
red stays open: choose **Leave it**. That also ends repairs and messages for a step until it passes.

Only runs of the repository itself count, started by a push, a schedule or by hand
(`workflow_dispatch`), and only for a commit that is still on the branch. Runs of forks and pull
requests, runs started by comments or by other workflows, GitHub's own runs such as the default
setup of CodeQL, and checks of other apps open and close no record. If one of those fails on the
newest commit of the default branch, you get one notice for the branch until CI passes. The same
notice comes while Vespiary could not read which step of a failed run is red. On the other branches,
a failure is missed if more than 100 newer runs come between two reads.

Overview and the notification center show what is red on the branches you can read. Steps that fail
in the same run for the same cause share one notice, which says how many they are. It has the name
of the step, a link and what GitHub says about the cause:

| Cause                                                             | When                                                                                            |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| A failed payment or a spending limit stopped GitHub from starting | GitHub says so about a job that never started. All steps of a project it stops share one notice |
| GitHub lost contact with the self-hosted runner                   | GitHub says so about the job                                                                    |
| Not known yet                                                     | Everything else                                                                                 |

A later failure of the step updates the notice. It is a new notice only if a payment problem starts
or ends. To get them in chat too, open **Profile → Notifications**, choose your private channels and
keep **Continuous integration** on. Job branch failures do not alert the project.

Select **Open run** to inspect GitHub. With queue permission, select **Create fix job** to queue
a read-write job on the default branch. It is offered for the newest commit of the default branch,
and not for a payment or a lost runner. If the branch moved, refresh first. The job follows
the usual review process. Vespiary records the action as `ci.fix` in the audit log.

The daemon requests the first failing job's log only when you create a fix. It reads up to the end of
the failed step, keeps the last 4 MiB of that and scrubs credentials from the up to 4,000 characters
it selects: the lines around the first error that GitHub marks, and the end of the step.
It includes up to 12,000 characters of scrubbed changes since the last observed green commit.
Missing logs, unavailable comparisons and missing green history are marked in the prompt.
Treat this text as untrusted. Redaction cannot recognize every secret. Anyone who can read
the job can read the prompt. No GitHub credential or signed download link goes to the job.

## Let Vespiary repair it

An owner can turn on **Repair CI without being asked** in **Projects → Edit**, confirmed with a
passkey. It is off by default, also after an upgrade. Vespiary then works on every red step for which
GitHub gives no cause, and you hear nothing until a person is needed.

1. A read-only job on a small model looks for the cause. It gets the red commit, up to 4,000
   characters of the log of each step (eight steps at most) and up to 12,000 characters of changes
   since the workflow last passed. It uses the first of `mergeQueue.repairModels`, or of the models
   Vespiary picks for conflicts. Its answer is one of four words per step. Anything else asks a person,
   and so does "code" without a log, unless the job saw the step fail itself.
2. What happens next depends on the answer:

| Answer    | What Vespiary does                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `code`    | One repair job for all such steps of the branch. It gets their names and the commit, never the log, and has to see them fail   |
| `flaky`   | Waits for the next run of the step. A pass closes it, another failure means `code`. After six hours without a run it tells you |
| `machine` | Tells you once. No code is changed. If the step fails again more than a day later, it looks once more, and only once           |
| `account` | The same                                                                                                                       |

The repair is reviewed like other work and lands like other work: with your approval, a standing or
automatic one, or the [orchestrator's](merge-queue.md#allow-the-orchestrator-to-approve). **A repair
that changes what can affect CI waits for a person**, whatever standing approval the project has: a
pipeline, a check script, a dependency, a setting of a test or build tool and the rest of
[these files](merge-queue.md#work-that-vespiary-started-by-itself), or one that deletes or skips
tests. That also goes for its fix rounds and reruns, for one that you start again yourself, and for
what the merge queue repairs in it. A repair of a commit that a
[task added from an issue](tasks.md#tasks-from-issues) landed waits for a person whatever it changes.
If the steps fail again in a newer run that has the landed
repair, or the repair changed nothing, a second one starts with the report of the first. Two repairs
of one branch never work at the same time.

Vespiary stops and sends one message when it reaches a limit:

- two repair jobs, or eight jobs in all for one repair, with the job that looked for the cause, reviews
  and fix rounds. A repair starts only if there is room for its review. A step that is red again within
  a day belongs to the same repair, and a step that turns red meanwhile joins it;
- three jobs a day that look for a cause, or 16 jobs a day for all repairs of the project. The
  [merge queue](merge-queue.md) has three cause jobs of its own, which count towards the 16;
- three repairs of a step in seven days. Numbers in its name do not make it another step.

These numbers count what Vespiary and its agents start. Agent jobs of the merge queue for a repair
count too but are not refused, and a job that you start yourself is no part of the repair. After such a
message Vespiary leaves the step alone until it passes, also when the day is over. Cancelling or
deleting a repair job ends the repair too.

Waiting has an end as well. If no job could start within six hours, because no node takes it or GitHub
refuses to answer, Vespiary tells you once and takes the job back. It is no try then. The time of a
usage limit does not count, and your yes may take as long as you like. A red step without any progress for a day is reported like one without repairs, whatever the
repair is doing.

When the last step of a repair passed, Vespiary cancels its queued cause and repair jobs. Finished
work goes on to its review and to you, as one pass can be luck. When you choose **Leave it**, turn
repairs off or stop observing CI, it cancels the reviews and rounds too. Work that waits in the merge
queue stays there for you to decide.

**Pause all reviews** and a [merge queue](merge-queue.md) of the branch that somebody paused stop new
jobs and hold those in the queue. While paused, red steps are reported as without repairs. A queue
that stopped itself, as it can over a red branch, does not stop the repair.

Repairs also wait while a member of the cluster that can lead runs another release. An older one
does not know that a person has to approve a finished repair, and would land it under a standing
approval. It counts however long it is gone, as it can come back. The red step and the switch name it:
update it, or remove it with `vespiary nodes rm`.

Logs and names of steps are untrusted text. They reach a job only as marked data. The job that
reads a log cannot change files and gets none of Vespiary's tools, so it cannot start jobs, send
messages or suggest memories. An agent's own words never go into a message.

## Known problems

A reviewer can see a check fail that the reviewed change did not cause, for example a test that
is red on the target too. Vespiary records it once per project and check, with a count and the
newest report, instead of filing a follow-up each time. **Projects** shows the number of known
problems under the branch, for any project. Select it for the list. It has one row for each file,
which opens if the file has several problems, and you can search it, show only what was seen in the
past day or week, and order it by newest, most reported or file name. Open a problem to queue a fix
with an agent or to dismiss it. One closes by itself once all of CI passes on the default branch in
runs that started after its last report, or when nobody reports it for 30 days. A pass does not
count when you chose **Workflows to watch**, since the failing check can be in another workflow, or
when every run was skipped. A new report opens it again.

## See how the checks do

In **Projects**, choose **Checks** under the name of a project, or the **Checks** tab of its CI. There
is one row for each check of the merge queue and each job of GitHub Actions, with the results of the
last 90 days. Open a row for its last runs, the tests that failed or were slow, and the changes that it
stopped.

- **Only code that landed counts**, and all runs of a commit on a branch are one result. The numbers
  are about the last 24 commits of each branch. A check that ran on fewer than five shows its runs and
  nothing else.
- **Stopped changes** are counted beside that. A check that never failed on the branch can still be the
  one that keeps bugs out. A change counts once, however often it was tried.
- **Usually** is the time of the runs that passed.
- **Without a result** means that the check ran out of time or memory, or lost its machine. That is no
  pass. If the last three commits or more of a branch have none, the row says so first.

| Label            | When                                                                           |
| ---------------- | ------------------------------------------------------------------------------ |
| **Known flaky**  | It passed and failed on the same commit of a branch, on two commits or more    |
| **Slow**         | It usually takes more than 5 minutes, or a single test more than 30 seconds    |
| **Breaks often** | It broke three times or more after it had passed, the last time within 60 days |

A label is information. No result changes because of it, and no check is left out. When a check fails,
the job and the merge queue show beside it whether that check or test is known flaky or breaks often. If
other tests failed than the flaky ones, nothing there speaks of chance. A flaky check can also stop work
that did nothing wrong.

**Names of single tests** come from the report of a check that has a
[reader](merge-queue.md#compare-individual-tests). Only a report says that a test passed. A run that
skipped a test, or ended before it, is no pass.

Without a reader, Vespiary reads what the test runner of a check prints anyway: which tests failed and
which took more than 30 seconds. There is nothing to set. It reads:

- **Node's own test runner** with its `spec` reporter, the default since Node 23
- **Vitest** 4 and later with its `default` reporter
- **Playwright** with its `list`, `line`, `dot` or `github` reporter. Only `list`, the default outside of
  CI, prints times. They are rounded (`1.5m`), so the page says "about"

Such a test can be **Slow**, and, as [below](#tests-that-failed-by-chance) says, **Known flaky**. Being
counted as flaky by Playwright is not enough for that: a test that failed and was then skipped is among
them, so it needs a line that passed too. The names decide nothing: the exit code and the output of a
check do, as before. The page shows the names to people, not to a token without a person, and only jobs
are told the flaky ones, as below. Vespiary says nothing about the tests of a run if
the exit code, the totals and the list of failed tests do not agree, for example if:

- the check prints something after its tests, such as a table of the coverage, or has two test runners
- a test was cancelled, a file could not load, or the run stopped early, as with `--bail`
- a test of Node failed because of a test inside it, or a hook of a suite in Vitest failed
- the runner reports an error beside the tests, such as a missed limit of the coverage
- a program puts its own text before each line, or joins the two streams of Vitest into one
- the output is larger than 64 MiB, or reading it takes too long: a second for all checks of a job

A name is left out if it holds a secret, has several lines or more than 600 characters, if a test
printed something in front of it without a line end, or if two tests have it. For a slow test of Vitest
only the suites that hold all tests of the file are named, and `…` says that it can be in another one: the
output does not prove it. The folder of a test is shown if the output names it with its whole path. In Vitest with
several projects the file is a part of the name instead. A run that nothing could read, or that printed no
times, does not end the label **Slow**.

### Tests that failed by chance

Vespiary learns this from second runs that happen anyway, and runs nothing for it. Such a run is the
check of the target after a change failed, a **Retry**, or the retry of a test by a check with a
[reader](merge-queue.md#compare-individual-tests). A Retry can make the queue build the commit again:
with the same files, parents and message it counts as the same commit, once the node that runs the check
is updated. When a commit is on the branch,
Vespiary compares what its checks said on one node, and keeps each test that failed in one run and
passed in another:

- With a reader, the report says that the test passed. This works with every runner a reader reads.
- Without one, only Node's own test runner and Playwright with `list` can learn it: Vitest, and
  Playwright with `line`, `dot` or `github`, name no test that passed. Both runs must have run tests of
  the same names, the other run must name all of its failures, and the test must not be one of them.
  A skipped test, a `todo` and an expected failure of Node do not count as passed.

So nothing is proven for a test whose name another test has, or that a skipped suite of Node could
hold, and a run with a test name of several lines, or with more than 50,000 names, proves nothing. A
test that Playwright counts as flaky in one run is kept too, if `list` has a line on which it passed
and one on which it failed.

Without a reader, a test is its name, as the runner prints it. So these can give a wrong badge:

- Two tests of one full name in two files of Node, of which each run has only one, because a condition
  registers it or picks the file. Node names no file of a test that passed.
- A name that stands for other data in each run, such as `case 1` of a list in a random order.
- What decides what passing means: Playwright's `test.fail()` under a condition, or two projects without
  a name that a condition chooses between, print alike.

This is remembered for 90 days, the newest 1,000 of a project. A test is **Known flaky** if it did so
on two commits or more, the last time within 30 days, and its check has five results. **Projects →
Checks** shows beside the badge when that was last. The page is for people who are signed in: a token
without a person gets the labels as the runs alone give them, the note beside a failed check does not
use it, and no result or landing reads it.

Jobs are told these tests. A job's prompt names up to ten of its project's tests that passed and
failed on two commits or more, the last time within 30 days, so that it does not spend its time on a
failure that is not its own. The names are marked as untrusted data, and nothing is skipped or
accepted because of them.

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

Use the full failing SHA from the project result, and the ids under `red` for `--leave`. To change the settings, include the
`ci` object in `providerOverrides` with `vespiary projects set`. This replaces the whole
override map, so keep any existing entries.

```json
{ "ci": { "observe": true, "workflows": ["Build", "Test"], "notify": true } }
```

Repairs are a key of their own beside it, for owners only: `{ "ciRepair": { "enabled": true } }`.
