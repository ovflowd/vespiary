# Review autopilot

The daemon queues a read-only review when a writable job succeeds with a branch and
a commit. It also reviews each automatic fix. The orchestrator can be offline.
The cluster leader checks for work every five seconds. The database keeps the round
and the queued job together across restarts. Installing this version leaves past jobs alone.

## Configure a project

Open **Projects → Edit → Review**. The project inherits `swarm.review.enabled` (on),
`swarm.review.maxRounds` (7, range 1–7) and `swarm.review.provider` (the swarm provider
unless set). Choose a provider, model and reasoning effort separately for reviews and
fixes. Fixes use the normal worker defaults unless you override them.

The Review panel saves `providerOverrides.review`. From the CLI, include any other existing
overrides when replacing this object. For example, on a project with no other overrides run

```sh
vespiary projects set demo providerOverrides '{"review":{"enabled":true,"maxRounds":4,"reviewer":{"provider":"codex","effort":"high"},"fix":{"provider":"claude","model":"sonnet"},"autoFix":true,"autoQueue":false,"checks":"npm test"}}'
```

Only administrators and owners can change project review settings. Project guidance
(`template`), triage notes (`triage`) and checks (`checks`) supplement the
[versioned review prompt](review-prompt.md). The daemon never edits these rules or
the configured cap. Set `autoFix` to false to leave blockers for a manual fix.
Set `autoQueue` to false for manual enrollment.

## Follow a work item

Open **Work** and follow the review loop badge to the original job. Each attempt links to
its report and records the reviewed SHA, findings, fix outcomes and independent rulings.
The daemon saves each transition, its audit entry and any queued job together. The
dashboard follows `job.review` events over SSE. A paused or blocked item leaves other
branches free to advance.

- **Pause loop** holds queued children and future rounds. Running jobs can finish.
  Use **Resume loop** to continue. The equivalent commands are
  `vespiary jobs pause-autopilot JOB_ID` and `vespiary jobs resume-autopilot JOB_ID`.
- **Cancel loop** or `vespiary jobs cancel-autopilot JOB_ID` also cancels the active child
  and withdraws a pending decision. The older `stop-autopilot` command withdraws the
  decision and lets children finish.
- **Settings → Swarm → Review → Paused** or `vespiary config set swarm.review.paused true`
  pauses every project, including explicitly enabled ones. Work completed during the
  pause waits for resume. Turning project review off prevents new loops and suspends the
  next step of existing ones.

## What happens between rounds

R00 covers the whole diff. Later rounds verify the previous blockers and check lines
changed since that review. New findings in unchanged code are MINOR unless they concern
security. Access failures, data leaks or loss, upgrade breakage, wrong results, crashes
or hangs on the main path, broken builds, failing checks and violations of recorded
decisions remain blockers. MINOR findings alone never start another round.

The fix job gets the full report as quoted data. If necessary the daemon summarizes
MINORs first. It groups related sites by component and failure class, including stale
edits, lost drafts, missing authorization and lease races. The fixer searches for other
sites, fixes the shared helper and adds a parameterized regression test. It gives each
blocker a named test or evidence for a dispute. A missing outcome stops the loop for
owner review.

Fixes start at the reviewed SHA in a private detached checkout. The daemon publishes
the result to the original work branch using the usual protected-branch and fast-forward
checks. Retained worktrees stay intact. For unpushed work, use the fix job's recorded
commit on its execution node. No job gets additional credentials. Automatic reviews
prefer eligible subscription logins to metered API keys and retain usage-limit failover.

A dispute sends the previous report and evidence to a fresh read-only reviewer. The
daemon prefers a different configured provider or model when available. That reviewer
verifies the fix and must rule on each dispute. The tie-break counts as a review round.
A missing ruling, refusal, timeout or malformed verdict gets one retry.

## Approval and owner decisions

Approval applies only to the reviewed SHA. The daemon dismisses it when it observes a
branch change or a new review. The [merge queue](merge-queue.md#queue-and-review)
rechecks the source tip before landing. Automatic enrollment requires pushed work,
an enabled queue and no explicit manual enrollment setting on the project or lane. Otherwise the owner
gets a **ready to land** notification and can use the recorded commit.
A fresh manual review can approve the current pushed commit after a loop stops or
waits for manual fixes.

A recurring blocker immediately after a claimed fix, two failed reviews, or blockers at
the limit put the item in **needs owner**. Open the approval to see the round summary and
latest report. The owner has 24 hours to choose.

- **Another round** (`vespiary approvals approve REF`) allows one extra round for this item.
  If the next step is a fix, automatic fixes must be enabled.
- **Land as is with follow-ups** (`vespiary approvals approve REF --land-as-is`) accepts the
  listed findings from the current completed review for this SHA and files the MINOR
  list on the original work item. Merge checks, signature requirements and landing
  approvals still apply.
- **Cancel loop** (`vespiary approvals deny REF`) stops the series. Expiry also stops it.

Reaching the limit never authorizes landing. A plain approval only requests another round.
