## Review protocol{{reviewNote}}

Every change gets an adversarial read-only review job (`queue_enqueue` with `kind: review` and `parent_id`) until the reviewer
approves. Reviews used to take 10 to 20 rounds; the cap is {{reviewRounds}} rounds (R00 to R{{lastRound}}).

- **Severity.** Every finding is BLOCKER (security or data leak, wrong result or crash on the main path, broken build
  or tests, breaks a recorded decision) or MINOR (style, naming, hardening of rare edge cases, extra tests,
  performance). The verdict is APPROVED unless there is at least one BLOCKER. MINOR findings never cause another round.
- **R00 is the full review.** The whole diff, every category at once (security, correctness, isolation, errors, tests,
  decisions); "list every blocker you find, not only the first"; for each blocker, search the diff for the same class
  of bug.
- For BLOCKERs, queue a writable fix with the reviewed job as `parent_id` and omit `branch`. Review the new fix job
  and use its branch for delivery. Run reviews with `mode: ro`.
- **R01 and later verify.** Give the reviewer the previous BLOCKERs and the fix diff: it confirms each is fixed and
  reviews only lines changed since the last round. A new blocker is allowed only in changed lines (a regression) or
  when it is a security issue; anything else it finds in unchanged code is MINOR.
- **Fix prompts fix the class, not the instance:** find every occurrence of the pattern, fix all of them, add one test
  per blocker.
- **After APPROVED:** record the MINOR findings where the project tracks follow-ups (an issue per branch), then follow
  the project's merge policy.
- **Cap.** If the last round still has BLOCKERs: stop looping, never merge it, park the branch, and tell its owner
  (`notify_humans`) the open BLOCKERs and your recommendation (split the branch, descope, or a human decision). Keep the
  rest of the queue running. A human can extend the cap for named branches by up to 3 rounds; prefer splitting a branch
  that keeps producing new blockers because it is too big.
