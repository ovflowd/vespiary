# Merge queue

The merge queue lands reviewed Git jobs. Find it under **Queue → Merge queue**. Each project and
base branch has a queue. The leader lands one eligible entry, or one
[batch](#land-entries-in-batches), at a time. The first entry goes by priority and arrival order.
When preparing work behind it, the queue prefers changes to separate files within each priority.
The integration and check jobs run on the executor nodes.

A folder project, whose source is a folder on the server, has no merge queue: jobs work in that
folder too, and the queue does not run Git there. It starts no job for such a project and refuses to
add, approve or retry its work, also when a review decision says to land it. To use the queue, add
the project with a Git address, so that Vespiary works on its own clone.

## Configure a project

Set a default branch and enable job branch pushes. Configure a signing identity and make its public
key available for verification on the leader. Then enable the queue in **Settings → Merge queue**,
or set project overrides with the CLI.

```sh
vespiary projects set demo defaultBranch main
vespiary projects set demo pushBranches on
vespiary merge-queue settings --project demo '{"enabled":true,"baseBranches":["main"],"checks":[["npm","test"]],"allowBaselineFailures":false}'
```

The default check list is empty. Checks are argument arrays run with the setup environment. They
execute code from the repository, so only enable them on trusted projects.

Checks run in order in a fresh checkout, after the project's setup command. If that command does
not install the packages, make an install step such as `["npm","ci"]` the first check. The settings
page offers it for a project with a `package.json` when the leader has a clone of it.

### Run fewer checks in jobs

A job that changes files runs `checks` too before it finishes, and its prompt lists the commands and
asks the agent to run only the tests for the files it touched and the checks Vespiary does not run.
If all of them take long, give jobs a shorter list in `jobChecks` and leave the full set to the
queue. This fits a project with a script that picks the tests a change needs:

```sh
vespiary merge-queue settings --project demo '{"checks":[["npm","test"]],"jobChecks":[["npm","run","test:changed"]]}'
```

The queue runs all of `checks` before anything lands and never `jobChecks`. So a job runs the
shorter list only if its work can land through the queue alone:

- The queue is on for the branch the work is for, has `checks`, and the project pushes job branches.
- `gitPolicy.delivery` is `branch` or `merge-queue`, not `pull-request` or `rules`, since a pull
  request can be merged on the Git host.
- The job works on a branch that Vespiary named (`vespiary/...`) and starts from the target or from
  such a branch. None of these branches has or had a pull request that Vespiary knows, whichever job
  opened it.

In every other case, and when Vespiary cannot tell, the job runs `checks`. That includes a job that
starts from a commit id, one without a base in a project without a default branch, and every job in
a folder project. An empty or missing `jobChecks` also means `checks`. In a project, an empty list
also replaces the instance's.

If you change the delivery to `pull-request` or `rules` while a job runs the shorter list, Vespiary
pushes its branch but opens no pull request, and an alert says so. Land that work through the queue
or run the job again.

The result of a job that ran the shorter list says so first, `metadata.gateChecks` names the setting
(`jobChecks` or `checks`) and the reviewer is told. Vespiary cannot see a person who merges a job
branch by hand, and nothing then runs the full set, so run `checks` yourself before you do.

Only an admin can change the setting. It comes from the primary's settings, never from the
repository or the job. A satellite gets `checks` with the project, and the shorter list only for a
job that may run it. The checks that [a satellite adds](cluster.md#rules-from-the-primary) run after
the shorter list too.

To clear the override globally or for one project, set it to `null`:

```sh
vespiary merge-queue settings '{"jobChecks":null}'
vespiary merge-queue settings --project demo '{"jobChecks":null}'
```

### Say when each check is needed

In the dashboard, open **Projects** and a project's **Checks**. **Check everything**, the default,
runs every check of the queue before work lands. **Leave out what a change does not need** lets a
check be skipped, and each one then runs **Before every landing**, **When a change needs it** or
**After landing**. On the command line:

```sh
vespiary projects checks demo --leave-out
vespiary projects checks demo --set 'npm run lint=always'
vespiary projects checks demo --everything
```

Vespiary does not know which files a check covers unless the list names them in `when`. **When a
change needs it** relies on the reviewer's judgement, and **After landing** leaves the check out of
the landing without anybody judging the change. [Leave out what a change does not
need](#leave-out-what-a-change-does-not-need) says when such a check runs all the same.

Work that can land without a person, by a standing approval, the orchestrator or an approval of an
earlier candidate, runs every check until you allow one to be left out. That is off for every check.
Under a check that does not run before every landing, tick **Also leave out when work lands without
you** (`skipAlone` in the list). The dashboard asks for your passkey and shows the project and the
whole command. Only the dashboard can turn it on. The command on the server and API tokens are
refused, and both can turn it off:

```sh
vespiary projects checks demo --without-you 'npm test=no'
```

With `=yes` the command says where on the dashboard to do it. A check loses the leave when you
choose another time for it. **Check everything** keeps it for later, so going back from there asks
for the passkey again. The leave is for the whole step: changing anything of a step that keeps it,
such as when it runs, asks like giving it, and so does taking a pattern out of `everything` while a
step is allowed. Where no person looks, a step with `selects` runs its `whole` command, so a write
that stops a command from running whole asks too. A check whose
command leaves `checks` loses it, also when the defaults of all projects drop the command. Only an
owner can change what a project checks.

The choice writes the project's `checkSteps` setting, which describes the checks in `checks`, one
step for each:

```json
{
  "everything": ["test/fixtures/**"],
  "steps": [
    {
      "name": "unit",
      "command": ["npm", "test"],
      "run": "when-it-matters",
      "when": ["src/**", "test/**"],
      "subset": ["node", "--test", "{files}"],
      "tests": ["test/**/*.test.js"]
    }
  ]
}
```

| Field              | Meaning                                                                                     | Default       |
| ------------------ | ------------------------------------------------------------------------------------------- | ------------- |
| `name`, `command`  | A name, and one of the commands in `checks`                                                 | required      |
| `run`              | `always`, `when-it-matters` or `after-landing`                                              | `always`      |
| `when`             | A change to one of these files calls for the step                                           | none          |
| `subset`, `tests`  | The command for some test files, with `{files}`, and which files are tests. Both or neither | none          |
| `selects`, `whole` | The command picks the tests itself, and the command that runs all of them                   | `false`, none |
| `ci`               | The GitHub step that does the same                                                          | none          |
| `shorten`          | A part of the step can be enough                                                            | `false`       |
| `skipAlone`        | May be left out also when no person looks                                                   | `false`       |

`checkAll: true` beside `steps` runs every check and keeps the steps for later. `everything` names
files where a change calls for all steps. Patterns start at the root of the repository: `*` stands
for a part of one name, at most twice in it, and `**` for any number of folders. In `everything` and
`when`, a pattern that ends in a plain name also covers a folder of that name: `src` is met by
`src/a.js`. In `tests`, patterns match files only.

A check without a step always runs, and a step whose check was removed or edited is ignored. Every
check also runs when the list cannot be read, for example after a newer release wrote it, and an
alert says so. The list is a project setting and never read from a branch. Only an owner can change
it, and a change starts the checks and the approval of waiting work over. Set it as `checkSteps` in
the project's `providerOverrides`, and `null` removes it.

### Trying a check before anybody chooses

Vespiary also asks the reviewer about checks for which nobody has chosen a time, if the project uses
the queue, has at least two checks and a person approves its landings, and the check has 10 results
and usually takes a minute or more. Every check still runs; the queue only notes what would have
been left out, and nothing shows on the change. Projects set to **Check everything** are not tried,
nor is a check for which somebody chose to run it always.

After 10 right trials of a check, and no wrong one, Vespiary asks once, with an alert and under
**What is checked before landing**: **Skip it when it cannot matter** sets the check to
`when-it-matters` and takes an owner's passkey, and **Keep running it** ends the question for good.
Only a person answers: tokens and the CLI are refused. The alert ends
while the question cannot be put, for example with the queue off, and comes back when it can. Records are kept for 90 days, so a project
with few changes may never be asked.

### Leave out what a change does not need

With a step on `when-it-matters` or `after-landing`, the queue plans for each candidate which checks
it can do without, runs the others and shows what it did, such as **Left out 1 of 3 checks · right 33 of 34 times**.
What it left out runs after the landing on the leader, or on another node that can lead if the
leader cannot take the project's jobs. With no such node, nothing is left out. A project without a
list, or whose steps are all `always`, behaves as before.

The reviewer of a `converge` autopilot review says which checks the change cannot make fail, and how
sure it is. `after-landing` steps need no word from the reviewer. A step is never left out when:

- the change touches a manifest, a lock file, pipeline files, settings or setup
  files of tests, linters or builds, a file a command names, or `everything`, or
  the queue could not read it;
- the change can land without a person looking at it, by a standing approval,
  the orchestrator or an approval of an earlier candidate, and the step has no
  `skipAlone`;
- the change touches its `when`, or a pattern of its `when` matches no file;
- it has a `ci` name and the queue waits for required GitHub checks;
- it failed earlier in this work, or was wrongly left out for this part of the
  code in the last 30 days, 90 after a second time;
- it failed on the target branch and has not passed there since. Any node's
  failure counts, also a GitHub one of its `ci` name. For a step with `selects`
  and `whole` only a pass of `whole` ends this, and the queue then runs `whole`;
- the change removes one of its test files, or edits one and the reviewer wants
  to skip it;
- it has results for fewer than 10 landed commits, ended without a result since
  it last passed, or has no later result since it was left out, for three days or
  since the run after that landing ended without one;
- it usually takes less than a minute, or picks its own tests without a `whole`
  command.

The queue runs no part of a check: a step for which the reviewer names some test files runs whole.
Results that a satellite reported, or a node since removed, do not count for leaving a step out. The
risks of what is left out add up to at most 10 %, and at least one check runs.

The badge shows a count from history for the left-out check that it says the least about: on how
many of the commits that left the check out it held, also where that was only shown or tried. Below 10
results it says **not measured yet**, and it warns when fewer than 90 % held. The detail gives the
count of each check, and how sure the reviewer is, which limits what is left out.

A left-out check holds when it passed on the commit it ran on, the landed one or the last one of its
batch. For a step with `selects` and `whole` only a pass of `whole` counts, here and as a result of
the step. A step with a `ci` name holds only once GitHub passed it there. If a later commit passes
it and no result of its own came within three days, it counts neither way. A left-out check that the
queue did not run before a landing runs afterwards. It was wrong when it failed the change, or
failed there although it passed before the landing. A failure of a later commit counts against a
landing only if the check has no result of its own, none is still to come and nothing passed in
between. These raise an alert: a failure found after the queue did not run the check, a run after
the landing that ends without a result, and a check that has not run three days after it was queued
or, without a run, after the landing. Until that run reports, the next change can still leave the
check out. Its results count from the time of the landing, so a late pass says nothing about what
landed since.

The queue decides once for each candidate, and the check, the approval and the push read the same
choice. Right before the push it reads the history again: if a check it left out now has to run, or
it stopped following plans, the candidate starts over. The target runs the same checks as the
candidate. These always run every check:

- a batch of more than one job;
- work of a queue that stopped following plans: two left-out checks in the last 20
  landings were wrong. An alert says so, and it holds until an owner changes the
  list of steps on the dashboard;
- work for which no plan could be made. Without a reviewer's plan, such as after
  an agent repaired the work, only `after-landing` steps are left out. The same
  holds for a landing with earlier work that its reviewer did not read, such as a
  follow-up reviewed on its own that lands together with the job it continues.

The request to approve a landing names what was left out. A grant or the orchestrator never approves
a candidate where a step without `skipAlone` was left out, a check that picks its own tests did not
run whole, or a satellite ran the checks of a shortened list. A person does, and an approval of an
earlier candidate does not carry over to it.

A step with `selects` runs its `whole` command wherever no person looks. Without
`whole`, a person approves every landing of the project.

Required GitHub checks are waited for as before: a step with a `ci` name does not
move to GitHub, and the queue runs its command whenever it keeps the step.

The queue keeps 200 plans of a project that landed or proved wrong, and 100 that
have not landed yet.

### Leave checks out of a job's own run

Where the queue checks the work again, a job's author can leave checks out of the run after its
turn. It ends its last message with a block that names them:

````text
```vespiary-plan
e2e: skip 97 No page reads the changed model.
```
````

Vespiary offers only steps that are not `always`, have `skipAlone` and pass the rules above from the
history of checks, and tells the author their names. A step runs all the same when the change
touches its `when` or its tests, `everything`, a manifest, settings of a check or a file a command
names, or when it ran before in the same run. Without the block, or with one line that cannot be
read, every check runs. The job records what it left out, its reviewer is told and the queue decides
again for itself.

### Sign candidates

Signatures are required by default. The queue signs its candidates with the key of the project's
[profile](cli.md#git), whichever node makes them, and the leader checks the signature before the
checks run. If it is missing or from another key, the entry fails and names the node. With
`requireSignature` off, each node signs with its own signer as in other jobs.

For a `signer` profile whose key only the primary's signer holds, the primary signs the commits of a
candidate that applies cleanly, for whichever node builds it, and builds the others itself. A
primary that is drained or has a job limit of 0 still builds those that need only Git, such as a
candidate with a repaired conflict. It runs no command of the project then: an entry whose files a
`regenerate` command has to write fails and says so. To land it, let the primary take jobs, or turn
off `requireSignature` so that another node builds it with its own key. With `agents` switched off
on the primary, an entry that the primary would have to build fails as well. [Git accounts and
signing](security.md#git-accounts-and-signing) says what the primary checks before it signs.

Keep speculative group size at 1, the only supported value. Configured bases
remain protected from ordinary job pushes even if the queue is off.

### Let agents propose checks

Agents read your instructions, but nothing makes them follow "run `npm test` before every commit". A
check does. So every job that writes code is asked to propose, with
[`propose_checks`](mcp.md#approvals), what the instructions, a memory, its prompt or a hook
configuration ask for. If the project has no checks yet, it proposes the repository's own test and
lint commands.

You get one [decision](decisions.md) for the project. It shows each command, the setup command if
the project has none, and where the agent read it. Nothing runs before you answer:

- **Add checks** needs an owner's [passkey](security.md#sensitive-actions) on the dashboard.
  Vespiary runs the setup command and the checks once on the base branch. If all pass, it adds them
  to the project's checks. The project then has a list of its own, so later changes of the checks
  for all projects do not reach it. Work in the queue [starts over in its
  place](#change-the-settings). The setup command becomes the project's own and runs before every
  job. Reviews use it too, in place of the [install without
  scripts](design/project-sources.md#security) of `reviewInstall`. If a check fails, cannot run or
  takes too long, nothing is added, and an alert names it and links to the run. A run that a restart
  or the network ends early starts again, up to three attempts in all.
- **No** changes nothing.

Nobody is reminded of the question. It ends after a day, and a later job may ask again. Once you
answered, agents cannot ask about these commands again, except with another setup command if the run
failed, and if the run never got a result, for example because somebody cancelled it. You can still
add them by hand.

This works for every project whose jobs can write, also with the queue off: jobs run the checks
before their commit [either way](review-convergence.md#completion-checks-and-moving-bases). A folder
that is not a Git repository has no such jobs.

## Queue and review

[Review autopilot](review-autopilot.md) submits the latest pushed work with the review id and exact
approved commit. Its read-only reviewer uses the [reviewer
contract](review-convergence.md#reviewer-contract) or the [strict verdict format](review-prompt.md),
depending on the review mode. A new review or a changed branch invalidates the old decision. The
latest successful read-only review must approve that commit, or somebody with `manage` in the
project must [accept its findings](review-autopilot.md) with a [passkey
confirmation](security.md#sensitive-actions) or their [own
token](review-convergence.md#release-policy). Automatic triage alone cannot approve a
changes-requested review for the queue. Before landing, the queue checks the decision and that
person's current rights again. Integration, checks, signatures and landing authorization still
apply, and the original verdict still counts for a standing approval. You can also request reviews
yourself.

If you already accepted findings in the dashboard and the queue is empty, run `vespiary merge-queue
add <job-id>` for the reviewed work. This uses the recorded owner decision without filing the
follow-ups again. If the owner, review or commit can no longer be verified, request a fresh review.
Acceptances recorded by earlier versions stored no passkey confirmation, so they need a fresh review
too.

Approved work joins by itself only the queue of the branch the job was built for, and accepting
findings for landing needs automatic enrollment on that branch. The branch is the job's
`--base-ref`, or the project default recorded when the job was queued. A missing base stays unknown
even if the project later gets a default. A fix, follow-up, sub-job or new run of succeeded work
inherits the branch. It is unknown when the recorded checkout and the original branch disagree, or
when you name another base than the source's, so that work waits for a person. A sub-job or a new
run queued under the branch's name keeps it after you remove its source from the history. A fix, a
follow-up and a run on the same commit wait for a person then. The name a node reports for its
checkout counts only when it is a spelling of the job's own base. If `--base-ref origin/main` checks
out the literal branch `origin/main`, the job is built for `origin/main`, and for `main` if checkout
falls back to tracking `main`. Older runs with that shorthand need checkout evidence to identify
their branch. For work stacked on a job branch or commit, Vespiary follows the earlier jobs in the
project. When a published job branch becomes the project default, fresh work on that default uses
its own queue. An implicit queue normally uses the branch name from a qualified project default. A
queue that an earlier release stored under the qualified spelling keeps its address and entries
after upgrade, also when the checks changed. For a default written as `origin/main`, the worker
prefers the literal branch `origin/main` on the host, and the queue serves `main` when the host has
only `main`. If the selected branch changes, new review series use it. Entries on the previous
branch keep their queue and can still be managed there, and moving work to the other branch takes
choosing and confirming that target. While the first host check is pending, approval shows that
Vespiary is verifying the target, and the landing alert follows enrollment. If the branch is unknown
or the queue does not serve it, the work stays reviewed, and the job and review say why. There is no
landing alert and no need to port the work. When you select review follow-ups for one job, choose
work from one known branch. Automatic clean-up groups follow-ups by branch and leaves those with
unknown bases open. Both apply to Git projects and to path projects with a default branch.

`mergeQueue.queueReviewedWork` decides whether a project's approved work joins by itself. The
**Queue reviewed work** button (a list) at the head of the queue sets it, as do `vespiary
merge-queue automatic` and `vespiary merge-queue manual`. With more than one queue, for several
target branches or because an earlier queue still has entries, the switch counts for that branch's
queue only and wins over the setting there. Without a setting, work that autopilot approved joins,
and work from other reviews follows the global default, which is off. An older `review.autoQueue:
false` keeps autopilot's work out until you remove it. For a project with one target branch, using
the switch removes it.

Choose **Add to merge queue** on the job page to add work yourself. To add work to another branch,
read the warning and confirm the target: on the CLI with `--base <branch> --confirm-base`, in the
API and `merge_queue_add` with `base` and `confirmBase: true`. This only adds the work. A person
must still approve the tested candidate. Existing entries stay in their queues and show the same
warning. A standing grant cannot land work built for another branch or an unknown one.

Agents can use `merge_queue_add` to add, reorder or remove work in their project. Removal needs
confirmation, and an approved MCP removal removes that exact entry. It cannot remove a newer review,
even of the same commit. If the entry changed, dismiss the stale request and check the queue again.
`merge_queue_list` shows queues. Owners can pause, resume, retry and revoke with
`merge_queue_manage` from a client on the server, such as `vespiary mcp`. Like the API, it refuses a
token.

```sh
vespiary merge-queue add j_first --base main
vespiary merge-queue add j_second --depends j_first
vespiary merge-queue ls
vespiary merge-queue ls --json
vespiary merge-queue up j_second
vespiary merge-queue pause demo
vespiary merge-queue resume demo
```

The list shows what is next, in progress and blocked with reasons, the other members of a batch, how
often the queue tried and the job that works on each entry, such as `[Fix running, 4 min · j_fix]`.
`--json` has complete records with history.

**First in line** names the job the queue is working on and says what it needs. A job that steps
aside for a person gives way to independent work. The CLI and `GET /api/v1/merge-queue` show the
same information in `front.id` and `front.text` when there is a first job.
Row positions follow dispatch order. Entries that land in one batch share a position.

A required check can be queued, running or still to report. Minutes queued start when Vespiary
first sees that run queued on the candidate or batch tip. For the first 30 minutes the entries
behind are not prepared, so that the first one's check gets the next runner; after that they are,
as before. While it waits, the leader samples
the number of queued GitHub Actions workflow runs in the repository at most once a minute for
that run. The count includes other branches and runner labels. It cannot tell how many jobs
are ahead on a particular runner. Without Actions read access on GitHub.com, or if the read
fails, the backlog shows as unknown. Opening the page makes no extra requests to GitHub.

The dashboard has the tabs Active, Waiting, Landing, Failed and History. Active shows only what
moves or needs someone. Failed work is in the Failed tab only, where **Retry all** and **Remove all
failed** change it all in one confirmed request. Entries that need reconciliation also show in
Active and are not part of it, and **Retry all** leaves out work whose fix is still open. The CLI
has both for a project.

A failed entry whose fix or repair is queued or running shows in Active as `repairing`, in the
dashboard, CLI and API, and the two commands below leave it alone. It returns to Failed if that work
ends without success.

```sh
vespiary merge-queue retry-failed demo --base main
vespiary merge-queue remove-failed demo --base main
```

A selection covers every page of its tab until you change tabs, and the address remembers tab, page
and page size. Each row has the work with position, age and priority, the status with its reason,
and the commit with CI, review verdict and landing approval. A failure says what went wrong and what
to do next. While a job works on an entry, the row links to it with its progress, such as **Fix
running, 4 min** or **Checks failed**, and the tries, such as **Try 2 of 4**. **Retry**, **Remove**,
**Approve Land** and **Check remote history** show when they apply. If another try would only fail
the same way, the row offers **Queue fix** instead of Retry. The menu at the end of the row moves an
entry, changes its priority, queues a fix or opens the review and logs. Drag the handle of a waiting
entry, or focus it and press the up or down arrow. Hover over or select an underlined status for the
original message and tested commits.

An entry gets one fix job, and **Retry** is refused until that job fails or is cancelled. If the fix
goes on in another round or its review runs, the row links to that job. To try the fix again, open
it from the row and choose **Run again**. With `queueFixOnFailure` the queue also starts fix jobs
for other failures. A stopped conflict parks when `parkStoppedConflicts` is on or `conflicts` is
off, even then. A result that a review refuses and no repair wrote stays for a person. The queue
stops after `maxRepairAttempts` fixes of the same work (default 4, at least 1). When a local or
required check failed the work, it stops after two, or one if `maxRepairAttempts` is lower. The
alert for the failed entry names the fix jobs that tried. You can still queue another.

A failed required GitHub check gets such a fix only if the code is the cause. The queue first asks
GitHub about the candidate's failed job. Only runs of this repository that a push started count.

| Cause                                    | What the queue does                                                                                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GitHub did not start the job over a bill | Tells you                                                                                                                                                                                  |
| The runner was lost                      | Runs the checks once more, then tells you                                                                                                                                                  |
| GitHub does not say                      | A read-only job with a cheap model reads the log and answers `code`, `flaky`, `machine` or `account`. Only `code` starts a fix, `flaky` runs the checks once more, anything else tells you |

To run the checks once more, the queue builds the candidate again. Where the candidate is the
reviewed commit itself, GitHub does not run again, so the queue tells you. The job that reads the
log gets no access to GitHub or Vespiary, and the fix job never sees the log. The queue starts at
most three such jobs a day in a project, apart from the three of [CI repairs](ci-observe.md), and
they count towards the 16 jobs a day there, whether or not that switch is on. A required check that
is no GitHub Actions run of a push, such as an app or a commit status, gets no automatic fix. The
queue also tells you when it cannot find out within six hours, or when a node of another Vespiary
release held the search back that long. **Queue fix** and **Retry** stay yours at any time.

A fix starts on the current target and is told where the approved change is and what stopped it. It
runs with the review settings' fix model, or else the original job's, at that job's priority. Its
result needs its own review.

History lists the newest departures first and says whether work landed, was already on the target,
was replaced or was removed. An earlier failure is in the status details. Who removed an entry comes
from the audit log, so older rows can lack it.

If the queue does not take newly approved work, owners see **Approved, but not queued** with the
reason on the job page and above the queue. The note goes away when the work is queued, another
review of it finishes, its pull request is merged, or after 30 days. The queue does not try again by
itself, so choose **Add to merge queue** once the reason is gone.

A newer approved fix or rerun in the same review series replaces the earlier job in that queue, even
on its own branch, without a removal request. Dependencies follow the replacement, and the old row
links to it in **History**. The replacement needs its own checks and landing authorization. A
matching title or a job's claim to be a rerun is not enough. When a change of the hosted default
left an earlier lane in place, an approved replacement whose checkout still identifies that lane
follows the earlier entry there, under that lane's enrollment setting. The replacement also covers
the older reviewed range only when its review starts at the exact head approved before it, and that
approval has neither expired nor been revoked. A removed entry no longer lands on its own. A fix
that continues that exact job and commit can still use its approval while the queue has the record.
It then inherits the entry's prerequisites and follows any replacements they got meanwhile, and jobs
that depended on the removed entry wait for the fix. With `keep`, the approved commits can land
together even if the earlier one never reached the target. Commits between two reviews never join
the range. The queue checks those approvals again right before the push. It keeps the replacement
history, even when jobs enter out of creation order, and honors an earlier **Keep parked** decision.

Dependencies must already be queued and land first. The queue fast-forwards to the reviewed head,
keeping the original commits and signatures, if the head contains the base, the reviewed range
starts at or below it and required signatures verify. Work that needed another review round never
fast-forwards. Otherwise the queue uses the configured method: squash (the default), rebase or keep,
which keeps both parents.

`preparationConcurrency` (1 to 16 per base, default 2) lets a second independent job prepare on the
first candidate's exact SHA while its checks run. If that commit lands, the second job keeps its
results. If the first job fails, changes or leaves the queue, the followers start over without
spending retries. A follower that fails to prepare is tried again only when the first job lands or
its candidate changes. Set 1 to turn parallel preparation off.

To give the first candidate priority, Vespiary holds back new speculative integrations on that
branch while GitHub reports a required check as queued. Preparation can resume when the check
starts. Existing jobs and [batches](#land-entries-in-batches) continue. GitHub still assigns
runners. Vespiary does not reorder, rerun or cancel other workflow runs for priority. The separate
[cleanup of obsolete runs](git.md#queued-github-actions-runs) keeps runs in repositories with
required checks.

Without test readers, the queue checks the candidate first. If it passes every check, the target is
not checked and the entry has no baseline. If it fails, the queue checks the target's tip too, to
tell a new failure from one the target already has. That second run can be on the same node, so with
`allowBaselineFailures` a check must not leave behind anything that makes the next one fail. With
`pauseOnRedBase` it checks both for every entry, the target first, so a landed commit is checked
once as a change and again as the new target.

Check jobs record results for the exact commit they tested. A check that picks tests by what
changed, such as `npm run test:changed`, runs fewer on a candidate than on the target, and the queue
then lands work without the full set. Give it the full list.

Jobs the queue starts do not count against the project's job spawning limits. The queue has its own
limits for retries, repairs and batches. With baseline failures allowed, a failing check without a
reader needs the same exit code and output fingerprint on both commits. Variable output may prevent
a match, so inspect both logs.

A check that could not run on the candidate never passes, whatever the base does: its command is
missing or not executable, or its Node.js packages are not installed. The reason names what is
missing. If the base can run the check, the change is at fault. The queue knows a missing command by
exit code 126 or 127, and by the messages of `make`, `node --run`, pnpm and Yarn. With other tools
that hide the exit code, such as `npx`, it is a normal failure.

Set `waitForRequiredCI` (default false) to wait for protected GitHub.com status checks before asking
for a per-entry approval and again before pushing. The queue reads every page of check runs and
commit statuses for the candidate or batch tip, and reports incomplete results and retries.
[Observe CI](ci-observe.md) shows job and branch activity apart from this, so optional workflows can
still be queued when a change lands.

The queue combines the required status checks of classic branch protection and all active rulesets
for the base branch. If a rule names a GitHub App, that app must report the check. If either source
cannot be read, the queue cannot confirm that CI passed.

A protected check passes as it does on GitHub: a run that ends as `success`, `neutral` or
`skipped` counts, so a job that a workflow skips passes too. A check you name under
**Required GitHub checks** passes with `success` only. This holds for standing and automatic
approvals and for [the orchestrator's](#allow-the-orchestrator-to-approve).

If classic checks are disabled and no ruleset names a check, add a required status check to a
ruleset or classic protection for the branch. To let a person land without required CI, turn off
`waitForRequiredCI`. A standing approval always needs at least one required check.

### Compare individual tests

`checkReaders` compares single tests, for commands that always run the same suite. Match the exact
argument array in `checks` or `jobChecks`. For Node's built-in JUnit reporter, set these merge queue
fields:

```json
{
  "checks": [["node", "--test", "--test-reporter=junit"]],
  "checkReaders": [
    { "command": ["node", "--test", "--test-reporter=junit"], "reader": "node" }
  ]
}
```

Use `junit` for other runners: write one complete JUnit XML document to stdout and nothing else,
with a file on each case or its suite, a name and a failure message where applicable. If a script
writes the report to a file and prints it, delete that file first, or a crashed run prints the old
one. Run `node` directly or with `npm test --silent`, because npm prints a header. Node also has to
report its final totals. Keep progress output on stderr. A command can print up to 16 MiB of XML
with up to 50,000 test cases. A job keeps up to 950,000 bytes of comparison evidence across commands
and attempts, which fits a target, a final run and a retry of 30,000 tests with 300 typical failures
each, less with long names or paths. A report over a limit is discarded in full. A node also drops
the reports of a result that does not fit one request to the primary.

Vespiary keeps full SHA-256 fingerprints of each failure's identity and message, and 48 bits per
test identity to see which tests ran or were skipped. It rejects duplicate keys within a report and
checks a full digest of all identities when the sets of keys match. When the suite changes, a
collision across runs could still hide a replaced test. The comparison relies on the runner and node
to report honestly.

If the target has no readable report, or one too big to keep, the check is judged by exit code and
output, as without a reader, and so on nodes with an older version. A report is unreadable if, among
other things, two tests have the same name, a Node test with subtests fails, or Node prints an
`Error:` diagnostic such as a missed coverage threshold. If the target has a readable report but the
change does not, the change stops.

A report does not list everything that can go wrong. Node's reporter leaves out a failing `after`
hook of a `describe` block and an exit code set after the tests of a file that already has a
failure. A command that runs more than its tests, such as `a && b`, hides what comes after a failing
test. Read the log before you approve a known failure.

With a reader, the queue runs the target first, even if the candidate passes, and a passing
candidate does not need that run to succeed. It compares files and full test names, ignoring
checkout paths and temporary directory suffixes in messages. Losing or skipping a passing test, or
running fewer tests, blocks the change. A new failure or a different message gets one retry of the
full command, if Git can verify that the test file is tracked and unchanged. A pass on retry is
marked **flaky**, while the first failure counts for added or edited tests. A candidate with only
flaky failures passes, so a standing approval covers it.

With `allowBaselineFailures` and without `pauseOnRedBase`, matching failures can go to a person's
approval. A standing grant alone never covers them. Each known failure gets one follow-up per
project, command and test with the target commit. Owners get an alert on the first report, and the
project's known problems show the count and the first and last report. These failures start no
repair or fix job. After 10 new ones from one job, one alert counts the rest.

### Place in the job queue

The jobs the queue starts to land an entry go before other jobs, whatever their priority and the
position the Queue page shows:

1. Integrations and conflict repairs, with their lightweight review, are first. If one does not fit in
   a node's free memory, the node starts no other job behind it until it does.
2. Check jobs are next. While other jobs wait, each node gives them every second turn at most, so
   they cannot keep its slots.

Repairs of failed checks, their reviews and the queue's own fixes take turns with other work like
check jobs, whatever their priority. A fix that a person queues keeps its normal place. No job of a
person, a token or an agent can get one of these places. Nothing stops a running job, so an
integration still waits for a free slot.

## Land entries in batches

Set `batchSize` from 2 to 16 to test and land several entries together. The default, 1, turns
batches off. The first entry waits up to `batchWaitSeconds` (0 to 3600, default 60) for more work.
Work already waiting joins one entry at a time, each with its own integration job, even if that
takes longer. The checks start once the batch is full, nothing else waits, or as many entries as the
batch size could not join.

```sh
vespiary merge-queue settings --project demo '{"batchSize":4,"batchWaitSeconds":0}'
```

With these settings a busy queue can check up to four entries together without waiting for new
arrivals. For both batches and parallel preparation, the queue compares reviewed paths with those
of all the members already selected. It prefers the first eligible change at the same priority
with no known path overlap. Changes to the same file or to a path inside another change's file
count as overlap. Files in the same directory can still be independent. If the next change has
no path list or all choices overlap, the queue keeps its order. Changes to different parts of a
shared file can still land together. The queue gets the paths from its existing comparison with
the target, for changes of up to 500 files.

An entry can join if its dependencies landed and its change applies cleanly on the members before
it. Work that conflicts with a member, needed a repair or was returned from an earlier batch lands
on its own. If a standing grant covers the first entry, only work the same grant covers can join.

Every member keeps its own candidate, built on the one before. The checks run once on the last
candidate, which contains all members, and once on the base if that fails. One push lands them all,
each with its own commits, message, author and job trailer. Before the push the leader repeats the
review, approval, range and signature checks for every member and compares what each adds with its
reviewed change. One decision never covers another member. Work that needs a person never shares a
batch with work that does not, and a batch lands only when each member is approved. If only some
are, they leave it and are tested again without the ones that [still wait](#while-work-waits).

If the checks fail, or cannot run on the tested commit although the target can run them, the queue
tests shorter parts of the batch to find the first member that breaks them. The members before it
land. That one returns to the end of the queue with the reason and runs alone, where it lands, is
repaired, uses its own retries or fails. The members after it start over without spending retries.

With `pauseOnRedBase`, a failing base pauses the queue with all members still waiting, even if the
change on it would pass. The queue shows the reason and sends one alert. Fix the cause, then select
**Resume**. Without it, a failure that the base has too only counts if `allowBaselineFailures` is
false or the command could not run. Each entry then fails with a reason that names the target or the
command.

If a member is removed, replaced or loses its approval, the members before it are tested
again and the ones after it start over. If something else fails before the push, only the
member at fault runs alone, or every member does if the queue cannot tell.

## Repair failed checks

When only commit message checks fail, the queue can rebuild a candidate once without a model, even
with no agent repair attempts. It recognizes local commands and required GitHub checks named for
commit messages, commit subjects, Conventional Commits or commitlint. It tries Conventional Commits
for plain generated subjects and runs the project checks again. A second failure stops the entry. A
check hidden inside a general test command follows the usual repair policy.

Set `gateRepairAttempts` from 1 to 5 to let an agent repair work that fails the project checks. With
0, the queue parks the entry. A new installation starts with 2, and an upgraded one that already
held data keeps its setting, 0 unless you changed it. Only new failures that check jobs report start
a repair. If `allowBaselineFailures` is false and the target fails one of the checks too, the entry
parks, because no repair could pass. Entries that needed a conflict repair use `maxRepairAttempts`
instead.

```sh
vespiary merge-queue settings --project demo '{"gateRepairAttempts":2}'
```

The agent starts from the failing commit with the failed commands and the end of their output, on
the fix model of the project's review settings or else the original job's. Other entries keep
landing meanwhile. Before the commit, the repair must pass the checks that passed on the target,
like any other [job](review-convergence.md#completion-checks-and-moving-bases). If it still fails
after two repair turns, nothing is pushed and the attempt is used. The executor folds the repair
into a single commit on the tested base with the approved message and author, so the failing commit
never reaches the target.

A separate read-only reviewer then checks the whole change in that exact commit, including that
nothing approved is missing and no test was weakened. `requireLightweightReview` does not waive this
review. An approved repair replaces the original entry and goes through the queue like any reviewed
work. If the target did not move, the reviewed commit itself lands. Set `autoLandAfterRepair` to
false to decide on each repair. A [repair of red CI](ci-observe.md#let-vespiary-repair-it) is not
one of these: it is [work that Vespiary started by itself](#work-that-vespiary-started-by-itself).

The repair keeps the author, requester and age of the original approval, so a standing grant or
`staleDays` covers it only if it covers the original too. Work that continues a repair keeps these
limits, so it also needs the decision the repair waited for. Another round of the original does not,
unless it contains the repair. **Queue fix** on a repair starts on the current target, so its review
covers the complete change.

Until the push, the queue also checks the original again. If its review is revoked, another fix
round starts or its branch moves, the repair leaves the queue. If only the repair is revoked, the
original returns with the attempts it already used. Issue comments and the approval alert of the
original follow the commit that lands. Only the queue can add a repair.

A rejected repair counts as an attempt, and the next one starts again from the approved
change. A reviewer that stops without a verdict is replaced once. When no attempts are left,
the entry fails with the last reason and the queue asks the owner to inspect it. **Retry**
starts with a full number of attempts. Removing an entry stops its repair.

## Automatic replay and conflict repair

With **Conflicts** on (the default), the executor applies the complete reviewed range to the current
target. A squash keeps the approved tip's message and author, rebase replays each linear commit and
keep uses the resolved tree with both parents. Keep refuses work whose reviewed range starts at a
commit the target does not contain, because the merge would add unreviewed commits. With conflict
repair on, the queue then requests a separate fix against the target for a new review, under the
same limits and `parkStoppedConflicts` setting as other conflicts. The original approval never
authorizes the missing parent. You can also land that parent first. If the reviewed range changes
after a candidate was built, the queue refuses to land it, and **Retry** builds a new one. The queue
cannot land work with a Git older than 2.43, on the leader or on a node that runs its jobs ([Git
version](deployment/bare-metal.md#git-version)).

Set `conflicts` to false to park conflicting work instead of repairing it. The executor still
applies only the reviewed range, whatever the merge method, and a squash keeps the reviewed tip's
author and date with the job's message and trailers. **Queue fix** starts a job that resolves the
conflict and needs its own review. The failed entry stays until the approved fix replaces it.

### What may land

Only what a review has seen may land. The queue compares the change from the current target to the
candidate with the reviewed change, file by file and line by line. Both must add and remove the same
lines in the same order, including punctuation, spaces, repeated lines and the final newline. File
modes, renames and binary files count too. Only line numbers and unchanged lines around a change may
differ.

- If both are the same, the work lands under the approval it has. A part of the reviewed change
  may be missing if the target has exactly those lines in the same place by now.
- If anything differs, or the queue cannot tell, the exact result gets a lightweight review
  first and lands only if that approves it.
- With **Conflicts** off, or if the result is too large for that review, the queue asks you
  instead. The entry names the files that differ. Choose **Queue fix**, or submit the change
  on the current target for a new review.

The queue builds every candidate from the last version that the work and the target have in
common, so whatever the target changed later always stays.

Work that Git can apply cleanly lands without another review, except in these cases:

- The work merged the target, and the target then changed or took back lines of a file that the
  work also edits. The review showed lines that no longer land.
- The work merged the target and changed lines that arrived there after the review started. The
  review did not show those lines.
- The target moved a line that the work deletes or moves. Git's merge would silently leave the
  reviewed deletion out. If nothing else would land, there is nothing to review, so the entry stops
  and asks you.
- The target renamed a file that the work changes, or Git moved a change to a similar file. A
  change that was reviewed in one file never lands in another without a review.

A file the work never edited only holds what it merged from the target. The target can change or
take back such a file without another review, because nothing of it lands.

The queue does not judge why work makes a change. If the target deleted a line and restored it, and
separate work deletes that line on its own, the reviewed deletion lands. The same goes for work that
carries its own copy of a change the target took back, for example after a cherry-pick or squash,
even under a new file name. If the work was built on the target's deletion, the restored line stays
and the result gets another review.

The comparison shares some limits with Git's own merge:

- Git recognizes renamed files by similar content. Files that both sides renamed and largely
  rewrote can end up side by side. If the target swaps the names of two similar files, a change
  lands in the file that now has the reviewed name.
- An equal line that both sides add at the same place lands once. If both wrap the same lines in
  a new block, one closing brace can be missing. Configured checks find that.

### Stacked on work that was never pushed

Work can start on another job's branch. If that branch was never pushed, its review compares with
the commit Vespiary [recorded for the job below](security.md#agent-user) and does not cover the work
below. The landing request says `This work stands on work that has not landed` and names the job.
Until the queue landed that job, or it has an approving review of its own that a [standing
approval](#standing-approvals) would accept, no standing or automatic approval lands the upper work,
so a person has to approve it. A review that a job or API token asked for does not count. The same
holds for what the lower work stands on.

### Work that starts above the target

A job that continues another job's work starts on that work, and a satellite reports where its job
started. Where the target lacks the changes of that start, the review can read more than lands,
because only what follows the start lands. A standing, automatic or [orchestrator
approval](#allow-the-orchestrator-to-approve) lands such work, or a check repair of it, only if
the work below has an approving review of its own that such an approval would accept and is not in
the queue for that branch, and so on down to the target. Else a person decides, and the request
names the commit. Approving it lands only what follows that commit.

Work below that the queue holds does not count, approved or not: its entry failed, was removed,
still waits, or landed and the target has changed those lines since. Approved work that was never
in the queue for that branch does count, so the upper work can land without it.

To need no person, review and land the work below before the work on it is queued. An entry that
already waits for a person keeps waiting. The queue compares the start when it builds a candidate,
so a candidate that an earlier release built also takes a person.

### Work without a known range

The queue lands only commits a review covered. The range starts at the commit the reviewer compared
against, which for a separately reviewed fix is its own checkout of the target. The queue parks an
entry with **Cannot establish the reviewed range** when the job has no recorded starting commit, the
reviewed head does not contain it, or consecutive reviews changed the same files. Queue a fix or
submit the complete change for a new review.

Work approved after an earlier round was rejected lands as a single commit with every merge method
and never by fast-forward, because the commits below can contain rejected content. This covers later
rounds of a review loop and separately reviewed fixes, those from **Queue fix** included. If you
merge a separately reviewed fix on the Git host yourself, remove its entry: the queue cannot confirm
that it landed.

Before each push the leader repeats the comparison, also for a plain fast-forward. Only files whose
exact result had a lightweight review may differ. A rebase must preserve the author, date and order
of the reviewed commits, and without such a review each commit must make the same change as its
original. It may leave out only commits that the target already has or that change nothing there.
For every method the leader checks [commit addresses](security.md#peoples-own-git-accounts) against
each entry's reviewed range and the project profile.

A rebase or squash can correct a subject Vespiary wrote, using the job's signing settings. The job
trailer must match a job in this project that recorded creating that exact commit. The leader plans
each replacement before the checks and verifies the exact subjects on a rebase. Other commits keep
theirs. A candidate that needs a correction cannot fast-forward to the original branch. Keep
preserves the original messages.

### Resolve conflicts

Open **Conflict in N files** in the dashboard's merge queue to inspect a repair and its review.
Expand a file to compare each conflict. Blue marks target lines and amber the incoming work. In the
resolution, **Target** and **Work** label matching lines, **New** marks lines found on neither side
and shared lines are unmarked. The diff below shows what changes on the target.

When both sides add complete entries to the same Markdown list, such as a changelog, the queue keeps
the target entries first. If these are the only conflicts, all in existing regular non-executable
files, and the result matches the reviewed change, it needs no lightweight review. Checks and
landing approvals still apply, and the queue verifies each rebased commit and the reviewed change
again before pushing. It still gets lightweight review when conflicting entries contain link or
image reference definitions, or the combined document changes how a reference resolves on either
side.

Two entries that end with the same wrapped line still count as a conflict. Other rule resolutions,
also beside list additions, go to lightweight review. The queue applies its rules even when the
project has no checks.

An agent can write the text for other conflicts, but only if the project has checks to test it.
Without any, the entry stops and names the files, such as **Conflicts with main in src/a.mjs. Queue
fix starts a job that resolves them.** Configure a check and choose providers allowed to see the
project's code, for example in the project's `mergeQueue` override:

```json
{
  "checks": [["npm", "test"]],
  "repairModels": ["codex:gpt-5.4-mini", "claude:claude-sonnet-5-6"],
  "maxRepairAttempts": 2,
  "requireLightweightReview": true,
  "autoLandAfterRepair": false
}
```

Git tries the changes first. The executor can combine Markdown list additions, with their wrapped
lines and nested items, and migration registrations, renumber colliding incoming migrations and,
with oxfmt installed, recognize reordered imports or equivalent formatting. For conflicts in
generated files it starts with the target version, and a separate executor job runs the configured
commands. It rebuilds a conflicted `package-lock.json` before the project's setup, which may need
it. Only declared tracked outputs enter the new commit. The default `regenerate` rules cover the npm
lockfile, third-party notices and API docs. Replace the list with records such as
`{"paths":["docs/index.md"],"command":["npm","run","docs:index"]}`, and use commands only on
repositories you trust.

When a replay exceeds the repair budget, the error shows the hunk count, report size and number
of distinct files. The limits are 64 hunks and 60,000 characters of serialized JSON across the
replayed commits. Even one hunk can exceed the size limit. The report includes the original text,
both edits, nearby lines, any resolutions and the description of the change. Raising
`maxRepairAttempts` does not raise either limit. Split the work or use **Queue fix** for a new
review.

The executor resolves conflicts only in regular files of up to 2 MB, and refuses links and files
with a second name (hard links). It puts a new file with the same mode in place of the old one.

An empty model list inherits `swarm.mergeQueue.repair.models`. Otherwise the order starts with
inexpensive Codex and Claude models with available accounts, then the first preferred model of each,
then the original worker. Up to `maxRepairAttempts` answers (default 4) are judged, each by the next
model of the list, and the last attempt goes to the last model, so list the strongest one last. Once
the list ends, its last model gets the remaining attempts. A model that could not run costs no
attempt, nor does an answer that let a rebase reach its next conflicting commit. If the whole result
is refused, the next attempt starts again from the first conflict. If no model could run at all, the
queue tries again shortly. It picks the first distinct review model from the same list, skipping
unavailable workers, so include at least two independent models. Writers and reviewers come from
models that a node with job slots can run: installed, signed in and matching the project's labels,
those a node can run now before those waiting for one that is offline, draining or at a usage limit.
If no node can run a model for the next step, the entry stops and says so, and no queue fix starts.
Sign a node in, or add a model that one can run, and retry. The job that looks for the cause of red
CI is picked the same way. Each writer and reviewer must report a single model in usage that matches
the selection. The Haiku helper of Claude Code is set aside only where the selection names a Sonnet,
Opus or Fable model, and the reviewer must still differ from it. A model that Vespiary fills in for
cost records does not count. While lightweight review is on, the queue skips listed models that
could never pass it, such as Ollama, opencode, Copilot and Grok ones. An answer whose model usage
does not confirm goes to the next model, and an unconfirmed or failed reviewer is replaced. Failed
attempts still count after a rebuild on a moved target. The queue recognizes versioned Claude and
Codex models in its catalogue, and Claude family aliases count with their releases. Local tags such
as Ollama's `latest` and `8b` can name the same model, and without a runtime digest cannot prove
independence. If the queue cannot verify the models, select supported models that report usage and
retry integration. Set an explicit order to control cost and disclosure.

No local model repairs anything unless you choose one. Set `mergeQueue.localRepairModel` to
`ollama:<model>` or `mlx:<model>`, for all projects or one, and it gets the first attempt, before
the list above. Empty or unset means off, and `""` in a project turns off the global one. In the
dashboard it is **Local model for simple conflicts**. While `requireLightweightReview` is on, the
default, a local model is skipped like any model that usage cannot confirm. With it off, only the
project's checks test the local model's answer. Older cluster members refuse a setting they do not
know, so update every member before you set it.

When the target moves after a person or grant allowed a repaired candidate to land, the queue can
reuse the writer's exact answers on the same entry. The reviewed head, fork and repair settings must
match, and every open hunk in a round must match in path, base, both sides and surrounding lines. If
equal hunks got different answers, a model answers again. Git rerere stays off. The audit records
`merge.recall`, and those answers spend no model attempt.

The executor validates the answers again. The new candidate goes through checks, any required
lightweight review independent of every writer, and a new landing decision or a valid grant. The
queue rebuilds with the usual repair models, and skips recall for the rest of that head, if a later
round cannot be recalled, an answer lands in the wrong hunk, review fails or finds no slot in time,
or checks regress. That includes the GitHub checks the landing waits for, unless they fail on the
target too. If only a commit message check fails, a person has to look, because other answers cannot
fix it.

Workers run in scratch without a checkout. They receive the unresolved hunks, nearby lines, commit
messages, a diff summary, the messages of the target's commits to the conflicting files and, after a
refused attempt, why. The executor accepts ordered replacements only inside conflict boundaries, and
rejects one that restores a line the target removed or that belongs to an unlanded parent. The queue
checks each answer for lost work before it starts another integration job, and tells the next writer
which hunk failed. Each worker has three minutes to start and to answer, then the next model takes
over. If the lightweight reviewer waits more than 15 minutes for a slot, check model availability
and retry integration. Replies over 16,000 characters or 32,000 reported output tokens fail
verification.

For a rebase the queue compares every commit as well as the complete result, because each commit
lands. Unless lightweight review is off, a result that differs or had a conflict beyond verified
list additions needs an exact `APPROVED` verdict from a read-only worker, which gets the reviewed
change, the target's later changes and the result for each of these files. Checks run on the target
and the candidate as usual, and the audit links the original review to the tested SHA.

`autoLandAfterRepair` lets an existing standing grant apply to equivalent patches without conflicts
and to the exact commit the lightweight review approved. With that review off, conflict repairs need
a decision. Set `autoLandAfterRepair` to false to require one for every repair.

For a queue fix, review autopilot prefers the configured reviewer if its model differs from every
writer in the fix rounds, helpers included, and otherwise looks through fallbacks, available
accounts and preferred models. A pinned reviewer account stays. Without a suitable alternative, the
usual reviewer can still review the fix.

A standing grant takes the result of a queue fix job, or of its later rounds, only if
`autoLandAfterRepair` is on, the project has `checks` and usage shows that the reviewer ran another
model than each job that wrote it. A job that ran more than once, was retried or was run again is
not confirmed. Otherwise a person decides. Per-entry authorization always takes a fresh decision for
the tested pair.

**Conflict in N files** or **Conflict repair** on a row shows the diff or pending hunks, models,
duration and usage. A rejected proposal or a check regression moves to the next model. A deletion or
file mode conflict that text replacements cannot resolve can go straight to a separate fix.
Unsupported conflicts and exhausted attempts stop the repair and start a fix job as above, or park
for an owner with `parkStoppedConflicts`. **Retry** appears once the target, the settings or a new
attempt could change the outcome.

## Authorize landing

Inspect the two SHAs, review, integration log and check results. Select **Approve Land** and verify
with an owner passkey, unless you confirmed with it in this browser in the last ten minutes. The
decision covers the reviewed commit and its review under the queue's settings, as long as something
[checks it again](#while-work-waits) on a moved target. Agent tools, chat and the CLI on the server
cannot approve a landing. [Job pushes and experimental
Land](security.md#job-pushes-and-experimental-land) says what that does not cover yet. A request
that nobody answers within 24 hours is asked again.

### Approve with your API token

Your own [API token](security.md#tokens) approves a landing as you, over the API or with
`vespiary approvals choose <ref> 'Land tested commit' --url <dashboard> --token <token>`. It needs no
passkey, so whoever holds it approves as you. It works where all of these hold:

- You may approve landings in the project, and the token has the **Landings**
  [switch](security.md#switches) (which needs Approvals and Jobs Write), or, without switches, its
  list has **Decide approvals** with **Answer jobs** or the right to operate or manage, or it has
  **Everything an owner can do**. A token with
  a role, or of an MCP client that signed in, a job or the orchestrator, never approves.
- You did not queue or ask for the work, or for anything it continues, repairs or follows up,
  yourself, through any token of yours or through the orchestrator. Running a job again counts as
  asking. The settings below don't change this. Work asked for in chat is yours only if the
  orchestrator noted the request it came from.
- Vespiary can tell who asked. No token approves work with a removed job, or work queued or run
  again with the CLI on the server, which names nobody.
- You did not turn the work down.

The answer is bound to the commit it names: over `POST /merge-queue`, send `expected` (the base) and
`candidate`. It counts once, as your one approval. Your notifications tell you about each one, and
the audit log keeps the token. Revoking the token takes back its approvals of work that has not
landed, while an expired token keeps them. Standing approvals, withdrawing a rejection, settling an
unknown landing and looser rules still need your passkey.

Two settings decide how many approvals a landing takes and whose count, under **Settings → Git →
Landing approvals** for all projects, and on a project for its own:

- **Approvals needed** (`landing.minApprovals`), 1 to 5: that many different people approve the same
  reviewed change. One person counts once, whatever they approve with.
- **Approvals of people who had a part count** (`landing.countOwnApprovals`). This covers whoever
  the records name: who wrote, queued or ran again the work, an earlier round of it or the failed
  work it fixes, also through their token or the orchestrator. Selecting **Queue fix** does not make
  you its author.

A third setting, [**Allow orchestrator to approve**](#allow-the-orchestrator-to-approve), lets
reviewed work land without a person. It is off by default.

An upgraded installation starts with one approval and with approvals of people who had a part off. A
new one starts with them on. A project's own values are in `providerOverrides.rules`.

Only owners loosen the values for all projects. A project's own values are changed, stricter or
looser, by an owner or whoever may `manage` that project (its admins). A permission for one project
reaches no other and not the values for all.

Making a setting stricter for all projects needs nothing more. Making one looser needs a passkey
confirmation on the dashboard: the CLI, tokens, agents and `vespiary` seeding refuse it, and the
prompt says how many waiting jobs a lower number lets land. A project's own value stays when the
value for all gets stricter later, so setting one needs the same confirmation, except 5 approvals
and **No**. So does removing one that equals the value for all projects.

Managing a project does not let anyone [leave its rule
behind](security.md#job-pushes-and-experimental-land): moving it to another repository or adding one
beside it takes an owner, and deleting it an owner or the project's own **Owner** group.

A queue belongs to its project's source as it is written. Another source, also the same repository
written differently, such as with or without `.git`, starts it empty, and what people answered there
no longer holds the work. While the queue holds work that has not landed, changing the source takes
an owner's passkey too.

A number of approvals that cannot be reached is refused. It counts the people with a passkey who may
approve landings: owners, and whoever has `land` in the project, such as its admins and developers.
The number for all projects has to be reachable in each Git project that follows it. Raising it is
also refused while a cluster member runs an older release.

0.1 releases ignore both settings and land on one approval of another person. So do the original
0.3.0 release candidates through 0.3.0-rc.12, published before version numbering restarted. Set the
number back to 1 before you return to one of these. A member on such a release that joins or comes
back later is not kept out: the other members raise an alert, and while it leads, work that needs
more approvals lands on one.

With approvals of people who had a part off, the request tells them so instead of offering it. The
one exception is an owner who is the only person able to approve landings. Another owner counts as
able to approve while they

- have a passkey,
- have an open invite, or
- could approve within the last 24 hours, and then lost the role, the passkey or the account.

A passkey that belongs to nobody in **People** counts too. The request names what stands in the way.

An approval ends when its giver loses the right (removed, or no longer an owner), when the passkey
it was confirmed with is removed, and with what [changes the work](#while-work-waits). Every
approval is checked again each time they are counted and right before the push. If the rest is not
enough, nothing lands and the queue asks again. A raised number holds waiting work at once. A
[standing approval](#standing-approvals) counts as one approval of its giver, and ends for good with
the giver's right, passkey or a change of either setting. The audit log marks an approval of your
own work with `selfApproved`.

The queue page shows progress, such as `1 of 2 approvals (Ada, 10:42)`. Each request is answered
once, so the queue files the next one for the next person.

An answer other than **Land tested commit**, such as **Keep parked**, holds the job: no approval
counts, also after a rebuild, until the person who gave that answer approves it or an owner selects
**Withdraw rejection** on the newest round, while it waits for a decision. An owner who had a part
in the work can withdraw another person's answer only where they could approve the work. Withdrawing
does not bring back what that person approved before, and ends a standing approval they gave. A
later round is held too, even if the answered one was removed: the queue keeps such an entry in its
[history](#old-failures-and-history) until the rejection is taken back.

If nobody is able to approve, add another owner, or queue the change as a new job that does not
continue the work.

A request closes by itself once enough people approve the work in the merge queue, or its commit
changes, lands or leaves the queue. **Approve selected** in **Approvals** leaves these requests out,
so select **Land tested commit** there.

Every request links to the comparison of target and candidate on the Git host, such as **See the
change on GitHub**. Look there before you approve: the host shows the true content, while an agent
can have written the text around it. For a batch it shows everything that lands together. Hosts cut
large comparisons and can hide files that the change marks as binary or generated. The queue pushes
a candidate before it asks, so if the page is missing, do not approve.

The queue builds the address from the project's source and its own two commit ids, never from a
text. It knows GitHub, GitLab, Bitbucket Cloud, Codeberg and gitea.com by name, and your own host by
its connected [Git account](git-hosts.md). For a local repository or another host, the request names
the two commits and the `git diff` command that compares them. Run it in a clone of your own, not in
the project's folder or Vespiary's clone ([why](security.md#your-own-commands-where-jobs-write)).

If the queue builds a new candidate before enough people approved, it withdraws the request and asks
again.

### While work waits

A tested entry that needs a person steps aside with the state `needs decision`. The entries behind
it are tested and land, also in batches, and only those that depend on it wait. It is not rebuilt or
checked again, so it has one open request however often the target moves, filed again when it
expires after 24 hours. A job that leaves a batch is asked about once more, by itself. Anything
prepared on top of the waiting commit is rebuilt on the current target. When the queue lands a
change, other tested work that did not step aside is built again without spending a retry.

Work that an agent repaired does not step aside while a person is asked about it. Approval of the
repair covers only the tested candidate, so the entry holds up its branch until someone decides, and
work that stepped aside does not land past it either. Once a request about the repair is answered
without a yes, it steps aside like other work. A later approval lands it if the target did not move,
and otherwise it is built and asked about anew.

Once enough people approve it, it goes back in line at its original place, after a landing already
in progress. If the target moved, the queue builds it again, runs the checks again and lands it
without asking again. Approvals given before and after the move count together. They stay only while
the work is what they were given for:

- Something checks the new candidate: the project has a command in `checks`, or `waitForRequiredCI`
  is on and the target's protection names a required check. If the queue cannot establish either, an
  approval holds only on the target it was given on. A decision for one commit stays limited to it
  even if CI becomes available later. When CI is the only check, the queue verifies that protection
  still names checks, both when it tests the rebuilt candidate and just before it lands.
- Git applied the reviewed change on its own. If an agent or a regenerate command wrote any part of
  the new candidate, or an agent repaired a failed check, the approvals are gone and the queue asks
  about the new commit. An approval of such a commit holds for that commit only.
- No merge driver of the target was needed. If `.gitattributes` names one such as `union`, and the
  change would conflict without it, lines would land together that nobody saw together, so the queue
  asks again.
- The reviewed commit, its review and the settings are the same. A new commit or review, another
  target branch or project source, or a [changed setting](#change-the-settings) drops them.
- The target only moved on. If it was rewritten, so that the commit below the approved candidate is
  gone from it, the queue asks again.

What is pushed still has to show exactly the reviewed change ([What may land](#what-may-land)),
and its checks have to pass.

When the queue retries an entry by itself, for example after a lost worker or a broken-up batch, its
approvals stay. **Retry**, a parked or failed entry and a push that turned out not to have landed
drop them.

Releases up to 0.1.0 still find waiting work as `needs decision`, but hold up the branch for it.
After a return to one, only an approval given for exactly an entry's commit counts. One that was
carried to a rebuilt commit is asked for again.

### Standing approvals

In the project's **Merge queue** settings, change **Approval needed** and save.

| Choice                                 | What an owner signs with a passkey                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| For each change (`per-entry`, default) | Each tested candidate and base. **Approve all waiting landings** confirms the listed decisions together. New arrivals need another confirmation. |
| Standing (`standing`)                  | One window of 1–168 hours. Set **An approval lasts (hours)** and start each window explicitly.                                                   |
| Automatic (`automatic`)                | One grant that lasts until revoked, the rules change or the owner loses authority.                                                               |

For either grant, use the saved branch controls in the project or **Approvals → Merge queue**. The
confirmation shows the local commands and whether the branch tip meets the GitHub check requirement.
Before each automatic landing, Vespiary checks the commit it would push. Confirm with an owner's
passkey. One confirmation covers every [sensitive action](security.md#sensitive-actions) in that
browser session for the confirmation window (ten minutes by default). The prompt for an automatic
grant says that it lasts until somebody revokes it, and names the waiting work if the grant includes
it. Saving settings alone grants nothing. When the grant is **Off**, its box says why, as far as
that was recorded (a changed setting, who revoked it or when it expired), and an owner turns it on
again there. Until an owner confirms, changes need individual approval. **Queue reviewed work** only
controls enrollment, so activate each target branch separately. Each branch header shows the queue
state, landing grant and rules, any known obstacle and your actions. **Renew until** shows the
estimated end of a new standing window. **Queue reviewed work** is the list button beside pause and
settings, pressed while on. A note about particular entries links to their tab. When the page shows
one branch with a grant, its header also has **Approve all waiting landings**. **Revoke** in the
header, or `vespiary merge-queue revoke demo --base main`, stops future landings at once. A push
already sent cannot be recalled. So that an old automatic grant cannot come back when settings are
restored, any project edit, or write to the instance's merge queue or landing approval settings,
ends automatic approval. So does a change of an inherited review or repair rule that counts for
landing. Restoring the rule, or the giver's owner role, does not bring a grant back, even if the
queue was offline. Confirm the saved rules again.

0.1 releases kept no record of the passkey behind a grant, so an automatic grant from one ends with
the upgrade: nothing could end it together with that passkey. An alert names each queue, and an
owner turns automatic landing on again there.

By default, the grant covers work reviewed from that moment, including earlier work carried into a
change only if its review also qualifies. The grant counts as its giver's approval, so with two
approvals needed one more person approves each job. **Include waiting work** also covers the earlier
reviews selected in the confirmation. Untick a review to leave it for individual approval, which
also holds after another review of the same commit and when you replace or renew the grant, unless
you tick it then. Revoking forgets the choice. The list explains exclusions, such as a later review
requesting changes, a superseded round, work the owner wrote or queued, or a continuation carrying
an earlier review that cannot be selected. The button counts reviews outside the active grant and
disappears when all are covered. A changed list or a selection that became ineligible takes a fresh
confirmation. **Renew until** starts a new window for future reviews when saved, and with **Include
waiting work** also carries the selected reviews into it. Neither grant covers work its giver wrote
or queued, and a repair can still need an individual decision. Neither ever covers work for
[issue text from outside Vespiary](security.md#issue-text-from-outside-vespiary), or what comes from
it: a person approves it, and the row says why. When an owner replaces a grant,
the queue reconsiders landings selected under the earlier one with the new scope.

Vespiary must have queued each review itself. One that somebody queued by hand, or moved to another
model or node, does not count, because whoever queues a review writes its instructions: the work
needs a person. Running one of Vespiary's own reviews again keeps them, so it counts. If a review
requested changes on the same commit or in the same series, approve the tested candidate
individually. This includes legacy reports and deleted jobs. The queue checks again before pushing.
With no local checks, a grant raises a warning in Alerts.

Choose **Required GitHub checks** to add to the host's requirements, by exact check run or status
name. All must report success on the candidate, also after individual approval: missing, skipped,
neutral, failed or incomplete results keep the work waiting. The queue checks the tip of a batch,
reads it again before pushing, and keeps an individual approval for the same candidate and base.

An empty list adds no checks. Either grant always requires a named GitHub check on the
exact commit being pushed. Set `waitForRequiredCI` to enforce protected checks on individual
approvals too. This needs:

- a GitHub.com or GitHub Enterprise Server repository with a connection that can read branch
  protection, branch rules, check runs and statuses,
- a target branch with at least one required status check in classic protection or an active
  ruleset, and
- workflows that run on the branches that hold the candidates: `vespiary/**`, `vespiary-*`, or a
  job's own branch when the queue lands it as it is.

When you give a grant, Alerts names any required check without a retained candidate report. The
queue keeps a bounded history of reports, including of checks that were optional then, and can also
check an existing candidate. The warning is advisory: landing with the grant takes fresh passing
results for the exact commit.

If a required check is absent while others appear, or no checks appear for five minutes, the row
names it. The queue raises one alert while the branch has this problem and lets independent work
pass, except that work an agent repaired [holds up its branch](#while-work-waits). The displayed
queue positions follow that dispatch order while an entry waits for its next poll. Configure the
workflow to run on pushes to both `vespiary/**` and `vespiary-*`, even if it already runs on pull
requests and pushes to the target. The queue checks again. Once the check reports, an individual
approval can land with a pending protected check when protected CI is optional, while selected
GitHub checks still have to pass. If the branch loses its last required check, the standing approval
falls back to an owner decision. The alert stays if GitHub stops answering for a while. It closes
when the queue is disabled, the branch leaves its targets or a batch switches to another tested
commit. Under mandatory CI, a reported failure takes precedence over waiting for another check.

While a check still runs or GitHub does not answer, the entry waits and its row says so. You can
approve it yourself meanwhile. After 30 minutes the queue also files the landing request, unless
`waitForRequiredCI` is set, and the standing approval still lands the entry if the checks pass
before anybody answers. Any answer but yes holds the job, as [above](#authorize-landing).

Where there is no proof to be had, such as on another host, an unprotected branch, a rule without a
required check or a failed check, the standing approval does not apply: the queue asks you, and the
row says why. The entry [steps aside](#while-work-waits) and stays your decision, even if branch
protection changes meanwhile.

### Allow the orchestrator to approve

With **Allow orchestrator to approve** on, reviewed work lands without a person once GitHub's
required checks pass. It is off by default. Turn it on for all projects under **Settings → Git →
Landing approvals**, or for one project on its **Landing approvals** card, with **Yes**, **No** or
the value for all projects. Turning it on takes a passkey on the dashboard: an owner's for all
projects, and for one project an owner's or its manager's. Going back from a project's **No** to the
value for all takes the passkey too, even while that value is off. Tokens, the CLI, agents and
`vespiary config import` cannot turn it on. A token of whoever manages the project may turn it off.

No grant is stored and no request answered: the queue works it out each time it counts approvals,
and once more before the push. It only fills in where nobody has a say. One approval must be enough,
nobody has approved or turned down the work, and no standing or automatic approval covers it. It
leaves an entry to a person, whose request says why, when:

- the change touches one of the [files listed below](#work-that-vespiary-started-by-itself), whoever
  queued it, or Vespiary could not read which files it changes,
- anything that needs you despite a standing approval applies: a check that also fails on the target,
  a repair to decide on, a repair of red CI or the history of its reviews,
- somebody who asked for it or wrote it, or did so for work it comes from, may not approve landings in
  the project, or Vespiary cannot tell who asked, such as for a removed job, a cleared token, a
  removed passkey or a token that belongs to nobody other than the orchestrator's,
- it is work for [issue text from outside Vespiary](security.md#issue-text-from-outside-vespiary), or
  comes from such work,
- an owner left the commit unticked in a standing or automatic approval, also once that approval is
  gone.

Work that needed a fix round lands too, though a standing approval leaves it to you. The blockers of
earlier rounds are settled when the [review loop](review-convergence.md) approved exactly this
commit with its last review, that review has no blocker, Vespiary queued the review of every round
and the fix report answered every blocker. A disputed blocker is settled only where another model,
provider or account dismissed it, and a blocker of the landing commit itself only that way. The
entry still waits for a person when somebody accepted the findings, a triage let a blocker ship,
another review asked for changes on the commit or branch, a review was removed, or you queued one of
the loop's reviews yourself, since whoever asks for a review writes its prompt. This covers the
entry's own loop only: work below it or carried with it needs a history without blockers, as does
work that a standing or automatic approval covers.

It needs a required status check on GitHub, as a [standing approval](#standing-approvals) does, also
when the queue has no `checks`. A required check that is skipped or neutral
[passes](#queue-and-review). On another host, on a branch that requires no check or after a failed
check, it does not approve. A failure that the target shows too asks a person on purpose. **Revoke**
of a standing or automatic approval also turns the project's switch off. The queue and audit log
show such a landing as **Approved by the orchestrator**, with its review, commit and checks.

`vespiary config export` lists a project whose switch is off with `orchestratorApproves: false`, and
an import turns it off again.

Know what it rests on before you turn it on:

- The review is what stands in for you. The work's own code runs while it is reviewed, and another
  job on the same machine can influence that review.
- Where the push credential may change workflows, a job's own workflow can report a check under the
  name of a required one.
- Over chat, Vespiary knows who asked only when the orchestrator passed on the `request_id` of a
  message that is still open. Without it, nobody counts as having asked.

A cluster member from before this setting ignores it. While it leads, such work waits for a person.

### Work that Vespiary started by itself

Nobody asked for a [clean-up of follow-ups](review-convergence.md#who-acts-on-them) that Vespiary
starts by itself or the orchestrator queues, also when a person's request led to it, nor for a
[repair of red CI](ci-observe.md#let-vespiary-repair-it). If such work changes one of these files,
no standing or automatic approval lands it, so a person has to approve it. The
[orchestrator](#allow-the-orchestrator-to-approve) approves no work that changes one. They count in
every folder, also when the work moves or deletes them.

| What                                | Files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Instructions and settings of agents | `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `.windsurfrules`, `.clinerules`, `.mcp.json`, `opencode.json`, folders such as `.agents/`, `.claude/`, `.codex/`, `.cursor/`, `.gemini/` and `.windsurf/`, and Copilot's files under `.github/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Pipelines                           | `.github/workflows/`, `.github/actions/`, `.github/scripts/`, `action.yml`, `.gitlab-ci.yml`, `.gitlab/ci/`, `.circleci/`, `.buildkite/`, `.woodpecker`, `.forgejo/workflows/`, `.gitea/workflows/`, `Jenkinsfile`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, `.travis.yml`, `.drone.yml`, `appveyor.yml`, and files that a workflow or action names, except Markdown, also what they run by a shorter name (`node scripts/check`, `python -m tools.check`, `bash gate`, a folder that is run or used, except a folder of tests) and shell scripts they pick with a wildcard such as `ci/*.sh`                                                                                                                                                                                                                                                                                                                                                        |
| Hooks                               | `.husky/`, `.githooks/`, and the settings of Lefthook, pre-commit and lint-staged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Ownership and branch rules          | `CODEOWNERS`, `OWNERS`, `.github/settings.yml`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| What the checks run                 | What a `package.json` says to run or install (`scripts`, hook settings, `packageManager`, `workspaces`, dependencies, `overrides`, `resolutions`, `pnpm`, `jest`, `mocha`, `c8`, `nyc`, `ava`, `tap`, `eslintConfig`, `prettier`) and files those tool settings name, lockfiles, other build and dependency files such as `Cargo.toml`, `go.mod`, `requirements.txt`, `pom.xml` or `build.gradle`, `build.rs`, the Gradle and Maven wrapper properties, any submodule and `.gitmodules`, `.gitattributes`, `Makefile` and `*.mk`, `justfile`, `Taskfile.yml`, `Rakefile`, `tox.ini`, `noxfile.py`, `.npmrc`, `.yarnrc.yml`, `.pnpmfile.cjs`, `.yarn/plugins/`, `.yarn/releases/`, `conftest.py`, `pyproject.toml`, `deno.json`, `composer.json`, `mise.toml`, `.vespiary/`, `known-failures.json`, and files that the project's checks, `regenerate` commands, setup command, a `package.json` script, a `Makefile`, a `justfile` or another such recipe name |
| Settings of tests, lint and builds  | `*.config.js`, `*.config.mjs`, `*.config.ts`, `*.config.json` and the like, `tsconfig.json`, rc and ignore files of ESLint, Prettier, Oxlint, Babel and Mocha, `karma.conf.js`, `.pylintrc`, `phpstan.neon`, `codecov.yml`, `.storybook/`, `.nvmrc` and other runtime pins, `Dockerfile`, compose files, `.devcontainer/` and `.vscode/tasks.json`, and code files that any of these name, such as a lint plugin or a test setup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

The entry and its landing request say "Needs you" and name the first such file. Vespiary reads the
files while it builds the candidate, and asks too where it cannot read them, as for such work built
before an update brought this rule.

Work for [issue text from outside Vespiary](security.md#issue-text-from-outside-vespiary) is held
further: no standing or automatic approval lands it, whatever it changes, nor does
the orchestrator. Its entry and request say that the work is for an issue, and name the first
protected file or removed test if there is one.

This also holds for what continues such work, such as a check repair, conflict fix, new review round
or another job on its branch, and for work that lands with it. In a batch Vespiary knows only after
building, so the entry leaves the batch and the rest is built again. Its other changes land like any
work. Work that a person queued, or other work the orchestrator queued, is not affected.

Such work could also turn a check green by taking the test away. So it needs a decision too where it
deletes or moves a test file, leaves fewer tests in one or skips one, for example with `.skip(`,
`.only(`, `t.Skip(`, `#[ignore]`, `@Disabled` or `pytest.mark.skip`. Vespiary counts what it can
read in the files, and a test made to assert less is for the review to see. The request names a file
of the table before a test file.

A [repair of flaky or slow tests](review-convergence.md#flaky-and-slow-tests) needs a person for
every landing, whatever it changes.

Vespiary goes by file names. A file that a script imports or calls counts only in one of these
folders or where a command, `package.json`, workflow, action, recipe or tool setting names it, and a
weakened test in an ordinary file passes like any other change.

### Change the settings

Each remote and target branch has one queue, which keeps its entries, history and pause when you
change a setting. New checks, a new merge method or other rules about what may land start open work
over: its candidate, check results and approvals no longer count, running workers stop and a
standing approval ends. Grant it again if you still want it.

With `approvalMode` `standing` or `automatic`, more settings are such rules, because they decide
what a grant may land:

- The repair settings `autoLandAfterRepair`, `requireLightweightReview`, `gateRepairAttempts`,
  `repairModels`, `localRepairModel` and `regenerate`.
- While `autoLandAfterRepair` is on, also `conflicts`, `maxRepairAttempts` and, for a project
  without `repairModels` of its own, the instance's `swarm.mergeQueue.repair.models`.
- The review settings that make work reviewed, from the project or the instance: `enabled`,
  `convergence`, `autoShipWhenTriaged`, the project's `reviewer` and its `template`, `triage` and
  `checks` texts. While `autoShipWhenTriaged` is on, also `maxRounds`, `softLimit` and a project's
  own `maxTotalRounds` where that is lower than `maxRounds`.
- For a project whose `reviewer` names no provider, the provider that reviews instead: the
  instance's `swarm.review.provider`, or `swarm.provider` where that is not set.

Changing one of them ends the grant and starts open work over, whoever changes it and wherever. A
setting never changed from the shipped value adds nothing, so an update does not end a grant for it.

`jobChecks` does not end a grant: it changes what a job runs before review, while the queue still
runs all of `checks` before anything lands.

A grant does not follow the other settings a review job runs with. Changing one of these leaves it
in place:

- The model and effort where the review names none: `swarm.model` and `swarm.effort`, a node's
  preference in `swarm.nodeModels`, a provider's preferred models, its `model` and its
  `defaultEffort`, and the project's own model and effort for a provider in `providerOverrides`,
  which come before all of those.
- A provider's own settings, such as `providers.<id>.command`, the program that runs as the
  provider, its `extraArgs` and `env`, which every run gets, and `providers.<id>.enabled`: the
  jobs of a provider that is turned off move to a fallback.
- The review account, `swarm.fallbacks` (where a job moves when its provider or model is not
  available) with `swarm.fallbackEfforts`, and the accounts that are enabled, from which a second
  reviewer is picked for a triage or a disputed finding.
- For a repair where neither the project nor the instance names repair models, what picks them
  instead: whether `codex` and `claude` are enabled, their preferred models and their enabled
  accounts.

Revoke the grant before you change one of those, if the change matters for what you trust to land.

A push that is already under way finishes. If the settings change before the push, nothing lands
and the entry waits for the new checks. Another remote or target branch has a queue of its own.

## How the update works

The CLI and dashboard show the landing job, lock owner and waiting positions. A database lease for
each remote and base renews every minute, and after ten minutes without renewal another worker can
take over. Interrupted writes still need reconciliation. Waiting for the lease consumes no retries.

Before a write the leader persists an in-progress marker, verifies the integration and check
records, fetches the named branches, checks ancestry, verifies every incoming signature when
required and rechecks leadership, review and authorization. The update always names the immutable
candidate SHA, so repointing the integration branch cannot substitute another commit.

- For Git remotes, the leader uses an explicit `--force-with-lease=refs/heads/<base>:<expected>`
  with the verified candidate as source. The remote must still have the expected old SHA
  when it locks the ref. A concurrent update after advertisement also fails that test.
- For GitHub.com HTTPS grants and a single-parent squash, the ref API receives the
  candidate and `force: false` when classic branch protection prevents force pushes and
  deletion and applies to administrators. If only rulesets apply or the leader cannot verify
  these protections, it uses the explicit Git lease. Any competing forward change then puts
  the candidate off the new history. Fast-forward alone does not detect a rewind or an
  intermediate commit in a longer range, so multi-commit updates use the explicit Git lease.

After every update attempt the leader reads the base back. Confirmation takes a tip that equals the
candidate, even when Git reports an error or the reply is lost. It saves the outcome before cleanup,
and for a landing records both commits, the approver and checks. Direct landings leave the reviewed
branch intact. For integrated changes the leader tries to remove the `vespiary/` integration branch
with a lease on its exact tip, and warns if that fails.

## Recover a queue

### Failure handling

The queue rejects duplicate source branches. The leader retires invalid reviews and jobs whose
source branch moved or disappeared. Approvals expire after `mergeQueue.staleDays` (default 30). Each
retirement has an audit record. Uncertain landings still need reconciliation.

Some failures stay until a person changes something outside the work: the project's key is missing
or a node signs with another, a check needs a tool that is not installed, or the target fails a
check that has to pass. The entry fails at once, and in a batch all members fail together when the
target is at fault, while a member without the right signature fails alone. The queue starts no
other integration, check or fix job, and the row says what to do. Choose **Retry** afterwards.

A check or integration job can also end without a word about the change. The row then says what
happened and on which node, such as **build-1 lost its connection. Retrying.** The work gets three
tries like any network error, and lost work never counts against the change. After the third the
entry fails without a fix job, and the row says what to look at.

| What happened to the job                                                                                     | What the queue does                                  |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Its node went away, its process ended without a result, or an update or restart stopped it                   | Three tries, then a person                           |
| The disk was full, memory stayed short, or Git could not run in its sandbox                                  | Three tries, then a person                           |
| It could not start, or a Git command took too long                                                           | Three tries, then a person                           |
| The checks of the target crash, cannot be set up, or need more time, memory or processes than a job may have | A person at once                                     |
| The checks of the change do so, but those of the target pass                                                 | The change fails, with a fix job if you turned it on |
| Somebody cancelled it or put it on hold                                                                      | A person at once                                     |

A job that runs out of memory first gets one more try with more. In a batch the queue finds the
change at fault, and the others land.

If the update or restart of a satellite stopped a check, the row says **killed by SIGTERM**: choose
**Retry**.

### Work that is already on the target

After the target moves, the leader compares live and failed entries with it, ten per pass: the next
entry first, the others in turns, so a long queue never holds up a landing. An entry retires with
**Already on main** (or the target's name) and releases its dependents when applying its reviewed
change would leave the target unchanged, squashes and reapplied commits included. If later work
changed the same lines, Git cannot show that the work is there, and the entry stays.

Only the present content counts, so work that landed and was reverted stays in the queue, as does
work the landing rule doubts. When most files match, but not all, the entry stays with a note such
as **Mostly on main: 12 of 14 files**. Check the rest, then choose **Remove** or **Retry**.

When an integration reports that nothing is left to apply, the leader makes the same comparison
and retires the entry. If it cannot confirm the report, the entry fails with a request to look at
the target.

### Old failures and history

A failed entry retires when a newer round or entry replaces it, or `mergeQueue.failedRetentionHours`
(default 72, 0 disables it) after it failed. That timeout skips entries with an approval, an open
decision, a running repair or a live dependent. The `staleDays` review limit still applies.

One informational alert per queue says how many entries the leader retired and why. It arrives
once no entry has retired for a minute, or after about 15 minutes at the latest.

Landed, retired, replaced and removed entries stay in **History** for `mergeQueue.historyDays`
(default 30), and at least until their review is older than `mergeQueue.staleDays`. Entries that
live work depends on, repairs or replaced stay longer, as do entries with a
[rejection](#authorize-landing) that nobody took back. Audit events remain, and [branch
cleanup](git.md#cleanup) still knows which branches landed.

A moved target or checkout mismatch discards the old decision and starts fresh integration and
checks, even when the changed files do not overlap. The executor uses Git directly, without an
agent. Retries back off from five seconds to two minutes while the base moves, and after a second
move the entry goes behind other waiting work at their lowest priority. Target changes and rewritten
or missing candidates each have a `maxRetries` budget (default 3), and a moved target allows five
rebuilds per retry. After a write attempt, an automatic retry requires an explicit stale Git lease
rejection or GitHub non-fast-forward refusal (HTTP 422) and a read-back different from both the old
base and the candidate.

If the remote is unreachable, a range verified earlier stays valid. An entry whose
combined range is still unverified waits for a retry.

Checkout mismatches, network errors, a silent Git host and GitHub login failures retry after one
minute and again two minutes later. Three failed logins raise one account alert per node. The row
shows the attempt, reason and time until retry. For a conflict, policy failure or exhausted retries,
open the job, correct the problem and review the fix, or use `vespiary merge-queue retry j_first`.
Landing, removal or replacement clears the alert.

If the Git host stays away, the queue compares with the target less often, from 15 seconds doubling
to 10 minutes. It does the same for an interrupted push, and after about an hour without an answer
that entry becomes **unknown: verify**. The audit log has a row for each use of the Git account to
land work, not for reads.

### Restarts

The queue saves its state after every step and continues with the same integration, check and repair
jobs after a restart. If the process stopped during a push, the next leader reads the target and
records the landing if it contains the tested commit with every reviewed change. An unreachable
remote is asked again on the next pass. An expired Git sign-in pauses the queue with an alert, and a
push that failed on the network is retried.

### Uncertain updates

Every other mismatch pauses the queue for that base with **unknown: verify**, including an unchanged
tip, a later commit that contains the candidate and an unreadable base. The alert gives the observed
tip or read error, candidate, old base and Git exit status or host response. An interrupted landing
whose commit the target does not contain also pauses the queue. Nothing retries by itself. Check the
host's ref history and audit log for the candidate, and that no write is still in flight. In
**Queue**, choose **Check remote history**, review the tip and the available outcome and confirm
with a fresh owner passkey. The server checks the remote again before it records the decision.

- **Mark as landed** (`landed`) confirms an exact match between the protected
  branch tip and the candidate.
- **Mark as landed** (`landed-descendant`) is available only for **unknown: verify**
  when the branch advanced past the candidate. For example, a delayed push may
  have landed before another commit reached the branch. Vespiary fetches the
  protected branch and verifies that both the candidate and the recorded old
  base are ancestors of the observed tip. This preserves later commits and
  prevents the queue from replaying the entry.
- **Requeue** (`not-landed`) verifies that the candidate is absent and requeues the
  work for fresh integration, checks and approval.

A batch has one outcome, and reconciling any member settles all. If the remote history holds the
batch but lacks part of a reviewed change, the outcome is `not-landed`, and the next pass compares
each entry with the target again.

If the host is unavailable or contradicts your choice, the entry stays unresolved. Until an owner
reconciles it, edits, removal and resume are blocked. Resume the queue afterwards. Either landing
outcome satisfies dependencies, and the next job starts from the current remote tip. Use **Remove**
only to abandon work that did not land. Its dependents stay blocked.

With `POST /merge-queue`, action `inspect` with the job ID, base and candidate SHA shows the tip,
outcome and explanation. It changes nothing and needs no passkey. To confirm, send `reconcile` with
the same fields and the outcome, through the API or MCP `merge_queue_manage`.

In the CLI, leave out the outcome to inspect first. Give the fresh owner passkey session ID through
a secret input, use the dashboard origin and no API token. For example, confirm an inspected
`landed-descendant` with the second command:

```sh
vespiary merge-queue reconcile j_first --base main --candidate "$SHA" \
  --url https://vespiary.example.org --session -
vespiary merge-queue reconcile j_first landed-descendant --base main --candidate "$SHA" \
  --url https://vespiary.example.org --session -
```

The queue stores confirmed landings with a pending audit record, and the leader retries audit
delivery independently of dependent jobs. Reconciliation records the outcome, operator, original
approver, old base, candidate and observed tip.
