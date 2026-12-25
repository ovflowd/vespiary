# Jobs and landing

How to run work as Vespiary jobs and land it. [The merge queue](../../../docs/merge-queue.md)
explains how landing works.

## Table of Contents

- [Writing a job prompt](#writing-a-job-prompt)
- [Reading the result](#reading-the-result)
- [Landing](#landing)
- [Check settings](#check-settings)

## Writing a job prompt

- Name the base branch and what not to touch.
- Say that unrelated check failures are reported, not fixed.
- Ask for a test that fails without the fix.
- Start a job from the target branch (usually `main`), not from a branch that
  [review autopilot](../../../docs/review-autopilot.md), the automatic review and fix loop, is still
  working on.

## Reading the result

The summary in the job list is cut short. `vespiary jobs result <id>` has the whole report.

## Landing

> [!IMPORTANT]
> A succeeded job has not landed. Have the exact commit reviewed before it lands. Vespiary cannot
> check a merge made by hand.

- A new commit, a conflict repair or an agent's fix needs a new review.
- A check that fails on the target too can still hide a new failure in the branch. Compare which
  tests ran and how each failed.

## Check settings

- The queue runs the project's `mergeQueue.checks`; `mergeQueue.jobChecks` is a shorter list for
  jobs. A check that picks tests by what changed runs fewer of them on a candidate than on the
  target.
- `vespiary merge-queue settings` shows the defaults, and with `--project <name>` only what the
  project overrides. Read both.
- Update every node before you use a new check setting. A job that is already running keeps the
  checks it was given.
- Before downgrading to a release without `mergeQueue.jobChecks`, remove that setting from the
  defaults and from every project.
