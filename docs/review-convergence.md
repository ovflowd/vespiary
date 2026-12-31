# Review loops

The **Review loops** card on the Overview page lists the loops that are running or wait for a person.
The ones that need you come first, counted as **review loops waiting for a decision**: a question to
answer, a failed fix or a stuck loop. Each says what to do and, if the last review left any, how many
blockers. When review autopilot is paused, pending loops say they are waiting for reviews to resume.
Administrators and owners can [dismiss](review-autopilot.md#dismiss-a-waiting-loop) waiting loops.
The card's **All review loops** link opens the full list.

The daemon gives each reviewed work item the original job ID as its chain ID.
The first review covers the whole branch. Later reviews verify prior blockers
and inspect the fix diff. Every completed round records the policy, checkout,
findings and effective verdict. The review metrics endpoint, `GET /api/v1/review/metrics`,
reports `refusedPer100` for visible projects. It counts refusals and missing inspection
evidence per 100 finished review reports, excluding runner failures and independent
triage. It returns `null` without reports. Older failed attempts lack this classification.

On the job page, rounds scroll inside the **Review loop** card. Each round shows up to four
findings, with blockers first. Choose **Show more** on a round to open its remaining findings.
Closing and reopening the dialog keeps your follow-up drafts while you stay on the job page.

Converge is the default. Use `vespiary config set swarm.review.convergence strict`
to apply the [strict verdict and blocker rules](review-prompt.md) to new work items. Set
`providerOverrides.review.convergence` to override the instance setting on a
project. The daemon records the selected mode when the chain starts.

## Release policy

The daemon applies the first matching rule.

| Condition                                                                                                                                    | Decision                                             | Recorded rule               |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------- |
| Finding is out of scope                                                                                                                      | Follow-up                                            | `out-of-scope`              |
| Finding requires concurrent actors, such as two tabs or a concurrent refresh and save                                                        | Follow-up                                            | `concurrent-actors`         |
| Reproducible failing check with demonstrated reachability                                                                                    | Block                                                | `reproduced-release-class`  |
| First review, missing test coverage alone (`test-gap` with origin `pre-existing-in-branch`)                                                  | Follow-up                                            | `missing-coverage`          |
| First review, wrong result or violation of a recorded decision                                                                               | Block even when the reviewer marked it non-blocking  | `release-correctness`       |
| First review                                                                                                                                 | Use the reviewer's blocker flag across the full diff | `full-review`               |
| Previous blocker remains, identified by fingerprint, or reported as previous in the same file with the symbol or class of a previous blocker | Block                                                | `previous-unfixed`          |
| Finding was introduced by the fix                                                                                                            | Block                                                | `introduced-by-fix`         |
| Release class with a reproduction and demonstrated reachability                                                                              | Block                                                | `reproduced-release-class`  |
| One of those classes with critical or high severity in an ordinary single-user flow                                                          | Block                                                | `high-impact-ordinary-flow` |
| Other findings                                                                                                                               | Follow-up                                            | `below-release-bar`         |

Release classes cover access control, data or draft loss, upgrade breakage,
crashes or hangs, failing checks, wrong results and violations of recorded decisions.

After the first review, a new finding blocks only when the fix introduced it,
or it is a release class that is reproduced or has critical or high severity in
an ordinary single-user flow. Every other new finding does not block, whatever
its severity, so later rounds cannot widen the scope. Triage and the
round limits only weigh the blockers these rules keep. The review panel marks a
reviewer blocker that does not block as downgraded by policy. The table says
**Follow-up** for these. Only some of them reach the list of
[follow-ups](#follow-ups).

When a blocker class recurs within the same component, the next fix gets the
associated findings. Search for every site, fix the shared helper and add a
parameterized regression test covering the affected sites. Report each covered
site with a `Sweep site: file#symbol` line and describe its coverage.

Three consecutive reviews with one or two blockers, or reaching
`swarm.review.softLimit` (four by default), triggers independent release triage.
The daemon prefers another provider or model, then another account on the
original provider. The daemon checks the executed targets and asks the owner to
decide when independent evidence is unavailable. Triage returns severity, reachability and a justified ship
decision for each remaining blocker. When every answer recommends shipping,
somebody with `manage` in the project can accept the findings, run another fix round, request a class sweep
or cancel. `swarm.review.autoShipWhenTriaged` defaults to false. Enabling it
records the triage outcome and files follow-ups on the exact triaged commit. Automatic triage
cannot put changes-requested work in the queue. Somebody who may answer the review loop has to accept the
findings with a passkey, or a new review has to approve the commit. The merge queue still applies its landing policy and required checks. To add
approved work yourself, turn off [its switch](merge-queue.md#queue-and-review).

A [personal access token](security.md) with the `approve` and `manage` rights can accept the findings too.
It has to name the request: `POST /api/v1/approvals/A-12/approve` with
`{ "reviewChoice": "land", "confirm": "A-12" }`. Revoking the token takes its yes back. An expired token keeps
its yes until Vespiary removes the token, 7 days after it expired. Tokens of jobs, nodes and the orchestrator cannot accept findings. In a cluster with a member of
another release, only a passkey can.

The daemon retries failed fixes and reviews twice with backoff and marks the work
item stuck if recovery fails. A finished fix that could not be committed, for
example because the signing key is unavailable, waits for you instead. Publication
retries use the saved commit and the normal branch protection checks. A satellite retries transport failures during
completion while its grant is valid. The primary can retry through a connected satellite's
tunnel after completion. If the executor's saved commit is unavailable,
the next round waits and the work item becomes stuck with the executor node recorded.
An expired login, a rate limit or a Git host that is away does not use up a retry. A missing
permission or a wrong setting does.
A loop also ends when the job changed nothing, since there is nothing to review.
Once the branch is available, a fresh manual review can assess the saved commit.

## Reviewer contract

Keep the human-readable report. The last part of the report is a fenced
`vespiary-review` block containing JSON. The schema lives in
[`src/review/contract.mjs`](../src/review/contract.mjs). Version 1 accepts
`version`, `head`, `status`, `inspected` and `findings`. Use the full checked-out
commit SHA as `head`. Independent `vespiary-triage` blocks use `answers` in
place of `findings`. Both require an `inspected` object even if the review
found no issues.

- Set `sha` to the same full SHA as `head`.
- List distinct repository-relative paths actually opened in `files`. The
  executor collects changed paths with Git before starting the reviewer.
  Reviews must cover every changed file. The daemon records and ignores extra
  paths outside the diff. They cannot make up for a missing changed file.
  Duplicate entries and out-of-range indices still invalidate the report.
  Independent triage accepts only changed files and requires at least half,
  rounded up. Use the diff base
  specified in the checkout instructions when one is provided. Otherwise use the
  comparison base in the review task. For large diffs, `files` can instead contain
  distinct zero-based indices of opened paths. Use the same base as the review and
  the order from `git diff --no-ext-diff --no-textconv --name-only -z BASE HEAD --`
  at the repository root.
- Include at least one entry in `checks`, with the actual `command` and
  its nonempty `result`, for example
  `{"command":"git diff --check BASE HEAD","result":"exit 0, no whitespace errors"}`.

Missing diff data or insufficient evidence makes the report incomplete.
Use single-line file names and symbols so a fix can cite each sweep site.
Every finding contains the following fields.

| Field          | Value                                                                                                                                                                                                                      |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `class`        | `access-control`, `data-loss`, `draft-loss`, `stale-write`, `lease-retry-race`, `upgrade-break`, `crash-wedge`, `failing-check`, `wrong-result`, `decision-violation`, `logic`, `ux-polish`, `docs`, `test-gap` or `other` |
| `severity`     | `critical`, `high`, `medium` or `low`                                                                                                                                                                                      |
| `origin`       | `previous-unfixed`, `introduced-by-fix`, `pre-existing-in-branch` or `out-of-scope`                                                                                                                                        |
| `reachable`    | `ordinary single-user flow`, `multi-actor race`, `admin-only` or `theoretical`                                                                                                                                             |
| `blocking`     | JSON boolean for the reviewer's release decision                                                                                                                                                                           |
| `reproduction` | Steps, a test path or null when unavailable                                                                                                                                                                                |
| `location`     | Object with repo-relative `file`, stable `symbol`, stable subsystem `component` and positive integer `line`                                                                                                                |
| `suggestion`   | How to resolve the finding                                                                                                                                                                                                 |

For a wrong result, use `wrong-result` and give the expected and actual output.
For a violation of a recorded decision, use `decision-violation` and cite the decision.
Mark both as blocking when in scope. The daemon uses the class and does not infer
either from the wording of a `logic` finding.

Use `out-of-scope` and `blocking: false` for a defect already present on the
target base and for missing tests for that defect. Use `pre-existing-in-branch`
for work introduced on this branch before the current fix. Reserve `test-gap`
for missing coverage alone. Report a regression under its own class even if it
also lacks a test.

Omit `id` from findings. The daemon computes it as the lowercase SHA-256 digest of
the UTF-8 bytes of `JSON.stringify([location.file, location.symbol, class])` after
validation. It ignores IDs supplied by older reviewers and rejects duplicate sites.
Use stable symbols and component names across rounds. Line numbers may change.
Triage answers still need the exact IDs in the triage request.

Report every finding and use an empty array after completing a review with no
findings. Set `status` to `complete` only after inspecting the code and
finishing the review. Use `incomplete` if you cannot finish. Triage uses the
same completion status. Keep the report within 64 KiB and its JSON within
56 KiB. If the JSON is complete and matches the checkout and changed paths, a
reviewer with session support gets one turn to correct a `json` fence tag or
missing closing fence. Vespiary rejects a correction that changes any other text.
An incomplete inspection cannot be corrected this way.

## Follow-ups

A follow-up is a defect somebody can hit and that nothing has fixed yet: one the
review loop left, or a bug an agent noticed elsewhere. The review report keeps
everything else: low severity, polish, documentation, missing tests and findings
nobody can reach. A later round can still fix those.

### Bugs noticed outside a review

Jobs and the orchestrator file a bug with the `followups_add` MCP tool: a job one
outside its own task, the orchestrator one it saw in a job report, a failed job
or a message. Reviews cannot: they report in their findings. The tool takes the file, the symbol, a class, a severity from
`medium` up and what is wrong. A job files at most 10, also counting what it
opens again, and only for its own project while it runs. The same file, symbol and
class is one record, shared with reviews. A bug already on the list keeps its
text, and one a person dismissed stays dismissed.

Filing a bug starts nothing that its reporter could not have started:

| Who reported it                                                         | Who can start the fix                                     |
| ----------------------------------------------------------------------- | --------------------------------------------------------- |
| The orchestrator, on its own or for somebody who may request jobs there | A clean-up, also the daily one                            |
| A job                                                                   | The orchestrator, by name, or a person. Not the daily one |
| A writing job where `spawn.requireApproval` is off                      | A clean-up, also the daily one                            |
| Somebody who may not request jobs there, or while a remote runner asked | A person, under **Needs you**                             |

The orchestrator names the message it files a bug for. While a message from
somebody who may not request jobs in the project is open, a bug it files there
without naming one waits for a person too. A later report that may do more, such
as the orchestrator confirming what a job filed, takes the record over with its
own text.

For what a job filed, the orchestrator has to name each bug in the `include` of
`followups_clean_up`. `followups_list` shows those whole, with their full id.

A fix job's prompt starts every line of a report with `> `, filed or from a
review, so a report cannot pass for a person's words. Whoever's job filed a bug,
or whose request the orchestrator passed on when it filed one, counts as a
contributor of its fix and as having asked for it. So where people may not
approve their own work, they cannot approve it, and the orchestrator approves it
only if they may approve landings in the project.

### What is filed

- A finding outside the scope of the change is filed at once, because the loop
  will not touch it. All others wait until the work is approved or the loop asks
  a person, whichever comes first.
- The next reviewer sees what earlier rounds of the work left and the open
  follow-ups whose code is on the target. It says which ones the change fixes
  and which are still there. One the change causes or makes worse is reported
  like any other finding, so it can block.
- A blocker you or triage let through is always filed, with the severity
  triage gave it.
- A failed check that the change did not cause is never a follow-up. It counts
  as a known problem of its project. Open it in **Projects** or use
  `vespiary followups ls --for checks`.

A project tracks a finding by class, file and symbol. A reviewer might name
a function in one report and a field inside it in another. For open findings
and fixes waiting to land, those reports share a record when the source, class,
file, component and enclosing function match and the reports give both the
same suggestion and the same prose reproduction steps. Reports that name
sibling fields must name both fields in the reproduction steps. Distinct
findings in one review keep separate cards.
Another work item reporting it updates the text and raises the count. The highest
severity any report gave stays. If you dismissed it or exported it as an issue,
it stays off the list until a report is more severe than the one you saw. A
report from work that read personal notes never replaces the text of a record
others can read.

### What closes by itself

The daemon checks open follow-ups every two minutes, 50 at a time, and closes
the ones that no longer apply. The **Closed** filter shows the reason.

| Reason                                                                            | Exceptions                                                             |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| The work was cancelled, stopped, failed, replaced or taken out of the merge queue | Findings outside its scope, or that other work reported too            |
| The symbol or the file is gone from the target branch, which had it before        | Needs a clone on the primary that was fetched after the report         |
| A later review or a clean-up job says it is fixed, and that work landed           | Closes at once if the job shows that the target had the fix already    |
| All of CI passes on the branch, in runs that started after the last report        | Only known problems, and not with a choice of **Workflows to watch**   |
| Nobody reported it again for 30 days                                              | Critical and high severity, security, data loss, lost drafts, upgrades |

A [dismissed loop](review-autopilot.md#dismiss-a-waiting-loop) does not count as stopped work, so
dismissing closes none of its follow-ups.

Work with a live merge queue entry, or that you had reviewed by hand after its
loop ended, can still land, so its follow-ups stay open. If work lands within 30
days after its follow-ups were closed, they open again.

A new report of something the daemon closed opens it again too. Without a merge
queue, Vespiary knows that work landed from its merged pull request or from the
reviewed commit on the target branch. After a squash merge by hand it cannot
tell, so only the other rules apply.

After an upgrade the daemon applies these rules to the existing list in the same
small batches, moves failed checks to the known problems, and sends one alert
that says how many it closed.

### Who acts on them

Open **Follow-ups** in the dashboard. **Needs you** has what a person must
decide: critical and high severity security, data loss, lost draft and upgrade
problems, questions an agent asked, what two tries did not fix, and bugs
[reported by somebody](#bugs-noticed-outside-a-review) who may not start work. Fix it with an agent, with a note if
you like, or dismiss it to accept it. The sidebar and Overview count only these. A review loop that
waits for a decision is not a follow-up: **Needs you** links to **Review loops** when there are any.

The finding appears first on the card. Under **For agents**, choose **Job queued**
to see the fix job and its status. A repeat report stays with that job. If the
fix's own review still reports the defect, the same card returns to the open
list when the branch lands.

**Fix with an agent** adds a separate case in the same function to a fix that
has yet to start, if you queued that fix. If somebody else did, try again once it runs. Once the job is running, the next job waits for it and
continues from its branch. A waiting job uses the final commit once automatic
review releases the branch. If you request a continuation while an automatic
review controls the branch, try again after it finishes. Queue cases with
different continuation sources separately. Each case keeps its own outcome.

**For agents** has the rest. **Clean up** queues one job for up to 20 related
follow-ups of a project. The job checks each one against the target, closes what
is fixed already with its evidence, and fixes the rest on one branch that goes
through the usual review. What it could not fix returns to the list. One such
job runs per project at a time.

A follow-up gets two tries. A try is a fix job that ran and left the finding in
place, or one whose work was closed as the fix and a later review reported it
again. A job cancelled before it ran does not count. After the second try no
clean-up takes it, it moves to **Needs you**, and one alert names the jobs that
tried. You can still queue a fix with a note, or dismiss it. Follow-ups that had
two tries before an upgrade move there without an alert.

Vespiary starts a clean-up by itself, at most once a day per project whose review
loops are on. It uses your provider's usage: set `swarm.review.autoCleanUp` to
`false` to start them yourself. While reviews are paused, one that is queued already
waits too. It never takes what needs your decision, nor what
a job [filed](#bugs-noticed-outside-a-review) where its spawns need approval. A person has to approve
the landing where such a clean-up, or any the orchestrator queues, changes
[agent instructions, pipelines, hooks, ownership or what the checks
run](merge-queue.md#work-that-vespiary-started-by-itself), or takes tests away.

### Flaky and slow tests

Once a day Vespiary looks at what the checks of landed work showed on a project's default branch,
or where it has none on the branch with the most runs.
A test that passed and failed on the same commit on 2 commits, the last one recent, or that usually
takes more than 30 seconds, becomes a follow-up of its own: at most 10 flaky and 10 slow ones at a
time. [Checks](merge-queue.md) names such tests only for a check without a test reader that runs
Node's own test runner, Vitest or Playwright, or for one with a reader. Vitest names no test that
passed, so Vespiary cannot learn a flaky test of it without a reader.

The daily clean-up takes at most 5 of one kind in a job of their own, after critical and high
follow-ups. It is the same one clean-up a day, and at most four such jobs start by themselves in 30
days. Pausing reviews or `swarm.review.autoCleanUp: false` stops them, also one that already waits
in the queue. The job reads the names of the tests, which are data of your project. Agents can
neither queue these follow-ups nor run such a job again. You can, from **Follow-ups** or the job,
and dismiss a test to leave it alone for good.

**A person approves every landing of such a job**, also with a standing or automatic approval, as
Vespiary cannot tell from the output whether a test still runs and asks as much as before. The
request names a protected file first, if the change touches one, then one test file: one that lost
or skipped a test, else one with fewer assertions, else one that gained a retry, a timeout or a
wait. That is a guess: read the change.

No report of a job or a reviewer closes such a follow-up as repaired, and a job that says nothing
of a test keeps it until its work lands or ends. After a repair lands, only later runs count: if the
test shows the same again, it opens again, and after two repairs it moves to **Needs you**. When it
opens again after 90 days or more, its tries start at zero. Known limit: Vespiary does not
check that the named tests ran, so a deleted or renamed one looks like a repaired one. The request
lists their names, so check them in the change you approve.

A satellite can report what it likes, so only results from members of the cluster count. Where only
satellites run the checks, Vespiary learns nothing to repair. While a member of another Vespiary
release may lead, it neither notes tests nor queues such a job by itself.

### Commands

```sh
vespiary followups ls --for person
vespiary followups clean-up my-project
vespiary followups job <id> --note "Keep the old format"
vespiary followups dismiss <id> --reason "Works as intended"
```

`ls` without `--for` lists everything open except known failed checks. Agents
connected over MCP have `followups_list` and `followups_add`, and the
orchestrator can start a job with `followups_clean_up`.

Print Markdown with `vespiary followups export <id>`, or add `--issue` to
create an issue using the
project's connected GitHub or GitLab account. The account needs issue write
access. The registry retains the link to the exported issue. If the host
response is lost, retry the export. Vespiary looks for a hidden marker in
open and closed issues. The export stays pending while the outcome is
unknown to avoid creating duplicates. If you have verified on the host that
the earlier request created no issue, run
`vespiary followups export <id> --issue --confirmed-missing`. This checks
for the marker again and allows a new issue if it is still missing.
An incorrect confirmation can create a duplicate.

## Metrics

Work and job pages show round progress and the Overview links to work needing
attention. The scoped `GET /api/v1/review/metrics` endpoint returns blocker
counts, rounds to approval and the fraction of reviewed work items with an
effective approval.

## Completion checks and moving bases

Writable author jobs run the argument vectors in `mergeQueue.checks` in their worktrees.
Project overrides take precedence over instance settings. With `mergeQueue.jobChecks` set, a job
whose work can land through the merge queue alone runs that [shorter
list](merge-queue.md#run-fewer-checks-in-jobs) instead. You can add checks yourself or let
[agents propose them](merge-queue.md#let-agents-propose-checks). Configure lint, type checking,
formatting, and your project's test and Storybook commands there. Test commands can use
a project script to select affected tests. The executor runs checks with the setup
environment and keeps their output in the job log. By default it sends the end of a failing
output back to the same provider session for up to two repair turns.

While a merge of the target is pending, the checks see the resolved conflicts as staged, so that
tools such as lint-staged run on them. Conflicts without markers count once the agent confirmed
them. The index gets its bytes back after the checks, and Vespiary stages the work itself before
it commits. Vespiary's commits run no commit hooks, so name what a hook calls as checks.

Set `mergeQueue.firstFixModel` to a different `provider:model` to spend the first turn on a
fresh session in the same Git checkout. It gets a masked failure summary and a bounded diff,
and can inspect relevant files. It gets half the remaining job time, capped at three minutes. An
unavailable model or login, a timeout, no change or another failure leaves one turn for
the author. Inherited failures stay with the author. The executor runs the same checks
and the resulting commit follows the usual review and landing rules.

A job that exhausts the gate
ends with `blocked: gate failing` and the failing command's diagnostics. The job's prompt
names the commands and asks the agent to leave its changes uncommitted, because Vespiary
commits them only after they pass. [Pre-push hooks](git.md#hooks-and-landing) run after the
checks and share the repair turns.

For [checks with readers](merge-queue.md#compare-individual-tests), a fresh Git job
also runs the configured test commands after setup before the agent starts. Keep these
commands independent of other checks, free of changes to the checkout and of build output
that a later run would read. The job
compares its final run with that clean starting point. A check that hangs or leaves no
readable report there is judged by its exit code and output instead. The agent reads the failing tests
and their context, ignores unrelated failures and decides whether to ignore related ones
or defer the job. It records `Known check 1: ignore REASON` or `Known check 1: defer REASON`
in its result, using the command's position. Deferral stops the job. The result and the
review prompt include the reason and any flaky tests. Job details show the duration,
exit code and stop reason for each command attempt.

Before a writable job starts, the executor merges any newer target into the checkout,
keeping the job's edits. It fetches the target again before publishing the branch.

- **Clean merge.** When a review or the [merge queue](merge-queue.md) checks the result
  later, the executor can publish the updated branch directly. It combines independent
  additions to Markdown lists such as a changelog, keeping the target entries first.
  A shared indented continuation, even after blank lines, needs manual resolution.
  It runs configured project checks on the merged files and asks the agent for help if
  they fail. Pre-push hooks still run.
- **Conflict.** The executor asks the same provider session to resolve the conflicts and
  rerun the affected checks. Configured project checks run again. The job stays running
  under its original lease and deadline. If the session is unavailable, for example
  after a daemon restart, the job can go back to the same node with its edits intact.
  Neither path spends a retry attempt. Provider usage still counts.
- **Rebase queues.** If the job already has commits that the target lacks, the executor
  keeps the tested branch and records the newer target and any conflicts. This keeps the
  range linear so the queue can replay it if the target advances again.
- **No later check.** When neither reviews nor the merge queue cover the target, the agent
  must recheck the merged work even after a clean merge.

The executor bounds refresh turns and same-node retries to prevent a busy target from
keeping a job running indefinitely. After three refresh turns with a later check, it can
publish the tested branch with the newer target recorded as `targetCommit`. It also keeps
the tested base if the work already landed or the target history was rewritten. Remaining
conflicts appear in `targetConflicts`, an alert and the job result. Without a later check,
exhausting the same-node retries fails the job. A retry clears the previous stale-base
error from the active job and keeps the reason in its event history.

Jobs never push to the target itself. Integration jobs follow the
[merge queue's own rules](merge-queue.md#failure-handling).

For pushed work that joins the merge queue automatically, the prompt names any
checks the reviewer may skip. Only commands the executor recorded as passing on
the reviewed commit qualify. The reviewer still inspects the diff, reports skips
and supplies inspection evidence. The queue checks the integrated result.

When the finished job already lists conflicts with the target, the daemon
requests a base refresh before starting a review. If the refresh still has
conflicts or automatic fixes are off, the loop blocks.

A review starts with the same base check. It keeps the pinned commit, and its diff has only the
work's own changes: what the target gained later is left out, and so is what a fix took in
from the target between two rounds. Real conflicts trigger a branch refresh when automatic
fixes are enabled. The refresh merges the target without rewriting commits and hands
conflicts to the author. The refreshed branch must pass the gate before review. That review
covers everything since the last completed one, not only the resolved conflicts.

If the final fenced review or triage block is missing its outer JSON brace, the
executor asks the same session once for the corrected block when the provider
supports resuming it. This turn shares the job deadline. Vespiary accepts the
correction only if it preserves the original JSON values, then validates the
original prose and corrected block against the pinned commit and changed paths.
An unverifiable correction or other malformed JSON triggers a fresh review.
A job gets one correction, either of its JSON or of its fence.

[Provider policy refusals](review-autopilot.md#follow-a-work-item) get at most one
alternate model. Other failed reviewer jobs and invalid reports get up to two
retries, with delays of 15 and 30 seconds. A reviewer that declines the inspection or
leaves out its evidence requires another provider. Explicitly incomplete reports,
insufficient diff coverage and fence corrections that change the report leave the
series stuck without a retry, and so do exhausted retries.

A refused report sends the reason and the
changed paths back to the reviewer. If the list is unavailable or too large for the
prompt, the reviewer uses the checkout diff. After two refused reports the final
retry prefers another configured reviewer model when available. Account pins and
independent tie-break rules still apply. If the last report is refused, the alert
explains why and links to the work. Choose **Request a fresh review** on the review
loop to try again.

Only valid reviews spend rounds. A reproducible new test failure triggers the
usual automatic fix within those limits. If every blocker is in a test, a fix
limited to tests or snapshots that removes none goes straight to verification
after the usual fix report checks. Other test-only fixes require an owner
decision. A loosened test is a release blocker. With
[automatic extensions](review-autopilot.md#automatic-extensions) off, the first blocking review in
convergence mode beyond the soft limit asks for an owner decision with a blocker summary and
recommended action. Existing round grants and strict-mode round limits still apply.
