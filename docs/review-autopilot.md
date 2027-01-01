# Review autopilot

The daemon queues a read-only review when a writable job succeeds with a branch and a commit, and
reviews each automatic fix. The orchestrator can be offline. The cluster leader checks for work
every five seconds, and the database keeps each round with its queued job across restarts.
Installing this version leaves past jobs alone. New work follows the [convergence
policy](review-convergence.md) by default. Strict mode keeps the text verdict and the owner
escalation rules below.

## Configure a project

Open **Projects → Edit → Review**. A project inherits `swarm.review.enabled` (on),
`swarm.review.maxRounds` (7, range 1–20) and `swarm.review.provider` (the swarm provider unless
set). Reviews and fixes each take their own provider, model and reasoning effort. Fixes use the
worker defaults unless you override them, and can use a smaller model.

The Review panel saves `providerOverrides.review`. From the CLI, include any other existing
overrides when replacing this object. For example, on a project with no other overrides run

```sh
vespiary projects set demo providerOverrides '{"review":{"enabled":true,"maxRounds":4,"reviewer":{"provider":"codex","effort":"high"},"fix":{"provider":"claude","model":"sonnet"},"autoFix":true,"checks":"npm test"}}'
```

Only administrators and owners change a project's review settings. Guidance (`template`), triage
notes (`triage`) and checks (`checks`) supplement the [versioned review prompt](review-prompt.md),
and the daemon never edits these or the configured cap. `autoFix: false` leaves blockers for a
manual fix. To add approved work to the merge queue yourself, turn off its
[switch](merge-queue.md#queue-and-review). An `autoQueue` of false still does the same.

## Follow a work item

On a review or fix job, **View rounds** in its **Review loop** card leads to the original job. Each
attempt links to its report and records the reviewed SHA, findings, fix outcomes and independent
rulings. The daemon saves each transition, its audit entry and any queued job together, and the
dashboard follows `job.review` events live. A paused or blocked item leaves other branches free.

A report that fails validation shows why on the failed attempt. The loop retries twice with backoff
on the same commit, and these attempts do not count towards the round limit.
[Review retries](review-convergence.md#completion-checks-and-moving-bases) include the refusal and
the files to cover. After the last refusal, whoever may queue work in the project can choose
**Request a fresh review** on the loop, until that review job is deleted. The loop keeps its
attempts. The next cleanup stops showing a stuck loop as waiting once a later review approves its
current commit or the commit enters the merge queue.

If a provider declines the prompt or output under its policy, the loop spends one remaining retry on
another configured model, from the swarm fallbacks, providers with enabled accounts, the swarm
default and preferred models. Switching accounts is not enough. A tie-break or triage must also stay
independent of the original reviewer. With no eligible alternative, the loop asks the owner.

A triage, a tie-break and a non-writer for a queue fix go only to a provider that a node with job
slots can run: installed, signed in and matching the job's labels and node. A node that can take the
review now comes before one that is offline, draining or at a usage limit. While no node is
registered, none is ruled out.

With a review provider set, by the project's `reviewer` or by `swarm.review.provider`, these reviews
stay on it: another of its models, independent where required, comes before any other provider, also
while it waits for a node. Another provider is picked only when the set one has no independent model
that a node can run. Without a set provider, another provider comes before another model of the one
that reviewed. A queued review whose provider no node can run moves to such a reviewer when a node
asks for work. A node that is offline, draining or at a usage limit is waited for only in the
review's first 5 minutes in the queue. After that it no longer keeps the review on its provider. A
node heard from in the last minute counts as online.

Codex reviews keep the CLI home and temporary files apart in one private scratch space, and a PATH
alias warning alone does not stop them. A job at its time limit fails naming `swarm.jobTimeoutMin`.
A SIGTERM without that diagnosis is no proof of a timeout.

When a loop's reviews still could not run, its card shows when and on which version. Once a minute
the leader ends loops whose work landed or was replaced. For a loop that is left, a change of the
Vespiary version, `setupCommand` or `reviewInstall` allows one more review of the same commit, once
per loop, also for a failure from before an upgrade to this version. A newer manual review takes
precedence. A setup change made while the last attempt was running does not count, so request a
review yourself then.

- **Pause loop** holds queued children and future rounds. Running jobs can finish.
  Use **Resume loop** to continue. The equivalent commands are
  `vespiary jobs pause-autopilot JOB_ID` and `vespiary jobs resume-autopilot JOB_ID`.
- **Cancel loop** or `vespiary jobs cancel-autopilot JOB_ID` also cancels the active child
  and withdraws a pending decision. The `stop-autopilot` command withdraws the
  decision and lets children finish.
- **Cancel** on the job of a review or fix holds the loop without an alert. Resume that job to
  continue.
- **Settings → Swarm → Review → Pause all reviews** or `vespiary config set swarm.review.paused true`
  pauses every project, including explicitly enabled ones. Work completed during the
  pause waits for resume. Turning project review off prevents new loops and suspends the
  next step of existing ones.

A loop that waits for someone ends by itself, with its alerts and open decision, once its work is on
the target branch. A stuck or blocked one, or one whose fix failed or was cancelled, also ends once
another job took the work over with **Run again**, a retry or a further fix. Work landed outside the
merge queue counts too, while this node's clone shows that the whole change is there. For a stuck or
blocked loop in a GitHub project, [branch cleanup](git.md#cleanup) finding the commit on the target
is enough, so the primary needs no clone. If later commits changed the same lines, end the loop with
**Cancel loop** or [**Dismiss**](#dismiss-a-waiting-loop). Work whose only known target is its own
branch also stays until you do. Findings stay open if somebody asked for another review after the
work was approved or landed.

When a waiting loop ends because its work landed, Vespiary first files the blockers and
[follow-ups](review-convergence.md#what-is-filed) its reports still hold. If findings remain that
nothing filed, after that or after another job took over, an alert points you to the review history.

## Dismiss a waiting loop

Administrators and owners can dismiss a stuck loop, a loop with a failed fix, a loop that needs an
owner decision or a pending loop held by **Pause all reviews**. Choose **Dismiss** beside a loop
on Overview or on the **Review loops** page. **Dismiss all shown** covers the Overview preview.
Open **All review loops** and choose **Dismiss all waiting** to include the full list.

`vespiary jobs dismiss-autopilot` takes one or more original job IDs, or `--all`. A script confirms
with `--yes`.

In the API, send `{"action":"dismiss"}` to `POST /api/v1/jobs/JOB_ID/review-loop`, or
`{"ids":["JOB_ID","OTHER_JOB_ID"]}` to `POST /api/v1/review/loops/dismiss`. `GET
/api/v1/review/metrics` lists the dismissible IDs. The bulk response has `dismissed` and `skipped`
arrays: each loop is checked again, so one that started after the list loaded is skipped.

Dismissing is permanent. It:

- ends the loop, and withdraws its pending question and alert;
- cancels its queued and parked jobs, and lets one that is already running finish;
- approves nothing and resolves no finding. The reports stay in the job history, and follow-ups
  already filed stay open;
- returns the follow-ups that this work had taken over, as a clean-up does, to the list, unless the
  work is queued or approved anyway.

A manual review can still approve the pushed commit, and one that you queued since the loop got stuck
still counts.

## What happens between rounds

R00 covers the whole diff. Later rounds verify the previous blockers and inspect the whole remaining
change from the original target commit, files that only the first round changed included. If that
starting commit is missing, a review can still check the fix, but with branch pushes and the merge
queue on, the loop blocks enrollment and asks for the complete change on the current target. If a
previous review covered only the last fix, the loop requests a new review of the same commit from
the original base. The checkout can leave out changes inherited from the target while the review
keeps that base.

When publication found conflicts with the current target, the loop queues a writable refresh before
a reviewer. If the target has moved or its tip cannot be verified, the pinned review checks for
conflicts in its preflight. A conflict during review or triage also starts a refresh, and the next
review checks the updated commit and its resolution. Automatic fixes can merge the target even on
rebase queues, because the queue squashes the reviewed result. If automatic fixes are off or the
refresh still conflicts, the loop asks you to resolve it.

Stale edits that need simultaneous writers, two tabs or a refresh coinciding with a save are MINOR.
New findings in unchanged code are MINOR unless they concern security. Access failures, data leaks
or loss, upgrade breakage, wrong results, crashes or hangs on the main path, broken builds, failing
checks and violations of recorded decisions remain blockers. MINOR findings alone never start
another round.

The fix job gets the full report as quoted data, with MINORs summarized first if needed. Related
sites are grouped by component and failure class, such as stale edits, lost drafts, missing
authorization and lease races. The fixer searches for other sites, fixes the shared helper and adds
a parameterized regression test. Each blocker gets a named test, with the actual case values if
parameterized, or evidence for a dispute. A missing answer or an unfilled placeholder such as `%s`
or `${name}` stops the loop for owner review. Put a literal format token alone in backticks.
Independent rulings need the same evidence.

Fixes start at the reviewed SHA in a private detached checkout. The daemon publishes the result to
the original work branch with the usual protected-branch and fast-forward checks. In converge mode
it also pushes finished work that is still only on its node. It stops after two refused attempts,
but keeps trying every five minutes while the Git login is expired or the host is down. Retained
worktrees stay. For unpushed work, use the fix job's recorded commit on its node. No job gets
additional credentials.

Automatic reviews prefer subscription logins to metered API keys and use the same `swarm.fallbacks`
as other jobs at a usage limit. Pinned accounts wait for their login. The round shows the model the
executor reported, and the review job the fallback reason. A provider refusal retry considers the
same configured reviewers when queued and when leased, and excludes the refused targets both times.
Leasing respects node and account pins, waits through a pinned account's cooldown and asks the owner
when no node can run the retry under the account policy.

A dispute sends the previous report and evidence to a fresh read-only reviewer, preferably on
another configured provider or model. It verifies the fix and must rule on each dispute. The
tie-break counts as a round. A reviewer that declines the inspection or leaves out its evidence
takes a fresh review by another provider, or the loop stops as stuck. A [policy refusal by the
provider](#follow-a-work-item) gets one other model. A timeout, missing ruling or malformed verdict
gets up to two retries. See [review
recovery](review-convergence.md#completion-checks-and-moving-bases).

## Automatic extensions

**Give more rounds without asking** (`autoExtend`, under **Settings → Swarm → Review**) is on by
default, and a project can set it for itself. While it is on and fixes are automatic, Vespiary goes
on without a person: at the initial limit it adds `autoExtendRounds` (3, range 1–8), again at each
new limit, up to `maxTotalRounds` (12, range 1–20). That caps all unattended rounds, even if a
project sets a higher initial limit. A project can set both for itself. With the defaults, seven
rounds extend to ten and then twelve. Neither the triage limit (`softLimit`) nor a triage
recommendation asks anybody.

A person is asked once, with the blocker trend and report, when the ceiling is reached or the series
is stuck:

- a blocker is back after two fixes reported it fixed. In convergence mode the same file, symbol
  and class is the same blocker, however a review words it,
- two fixes in a row removed none of the blockers,
- neither of the last two fixes reported passing checks, or
- four fixes in a row did not lower the number of blockers, with two or more left. One new blocker
  per round counts as progress and goes on to the ceiling.

In convergence mode Vespiary runs an independent triage before that question, so that it can offer
to accept the findings. It does not repeat a failed one, and asks without one where none can be
queued. With `autoShipWhenTriaged`, triage also runs at its usual round and can approve. A fix
report with missing lines goes to the next review, unless it disputes a blocker.

Rounds that a person grants run as given, ended early only by a blocker that is back after two
claimed fixes, and then Vespiary goes on by itself again. An extra round only spends usage: it never
approves or lands work, and drops no finding.

With the setting off, a person is asked at every limit: the initial one, the triage limit, after a
triage and for a fix report with missing lines. Each grant and reason appear in the work history and
the `review.extended` audit entry, and the badge shows the round and whether the daemon extended it.

## Approval and owner decisions in strict mode

Approval applies only to the reviewed SHA, and the daemon dismisses it on a branch change or a new
review. The [merge queue](merge-queue.md#queue-and-review) checks the source tip again before
landing. Automatic enrollment takes pushed work, an enabled queue for the branch the work was built
for and a project that leaves its [switch](merge-queue.md#queue-and-review) on. Work for an unknown
or unserved branch stays reviewed without an alert. For a served branch with the switch off, the
owner gets a **ready to land** notification and can use the recorded commit. A fresh manual review
can approve the current pushed commit after a loop stops or waits for manual fixes. Once the loop
ended, **Run again** on a cancelled or failed review starts a new one whose verdict counts under the
manual enrollment settings. A branch change that supersedes a loop cancels queued reviews of its old
head, and so does a fix published on another branch for the commit it replaces. Running reviews can
finish, and their verdicts still have to match the head.

A stuck series, or blockers at a limit without an [automatic extension](#automatic-extensions), put
the item in **needs owner**, with related sites grouped by root cause. The request appears in
Approvals and under **Needs attention** in the notification center, and goes by private message to
those who may answer. Check the blocker trend, recommendation and report. The daemon applies the
answer. Owners have 24 hours to choose.

- **Three more rounds** (`vespiary approvals approve REF --three-rounds`) grants three rounds, even
  beyond the unattended ceiling.
- **Another round** (`vespiary approvals approve REF`) allows one extra round. Automatic extensions
  stay on afterwards. If the next step is a fix, automatic fixes must be on.
- **Accept findings** takes your passkey, unless a confirmation in that browser session [still
  counts](security.md#sensitive-actions), or your [own token](review-convergence.md#release-policy)
  with the `approve` and `manage` rights. It is for owners and whoever has `manage` in the project.
  The CLI on the server and agents cannot give it. It approves the listed findings for this review
  and commit, files follow-ups and submits the work to the merge queue. The verdict stays in the
  history. A new review or another commit needs its own approval, and checks, signatures and any
  landing decision still apply. If the queue cannot take the work, the request says why and leaves
  out this choice. Resolve that and reopen the request. See [CLI approval and
  recovery](cli.md#merge-queue).
- **Cancel loop** (`vespiary approvals deny REF`) stops the series without an alert. Expiry stops it
  too and leaves one.

Reaching the limit never authorizes landing. A plain approval only requests another round.
