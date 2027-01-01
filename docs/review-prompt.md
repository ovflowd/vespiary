# Review prompt

Use this prompt format for strict reviews. For the default converge mode, see the
[structured findings contract](review-convergence.md#reviewer-contract).

Version 1 lives in `src/review/review-prompt.mjs`. The daemon supplies the checkout, comparison
base, project guidance, triage rules, previous report and fix outcomes. Use the diff base of the
checkout instructions if there is one. After a branch takes in a newer target, that base leaves the
inherited target changes out of the review. Use it for the review and for inspection evidence. Read
the checkout and use scratch space for local tests. If you cannot inspect the code, omit the
verdict. Check permissions, ownership, path containment, job isolation and secrets in logs. A
loosened test is a release blocker. When the prompt lists checks that passed on the same commit, for
work that lands through the merge queue, report which ones you skipped.

For [checks on Vespiary itself](../CONTRIBUTING.md#setup), run `npm run gate -- --changed`
once in the writable working directory. In a review export, Vespiary sets `VESPIARY_GATE_REPO` to the
read-only checkout for Git history. Report failures and skips. Do not run a baseline.

Give a numbered paragraph per finding with file and line, reproduction, suggested fix and a separate
`Release blocker: yes` or `Release blocker: no` line. End with one of these lines, with the full
reviewed commit as `SHA`:

```text
VERDICT: APPROVED SHA
VERDICT: CHANGES REQUESTED SHA
```

An approval requires zero blockers. The daemon checks the final line against the
reviewed commit, executor checkout, findings and any explicit counts.

Number blockers in report order, skipping MINORs. The fix job returns one line per blocker, such as
`B1 fixed: rejects stale branch edits` or `B2 disputed: the save handler already compares the
original version`. An independent reviewer rules on each dispute before the findings, such as `B2
dismissed: the version check runs under the row lock` or `B2 upheld: the write occurs after
releasing the lock`, and includes each upheld finding as a release blocker. See [Review
autopilot](review-autopilot.md).
