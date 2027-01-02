# Review loops

The **Review loops** card on the Overview page lists loops that run or wait for a person, those that
need you first, counted as **review loops waiting for a decision**: a question to answer, a failed
fix or a stuck loop. Each says what to do and how many blockers the last review left. While review
autopilot is paused, pending loops say that they wait for reviews to resume. Administrators and
owners can [dismiss](review-autopilot.md#dismiss-a-waiting-loop) waiting loops. **All review loops**
opens the full list.

Each reviewed work item takes the original job ID as its chain ID. The first review covers the whole
branch, and later ones verify prior blockers and inspect the fix diff. Every completed round records
the policy, checkout, findings and effective verdict. `GET /api/v1/review/metrics` reports
`refusedPer100` for visible projects: refusals and missing inspection evidence per 100 finished
review reports, without runner failures and independent triage. It is `null` without reports, and
older failed attempts lack this classification.

On the job page, rounds scroll inside the **Review loop** card. A round shows up to four findings,
blockers first, and **Show more** opens the rest. Your follow-up drafts stay while you are on the
job page.

Converge is the default. `vespiary config set swarm.review.convergence strict` applies the [strict
verdict and blocker rules](review-prompt.md) to new work items, and a project's
`providerOverrides.review.convergence` overrides it. The mode is recorded when the chain starts.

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

Release classes cover access control, data or draft loss, upgrade breakage, crashes or hangs,
failing checks, wrong results and violations of recorded decisions.

After the first review, a new finding blocks only when the fix introduced it, or it is a release
class that is reproduced or has critical or high severity in an ordinary single-user flow. Nothing
else new blocks, whatever its severity, so later rounds cannot widen the scope. Triage and the round
limits weigh only the blockers these rules keep. The review panel marks a reviewer blocker that does
not block as downgraded by policy. The table says **Follow-up** for these, but only some reach the
list of [follow-ups](#follow-ups).

When a blocker class recurs in a component, the next fix gets the related findings. It searches
every site, fixes the shared helper, adds a parameterized regression test and reports each covered
site with a `Sweep site: file#symbol` line and its coverage.

Three reviews in a row with one or two blockers, or reaching `swarm.review.softLimit` (4), start
independent release triage on another provider or model, else another account of the original
provider. The daemon checks the executed targets and asks the owner when independent evidence is
unavailable. Triage returns severity, reachability and a justified ship decision for each remaining
blocker. When every answer recommends shipping, somebody with `manage` in the project can accept the
findings, run another fix round, request a class sweep or cancel. Turning on
`swarm.review.autoShipWhenTriaged` (off by default) records the triage outcome and files follow-ups
on the exact triaged commit. Automatic triage cannot put changes-requested work in the queue:
somebody who may answer the loop has to accept the findings with a passkey or their own token, or a
new review has to approve the commit. The merge queue still applies its landing policy and required
checks. To add approved work yourself, turn off [its switch](merge-queue.md#queue-and-review).

A [personal access token](security.md) with the `approve` and `manage` rights can accept the
findings too. It names the request: `POST /api/v1/approvals/A-12/approve` with `{ "reviewChoice":
"land", "confirm": "A-12" }`. Revoking the token takes its yes back, while an expired token keeps it
until Vespiary removes the token, 7 days after it expired. Tokens of jobs, nodes and the
orchestrator cannot accept findings, and in a cluster with a member of another release only a
passkey can.

A fix or review parked for a [temporary failure](architecture.md#the-queue) waits in its round
for the queue to reconsider it. Other failed fixes and reviews are retried twice with backoff,
then the work item is stuck. A finished fix
that could not be committed, for example for lack of the signing key, waits for you instead.
Publication retries use the saved commit and the usual branch protection checks. A satellite retries
transport failures during completion while its grant is valid, and the primary can retry through its
tunnel afterwards. If the saved commit is unavailable, the next round waits and the item is stuck
with the executor node recorded. An expired login, a rate limit or an unreachable Git host uses up
no retry. A missing permission or a wrong setting does. A loop also ends when the job changed
nothing. Once the branch is available, a fresh manual review can assess the saved commit.

## Reviewer contract

Keep the human-readable report and end it with a fenced `vespiary-review` block of JSON. The schema
is in [`src/review/contract.mjs`](../src/review/contract.mjs). Version 1 has `version`, `head`,
`status`, `inspected` and `findings`, with the full checked-out commit SHA as `head`. Independent
`vespiary-triage` blocks have `answers` instead of `findings`. Both require `inspected`, even with
no issues.

- Set `sha` to the same full SHA as `head`.
- List distinct repository-relative paths you opened in `files`. The executor collects the changed
  paths with Git before the reviewer starts. A review must cover every changed file. Extra paths are
  recorded and ignored, and make up for no missing one. Duplicate entries and out-of-range indices
  invalidate the report. Independent triage accepts only changed files and needs at least half,
  rounded up. Use the diff base of the checkout instructions if there is one, else the comparison
  base of the review task. For large diffs, `files` can hold distinct zero-based indices of opened
  paths, against the same base and in the order of `git diff --no-ext-diff --no-textconv --name-only
  -z BASE HEAD --` at the repository root.
- Give `checks` at least one entry with the actual `command` and its nonempty `result`, such as
  `{"command":"git diff --check BASE HEAD","result":"exit 0, no whitespace errors"}`.

Missing diff data or insufficient evidence makes the report incomplete. Use single-line file names
and symbols, so that a fix can cite each sweep site. Every finding has these fields:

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

For a wrong result, use `wrong-result` with the expected and actual output. For a violation of a
recorded decision, use `decision-violation` and cite the decision. Mark both blocking when in scope.
The daemon goes by the class, not the wording of a `logic` finding.

Use `out-of-scope` with `blocking: false` for a defect already on the target base, and for its
missing tests. Use `pre-existing-in-branch` for work this branch added before the current fix.
Reserve `test-gap` for missing coverage alone, and report a regression under its own class even if
it also lacks a test.

Omit `id` from findings. The daemon computes the lowercase SHA-256 of the UTF-8 bytes of
`JSON.stringify([location.file, location.symbol, class])` after validation, ignores IDs from older
reviewers and rejects duplicate sites. Keep symbols and component names stable across rounds, though
line numbers may change. Triage answers still need the exact IDs of the request.

Report every finding, or an empty array after a complete review without any. Set `status` to
`complete` only after you inspected the code and finished, else `incomplete`, in triage too. Keep
the report within 64 KiB and its JSON within 56 KiB. If the JSON is complete and matches the
checkout and changed paths, a reviewer with session support gets one turn to fix a `json` fence tag
or a missing closing fence. A correction that changes other text is rejected, and an incomplete
inspection cannot be corrected.

## Follow-ups

A follow-up is a defect somebody can hit that nothing has fixed yet: one the review loop left, or a
bug an agent noticed elsewhere. The review report keeps the rest: low severity, polish,
documentation, missing tests and unreachable findings. A later round can still fix those.

### Bugs noticed outside a review

Jobs and the orchestrator file a bug with the `followups_add` MCP tool: a job one outside its task,
the orchestrator one it saw in a job report, failed job or message. Reviews report in their findings
instead. The tool takes the file, symbol, class, severity from `medium` up and what is wrong. A job
files at most 10, reopened ones included, and only for its own project while it runs. The same file,
symbol and class is one record, shared with reviews. A listed bug keeps its text, and a dismissed
one stays dismissed.

Filing a bug starts nothing that its reporter could not have started:

| Who reported it                                                         | Who can start the fix                                     |
| ----------------------------------------------------------------------- | --------------------------------------------------------- |
| The orchestrator, on its own or for somebody who may request jobs there | A clean-up, also the daily one                            |
| A job                                                                   | The orchestrator, by name, or a person. Not the daily one |
| A writing job where `spawn.requireApproval` is off                      | A clean-up, also the daily one                            |
| Somebody who may not request jobs there, or while a remote runner asked | A person, under **Needs you**                             |

The orchestrator names the message it files a bug for. While a message from somebody who may not
request jobs in the project is open, a bug it files there without naming one waits for a person too.
A later report that may do more, such as the orchestrator confirming a job's bug, takes the record
over with its own text.

For what a job filed, the orchestrator has to name each bug in the `include` of
`followups_clean_up`. `followups_list` shows those whole, with their full id.

A fix job's prompt starts every line of a report with `> `, so a report cannot pass for a person's
words. Whoever's job filed a bug, or whose request the orchestrator passed on, counts as a
contributor of its fix and as having asked for it. So where people may not approve their own work,
they cannot approve it, and the orchestrator approves it only if they may approve landings in the
project.

### What is filed

- A finding outside the change's scope is filed at once, because the loop will not touch it. Others
  wait until the work is approved or the loop asks a person.
- The next reviewer sees what earlier rounds left and the open follow-ups whose code is on the
  target, and says which the change fixes and which remain. One that the change causes or worsens is
  an ordinary finding, so it can block.
- A blocker that you or triage let through is always filed, with triage's severity.
- A failed check that the change did not cause is never a follow-up. It is a known problem of its
  project: see **Projects** or `vespiary followups ls --for checks`.

A project tracks a finding by class, file and symbol, although one reviewer may name a function and
another a field in it. Open findings and fixes waiting to land share a record when source, class,
file, component and enclosing function match and the reports give the same suggestion and prose
reproduction steps. Reports naming sibling fields must name both in the steps. Distinct findings of
one review keep separate cards. A report from another work item updates the text and raises the
count, and the highest severity stays. A dismissed or exported finding stays off the list until a
report is more severe than the one you saw. A report from work that read personal notes never
replaces text that others can read.

### What closes by itself

Every two minutes the daemon checks 50 open follow-ups and closes those that no longer apply. The
**Closed** filter shows why.

| Reason                                                                            | Exceptions                                                             |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| The work was cancelled, stopped, failed, replaced or taken out of the merge queue | Findings outside its scope, or that other work reported too            |
| The symbol or the file is gone from the target branch, which had it before        | Needs a clone on the primary that was fetched after the report         |
| A later review or a clean-up job says it is fixed, and that work landed           | Closes at once if the job shows that the target had the fix already    |
| All of CI passes on the branch, in runs that started after the last report        | Only known problems, and not with a choice of **Workflows to watch**   |
| Nobody reported it again for 30 days                                              | Critical and high severity, security, data loss, lost drafts, upgrades |

A [dismissed loop](review-autopilot.md#dismiss-a-waiting-loop) does not count as stopped work, so
dismissing closes none of its follow-ups.

Work with a live merge queue entry, or that you had reviewed by hand after its loop ended, can still
land, so its follow-ups stay open. If it lands within 30 days after they closed, they reopen. So
does a new report of anything the daemon closed. Without a merge queue, Vespiary knows of a landing
from the merged pull request or the reviewed commit on the target, so after a squash merge by hand
only the other rules apply. After an upgrade the daemon applies these rules to the existing list in
small batches, moves failed checks to the known problems and sends one alert with the number it
closed.

### Who acts on them

Open **Follow-ups** in the dashboard. **Needs you** has what a person must decide: critical and high
severity security, data loss, lost draft and upgrade problems, agents' questions, what two tries did
not fix and bugs [reported by somebody](#bugs-noticed-outside-a-review) who may not start work. Fix
one with an agent, with a note if you like, or dismiss it to accept it. The sidebar and Overview
count only these. A review loop that waits for a decision is not a follow-up: **Needs you** links to
**Review loops**.

The card shows the finding first. Under **For agents**, **Job queued** shows the fix job and its
status, and a repeat report stays with that job. If the fix's own review still reports the defect,
the same card returns to the open list when the branch lands.

**Fix with an agent** adds another case in the same function to a fix you queued that has not
started. If somebody else queued it, try again once it runs. While a fix runs, the next job waits
for it and continues from its branch, or from the final commit once automatic review releases the
branch. While an automatic review controls the branch, try again after it finishes.

Select up to 100 findings together. Before you confirm, the dialog lists the findings for each
job. Cases that build on different fixes go to separate jobs, as do different projects, repositories
and base branches. Private findings stay apart from shared ones. Repairs of flaky or slow tests
keep their own approval requirements. Every job gets the same optional note, so include only what
you want to share with all of them. If a job cannot be queued, the dialog says why. The other
jobs keep their findings. If the outcome is unknown, refresh and check whether those findings
already have a job. Select only open findings when you retry. If they share the same last submitted
decision note, the dialog fills it in. Edits to that selection, including clearing the note,
take precedence until you submit them.

**For agents** has the rest. **Clean up** queues one job for up to 20 related follow-ups of a
project. It checks each against the target, closes what is already fixed with evidence and fixes the
rest on one branch that gets the usual review. What it could not fix returns to the list. One such
job runs per project at a time.

A follow-up gets two tries: a fix job that ran and left the finding, or one whose work was closed as
the fix and a later review reported it again. A job cancelled before it ran does not count. After
the second, no clean-up takes it, it moves to **Needs you** and one alert names the jobs. You can
still queue a fix with a note, or dismiss it. Follow-ups with two tries before an upgrade move there
without an alert.

Vespiary starts a clean-up by itself, at most once a day per project with review loops on. It uses
your provider's usage: `swarm.review.autoCleanUp: false` leaves the start to you. While reviews are
paused, a queued one waits too. It never takes what needs your decision, nor a bug that a job
[filed](#bugs-noticed-outside-a-review) where its spawns need approval. A person has to approve the
landing where such a clean-up, or any the orchestrator queues, changes [agent instructions,
pipelines, hooks, ownership or what the checks
run](merge-queue.md#work-that-vespiary-started-by-itself), or takes tests away.

### Flaky and slow tests

Once a day Vespiary looks at the checks of landed work on a project's default branch, or else on the
branch with the most runs. A test that passed and failed on the same commit on 2 commits, the last
one recently, or that usually takes more than 30 seconds, becomes a follow-up, at most 10 flaky and
10 slow ones at a time. [Checks](ci-observe.md#see-how-the-checks-do) names such tests only with
a test reader, or for Node's own test runner, Vitest or Playwright without one. Vitest names no
passing test, so without a reader Vespiary cannot learn its flaky tests.

The daily clean-up takes at most 5 of one kind in a job of their own, after critical and high
follow-ups. It is the same one clean-up a day, and at most four such jobs start by themselves in 30
days. Pausing reviews or `swarm.review.autoCleanUp: false` stops them, queued ones included. A pause
also holds what the agent of such a job queues. The job
reads the test names, which are data of your project. Agents can neither queue these follow-ups nor
run such a job again. You can, from **Follow-ups** or the job, and you can dismiss a test for good.

**A person approves every landing of such a job**, also with a standing or automatic approval, as
Vespiary cannot tell from the output whether a test still runs and asks as much as before. The
request names a protected file first, if the change touches one, then one test file: one that lost
or skipped a test, else one with fewer assertions, else one that gained a retry, timeout or wait.
That is a guess: read the change.

No job or review report closes such a follow-up as repaired, and a job that says nothing of a test
keeps it until its work lands or ends. After a repair lands, only later runs count: if the test
shows the same again, the follow-up reopens, and after two repairs it moves to **Needs you**. One
that reopens after 90 days or more starts with no tries. Known limit: Vespiary does not check that
the named tests ran, so a deleted or renamed one looks repaired. The request lists their names, so
check them in the change you approve.

A satellite can report what it likes, so only results from members of the cluster count. Where only
satellites run the checks, Vespiary learns nothing to repair. While a member of another release may
lead, it neither notes tests nor queues such a job, also not when you ask: the answer names the
member. Jobs queued earlier still run. Do not add a member of 0.2.x that can lead: it reads the
noted tests as ordinary follow-ups and can repair and land them without asking.

### Commands

```sh
vespiary followups ls --for person
vespiary followups clean-up my-project
vespiary followups job <id> --note "Keep the old format"
vespiary followups dismiss <id> --reason "Works as intended"
```

`ls` without `--for` lists everything open except known failed checks. Over MCP, agents have
`followups_list` and `followups_add`, and the orchestrator has `followups_clean_up`.

`vespiary followups export <id>` prints Markdown, and `--issue` creates an issue with the project's
GitHub or GitLab account, which needs issue write access. The follow-up keeps the link. If the
host's response is lost, retry: Vespiary looks for a hidden marker in open and closed issues, and
the export stays pending while the outcome is unknown. Only if you verified on the host that no
issue was created, run `vespiary followups export <id> --issue --confirmed-missing`. It checks for
the marker again. A wrong confirmation can create a duplicate.

## Metrics

Work and job pages show round progress. The scoped `GET /api/v1/review/metrics` returns blocker
counts, rounds to approval and the share of reviewed work items with an effective approval.

## Completion checks and moving bases

Writable jobs run the argument vectors of `mergeQueue.checks` in their worktrees, project overrides
first. With `mergeQueue.jobChecks`, a job whose work can land through the merge queue alone runs
that [shorter list](merge-queue.md#run-fewer-checks-in-jobs). Add checks yourself or let [agents
propose them](merge-queue.md#let-agents-propose-checks): lint, type checking, formatting and your
test and Storybook commands. A test command can use a project script that picks affected tests. The
executor runs checks in the setup environment, logs their output in the job log and sends the end of
a failing output back to the same provider session for up to two repair turns.

While a merge of the target is pending, checks see the resolved conflicts as staged, so tools such
as lint-staged run on them. Conflicts without markers count once the agent confirmed them. The index
gets its bytes back afterwards, and Vespiary stages the work itself before it commits. Its commits
run no commit hooks, so name what a hook calls as checks.

Set `mergeQueue.firstFixModel` to a different `provider:model` to spend the first repair turn on a
fresh session in the same checkout. It gets a masked failure summary and a bounded diff, and can
inspect files. It gets half the remaining job time, at most three minutes. If the model or login is
unavailable, it times out, changes nothing or fails otherwise, one turn remains for the author.
Inherited failures stay with the author. The same checks run and the commit follows the usual review
and landing rules.

A job that uses up these turns ends with `blocked: gate failing` and the failing command's
diagnostics. Its prompt names the commands and asks the agent to leave changes uncommitted, because
Vespiary commits only after they pass. [Pre-push hooks](git.md#hooks-and-landing) run after the
checks and share the repair turns.

For [checks with readers](merge-queue.md#compare-individual-tests), a new Git job also runs the
configured test commands after setup, before the agent starts. Keep these commands independent of
other checks, and free of changes to the checkout and of build output that a later run would read.
The final run is compared with that clean start. A check that hangs or leaves no readable report
there is judged by exit code and output. The agent reads the failing tests, ignores unrelated
failures, decides whether to ignore related ones or defer the job, and records
`Known check 1: ignore REASON` or `Known check 1: defer REASON` in its result, by the command's
position. Deferral stops the job. The result and review prompt include the reason and any flaky
tests, and job details show each attempt's duration, exit code and stop reason.

Before a writable job starts, the executor merges a newer target into the checkout, keeping the
job's edits. It fetches the target again before it publishes the branch.

- **Clean merge.** When a review or the [merge queue](merge-queue.md) checks the result later, the
  executor can publish the updated branch directly. It combines independent additions to Markdown
  lists such as a changelog, target entries first. A shared indented continuation, even after blank
  lines, needs manual resolution. Project checks run on the merged files, with the agent's help if
  they fail, and pre-push hooks still run.
- **Conflict.** The same provider session resolves the conflicts and reruns the affected checks, and
  project checks run again. The job stays running under its lease and deadline. If the session is
  gone, for example after a daemon restart, the job can return to the same node with its edits.
  Neither spends a retry, and provider usage still counts.
- **Rebase queues.** If the job already has commits that the target lacks, the executor keeps the
  tested branch and records the newer target and conflicts, so the range stays linear for the queue
  to replay.
- **No later check.** When neither reviews nor the merge queue cover the target, the agent must
  recheck the merged work even after a clean merge.

Refresh turns and same-node retries are bounded, so a busy target cannot keep a job running forever.
After three refresh turns with a later check, the executor can publish the tested branch with the
newer target as `targetCommit`. It also keeps the tested base if the work already landed or the
target history was rewritten. Remaining conflicts appear in `targetConflicts`, an alert and the job
result. Without a later check, running out of same-node retries fails the job. A retry clears the
stale-base error and keeps the reason in the event history.

Jobs never push to the target itself. Integration jobs follow the
[merge queue's own rules](merge-queue.md#failure-handling).

For pushed work that joins the merge queue by itself, the prompt names the checks the reviewer may
skip: only commands the executor recorded as passing on the reviewed commit. The reviewer still
inspects the diff, reports skips and gives inspection evidence. The queue checks the integrated
result.

When a finished job already lists conflicts with the target, the daemon requests a base refresh
before the review. If conflicts remain or automatic fixes are off, the loop blocks.

A review starts with the same base check. It keeps the pinned commit, and its diff has only the
work's own changes, without what the target gained later or a fix took from it between rounds. With
automatic fixes on, real conflicts start a branch refresh, which merges the target without rewriting
commits and hands conflicts to the author. The refreshed branch must pass the gate before review,
and that review covers everything since the last completed one.

If the final review or triage block is missing its outer JSON brace, the executor asks the same
session once for the corrected block, where the provider can resume it, within the job deadline.
Vespiary accepts it only if it keeps the original JSON values, then validates the original prose and
corrected block against the pinned commit and changed paths. An unverifiable correction or other
malformed JSON takes a fresh review. A job gets one correction, of its JSON or its fence.

[Provider policy refusals](review-autopilot.md#follow-a-work-item) get at most one other model.
Other failed reviewer jobs and invalid reports get up to two retries, after 15 and 30 seconds. A
reviewer that declines the inspection or leaves out its evidence requires another provider.
Incomplete reports, insufficient diff coverage and fence corrections that change the report leave
the series stuck without a retry. So do used-up retries.

A refused report sends the reason and changed paths back to the reviewer. If the list is unavailable
or too large for the prompt, the reviewer uses the checkout diff. After two refusals the final retry
prefers another configured reviewer model, with account pins and tie-break independence still
applying. If that report is refused too, the alert says why and links to the work, and **Request a
fresh review** on the loop tries again.

Only valid reviews spend rounds. A reproducible new test failure gets the usual automatic fix within
those limits. If every blocker is in a test, a fix limited to tests or snapshots that removes none
goes straight to verification after the usual fix report checks. Other test-only fixes need an owner
decision. A loosened test is a release blocker. With [automatic
extensions](review-autopilot.md#automatic-extensions) off, the first blocking review in convergence
mode past the soft limit asks an owner, with a blocker summary and recommended action. Round grants
and strict-mode limits still apply.
