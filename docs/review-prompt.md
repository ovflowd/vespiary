# Review prompt

This page describes strict mode and legacy reviews. For the default converge mode, see the
[structured findings contract](review-convergence.md#reviewer-contract).

Version 1 lives in `src/review/review-prompt.mjs`. The daemon supplies the exact checkout,
comparison base, project guidance, triage rules, previous report and any fix outcomes.
The reviewer reads the checkout and uses scratch space for local tests. If the code
cannot be inspected, omit the verdict.

For Vespiary itself, review and landing jobs run `npm run gate` once on the candidate.
In a writable review export set `VESPIARY_GATE_REPO` to the read-only checkout so the
upgrade test can read the previous release. Report failures and skips without running
a baseline. The gate checks exact exceptions in `test/known-failures.json`.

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
