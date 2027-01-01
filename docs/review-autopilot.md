# Review autopilot

The daemon queues a read-only review when a writable job succeeds with a branch and
a commit. It also reviews each automatic fix. The orchestrator can be offline.
The cluster leader checks for work every five seconds. The database keeps the round
and the queued job together across restarts. Installing this version leaves past jobs alone. New work items use
[convergence policy](review-convergence.md) by default. Choose strict mode to keep the
text verdict and owner escalation rules described below.

## Configure a project

Open **Projects → Edit → Review**. The project inherits `swarm.review.enabled` (on),
`swarm.review.maxRounds` (7, range 1–20) and `swarm.review.provider` (the swarm provider
unless set). Choose a provider, model and reasoning effort separately for reviews and
fixes. Fixes use the normal worker defaults unless you override them. You can
choose a smaller model for fixes, including those for failing tests.

The Review panel saves `providerOverrides.review`. From the CLI, include any other existing
overrides when replacing this object. For example, on a project with no other overrides run

```sh
vespiary projects set demo providerOverrides '{"review":{"enabled":true,"maxRounds":4,"reviewer":{"provider":"codex","effort":"high"},"fix":{"provider":"claude","model":"sonnet"},"autoFix":true,"checks":"npm test"}}'
```

Only administrators and owners can change project review settings. Project guidance
(`template`), triage notes (`triage`) and checks (`checks`) supplement the
[versioned review prompt](review-prompt.md). The daemon never edits these rules or
the configured cap. Set `autoFix` to false to leave blockers for a manual fix.
To add approved work to the merge queue yourself, turn off its
[switch](merge-queue.md#queue-and-review). An `autoQueue` of false still does the same.

## Follow a work item

Open **Work** and follow the review loop badge to the original job. Each attempt links to
its report and records the reviewed SHA, findings, fix outcomes and independent rulings.
The daemon saves each transition, its audit entry and any queued job together. The
dashboard follows `job.review` events live. A paused or blocked item leaves other
branches free to advance.

If a reviewer finishes but its report fails validation, the failed attempt shows why.
The loop can retry twice with backoff on the same commit, since the failed attempt did not
produce a usable verdict. These attempts do not count toward the review round limit.
[Review retries](review-convergence.md) include the refusal and the files to cover.
After the last refusal, anyone who may queue work in the project can choose
**Request a fresh review** on the loop. The action is not offered once that review job has been deleted. The next cleanup stops showing a stuck
loop as waiting once a later review approves its current commit or that commit
enters the merge queue. The loop keeps the recorded attempts.

If a provider declines the prompt or output under its policy, the loop uses one
remaining retry for another configured model. It considers swarm fallbacks, providers
with enabled accounts, the swarm default and preferred models. Switching accounts
alone is insufficient. A tie-break or triage must also remain independent of the
original reviewer. If no eligible alternative is available, the loop asks the owner.

A triage, a tie-break and a non-writer for a queue fix go only to a provider that a node with job
slots can run, judged as the queue judges it: installed, signed in, and matching the job's labels
and node. A node that can take the review now comes before one that is offline, draining or at a usage
limit.
While no node is registered, none of them is ruled out.

With a review provider set, by the project's `reviewer` or by `swarm.review.provider`, these
reviews stay on it: another of its models that is independent where required comes before any
other provider, also while it has to wait for a node. Another provider is picked only when the set
one has no independent model that a node can run. Without a set provider, another provider comes
before another model of the one that reviewed. A queued review whose provider no node can run
moves to such a reviewer when a node asks for work. A node that is offline, draining or at a usage
limit is waited for only in the review's first 5 minutes in the queue; after that it no longer
keeps the review on its provider. A node heard from in the last minute counts as online.

Codex reviews keep the CLI home and temporary files in separate directories inside
the same private scratch space. A PATH alias warning alone does not stop a review.
When the job reaches its time limit, the failure names `swarm.jobTimeoutMin`.
A SIGTERM without that diagnosis does not establish a timeout.

When the reviews of a loop still could not run, its card shows when that was and on which
version. Once a minute the leader ends loops whose work landed or was replaced. For a loop
that is left, a change of the Vespiary version, `setupCommand` or `reviewInstall` allows one
more review of the same commit, once per loop. A failure from before an upgrade to this
version gets that review too. A newer manual review takes precedence. A setup change made
while the last attempt was running does not count; request a review yourself in that case.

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

A loop that waits for someone ends by itself, with its alerts and open decision, once its work is
on the target branch. One that is stuck or blocked, or whose fix failed or was cancelled, also ends
once another job took the work over with **Run again**, a retry or a further fix. Work that somebody
landed outside the merge queue counts as on the target too, as long as this node's clone shows that
the whole change is there. For a stuck or blocked loop in a GitHub project,
[branch cleanup](git.md#cleanup) finding that commit on the target is enough, so the primary needs
no clone. If later commits changed the same lines, end the loop yourself with **Cancel loop** or
[**Dismiss**](#dismiss-a-waiting-loop). Work whose only known target is its own branch also stays
until you do. Findings stay open if somebody asked for another review after the work was approved or
landed.

When a waiting loop ends because its work landed, Vespiary first files the blockers and
[follow-ups](review-convergence.md#what-is-filed) that its reports still hold. If findings are left
that nothing filed, after that or after another job took over, an alert points you to the review
history.

## Dismiss a waiting loop

Administrators and owners can dismiss a stuck loop, a loop with a failed fix, a loop that needs an
owner decision or a pending loop held by **Pause all reviews**. Choose **Dismiss** beside a loop
on Overview or on the **Review loops** page. **Dismiss all shown** covers the Overview preview.
Open **All review loops** and choose **Dismiss all waiting** to include the full list.

Use `vespiary jobs dismiss-autopilot JOB_ID` for one loop, pass multiple original job IDs, or use
`vespiary jobs dismiss-autopilot --all`. To confirm from a script, pass `--yes`.

Through the API, send `{"action":"dismiss"}` to `POST /api/v1/jobs/JOB_ID/review-loop` for one
loop. For a selection, send `{"ids":["JOB_ID","OTHER_JOB_ID"]}` to
`POST /api/v1/review/loops/dismiss`. Get the IDs of dismissible loops from `GET /api/v1/review/metrics`.
The bulk response has `dismissed` and `skipped` ID arrays. Each loop is checked again when it is
dismissed, so a loop that started after the list loaded is skipped.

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

R00 covers the whole diff. Later rounds verify the previous blockers and inspect the
whole remaining change from the original target commit. This includes files that only
the first round changed. If that starting commit is missing, a review can still check
the fix. On a project with branch pushes and the merge queue enabled, the loop blocks
enrollment and asks for the complete change on the current target. If a previous
review covered only the last fix, the loop requests a new review of the same commit
from the original base. The checkout can adjust the diff to exclude changes inherited
from the target while keeping that original base on the review.

When publication already found conflicts against the current target, the loop queues a
writable refresh before starting a reviewer. If the target has moved or its tip cannot be
verified, the pinned review checks for conflicts during its normal preflight. A conflict
during review or triage also triggers a refresh. The next review checks the updated commit, including the
resolution. Automatic fixes can merge the target even on rebase queues because the
queue squashes the reviewed result. If automatic fixes are off or the refresh still
conflicts, the loop asks for manual resolution.

Stale edits requiring simultaneous writers, two tabs or a
refresh coinciding with a save are MINOR.
New findings in unchanged code are MINOR unless they concern
security. Access failures, data leaks or loss, upgrade breakage, wrong results, crashes
or hangs on the main path, broken builds, failing checks and violations of recorded
decisions remain blockers. MINOR findings alone never start another round.

The fix job gets the full report as quoted data. If necessary the daemon summarizes
MINORs first. It groups related sites by component and failure class, including stale
edits, lost drafts, missing authorization and lease races. The fixer searches for other
sites, fixes the shared helper and adds a parameterized regression test. It gives each
blocker a named test or evidence for a dispute. For a parameterized test, include
the actual case values. A missing answer or an unfilled placeholder such as `%s`
or `${name}` stops the loop for owner review. To discuss a literal format token
in evidence, put that token alone in backticks. The same evidence requirement
applies to independent rulings.

Fixes start at the reviewed SHA in a private detached checkout. The daemon publishes
the result to the original work branch using the usual protected-branch and fast-forward
checks. In converge mode the daemon also pushes finished work that is still only on its
node. It stops after two refused attempts, but keeps trying every five minutes while the
Git login is expired or the host is down. Retained worktrees stay intact. For unpushed
work, use the fix job's recorded commit on its execution node. No job gets additional
credentials. Automatic reviews prefer eligible subscription logins to metered API keys and
use the same `swarm.fallbacks` as other jobs at a usage limit. Pinned accounts
wait for their login. The review round shows the model reported by the executor
when known, alongside the provider. The review job shows the fallback reason.
A provider refusal retry considers the same configured
reviewer choices when queued and when leased, and excludes the refused targets at
both steps. Leasing respects node and account pins. It waits through a pinned
account's cooldown and asks the owner when no eligible node can run the retry
with the configured account policy.

A dispute sends the previous report and evidence to a fresh read-only reviewer. The
daemon prefers a different configured provider or model when available. That reviewer
verifies the fix and must rule on each dispute. The tie-break counts as a review round.
A reviewer that declines the inspection, or leaves out its evidence, requires a fresh
review by another provider. If none is available, the loop stops as stuck. A
[policy refusal by the provider](#follow-a-work-item) gets one other model. A timeout, missing ruling or malformed verdict can
get up to two retries. See [review recovery](review-convergence.md#completion-checks-and-moving-bases).

## Automatic extensions

In **Settings → Swarm → Review**, **Give more rounds without asking** (`autoExtend`) is on by
default. A project can turn it on or off for itself. While it is on and fixes are automatic,
Vespiary goes on without a person: at the initial limit it adds `autoExtendRounds` (3 by default,
range 1–8) and can do so again at the new limit. `maxTotalRounds` (12 by default, range 1–20) caps
all unattended rounds, even if a project sets a higher initial limit. A project can set both for
itself, in its review settings, and then its own values count instead. With defaults, the daemon
extends seven rounds to ten and then to twelve. Neither the triage limit (`softLimit`) nor what
triage recommends asks anybody by itself.

A person is asked once, with the blocker trend and the report, when the ceiling is reached or the
series is stuck:

- a blocker is back after two fixes reported it fixed. In convergence mode the same file, symbol
  and class is the same blocker, however a review words it,
- two fixes in a row removed none of the blockers,
- neither of the last two fixes reported passing checks, or
- four fixes in a row did not lower the number of blockers, with two or more left. One new blocker
  per round counts as progress and goes on to the ceiling.

In convergence mode Vespiary runs an independent triage before that question, so that it can offer
to accept the findings. It does not repeat a failed one, and it asks without one where none can be
queued. With `autoShipWhenTriaged`, triage also
runs at its usual round and can approve. A fix report with missing lines goes to the next review,
unless it disputes a blocker.

Rounds a person grants run as given, ended early only by a blocker that is back after two claimed
fixes. Afterwards Vespiary goes on by itself again. An extra round only spends usage: it never
approves or lands work, and drops no finding.

With the setting off, a person is asked at every limit: at the initial limit, at the triage limit,
after a triage and for a fix report with missing lines. Each grant and its reason appear in the
work history and the `review.extended` audit entry. The badge shows the current round and whether
the daemon extended it.

## Approval and owner decisions in strict mode

Approval applies only to the reviewed SHA. The daemon dismisses it when it observes a
branch change or a new review. The [merge queue](merge-queue.md#queue-and-review)
rechecks the source tip before landing. Automatic enrollment requires pushed work,
an enabled queue for the branch the work was built for and a project that does not turn off its
[switch](merge-queue.md#queue-and-review). Work for an unknown or unserved branch stays reviewed
without an alert. For a served branch with the switch off, the owner
gets a **ready to land** notification and can use the recorded commit.
A fresh manual review can approve the current pushed commit after a loop stops or
waits for manual fixes. When the loop has ended, **Run again** on a cancelled or failed
review starts a new review so its verdict can count under the usual manual enrollment settings.
A branch change that supersedes a loop cancels queued reviews pinned to its old head. A published
fix on another branch also cancels queued reviews of the commit it replaces. Reviews already
running can finish, and their verdicts still have to match the current head.

A stuck series and blockers at a limit without an
[automatic extension](#automatic-extensions) put the item in **needs owner**, with related sites
grouped by root cause. The decision request appears in Approvals and the
notification center’s **Needs attention** section, and goes by private message to the people who may
answer it. Check the blocker trend, recommendation and report. The daemon applies the owner's answer
automatically. Owners have 24 hours to choose.

- **Three more rounds** (`vespiary approvals approve REF --three-rounds`) grants
  three rounds, even beyond the unattended ceiling.
- **Another round** (`vespiary approvals approve REF`) allows one extra round for this item.
  Automatic extensions stay on afterwards.
  If the next step is a fix, automatic fixes must be enabled.
- **Accept findings** asks you to confirm with your passkey, unless your confirmation in that
  browser session [still counts](security.md#sensitive-actions). Like the other answers it is for owners and for whoever has `manage` in the project. The
  CLI on the server, API tokens and agents cannot give it. It approves the listed
  findings for this review and commit, files follow-ups and submits the work to the merge queue.
  The reviewer’s verdict stays in the history. A new review or a different commit needs its own
  approval. Checks, signatures and any separate landing decision still apply.
  If the queue cannot take the work, the request explains why and leaves out this choice.
  Resolve the problem and reopen the request to see the available choices.
  See [CLI approval and recovery](cli.md#merge-queue).
- **Cancel loop** (`vespiary approvals deny REF`) stops the series without an alert. Expiry also
  stops it and leaves one.

Reaching the limit never authorizes landing. A plain approval only requests another round.
