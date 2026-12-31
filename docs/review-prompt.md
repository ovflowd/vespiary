# Review prompt

Use this prompt format for strict reviews. For the default converge mode, see the
[structured findings contract](review-convergence.md#reviewer-contract).

Version 1 lives in `src/review/review-prompt.mjs`. The daemon supplies the exact checkout,
comparison base, project guidance, triage rules, previous report and any fix outcomes.
Use the diff base specified in the checkout instructions when one is provided.
After a branch takes in a newer target, this base excludes inherited target changes
from the review. Use the same comparison for the review and any inspection evidence.
Read the checkout and use scratch space for local tests. If the code cannot be
inspected, omit the verdict. Check permissions, ownership, path containment,
job isolation and secrets in logs. A loosened test is a release blocker. Report
which checks you skipped when the prompt lists passing checks on the same commit
for work that lands through the merge queue.

For [checks on Vespiary itself](../CONTRIBUTING.md#setup), run `npm run gate -- --changed`
once in the writable working directory. In a review export, Vespiary sets `VESPIARY_GATE_REPO` to the
read-only checkout for Git history. Report failures and skips. Do not run a baseline.

Give a numbered paragraph per finding with the file and line, reproduction, suggested
fix and a separate `Release blocker: yes` or `Release blocker: no` line. End with one
of the following lines, replacing `SHA` with the full reviewed commit.

```text
VERDICT: APPROVED SHA
VERDICT: CHANGES REQUESTED SHA
```

An approval requires zero blockers. The daemon checks the final line against the
reviewed commit, executor checkout, findings and any explicit counts.

Number blockers in report order, skipping MINORs. The fix job returns one line per
blocker, for example `B1 fixed: rejects stale branch edits` or
`B2 disputed: the save handler already compares the original version`.
An independent reviewer gives one ruling per dispute before the findings, for example
`B2 dismissed: the version check runs under the row lock` or
`B2 upheld: the write occurs after releasing the lock`. Include each upheld finding
as a release blocker. See [Review autopilot](review-autopilot.md).
