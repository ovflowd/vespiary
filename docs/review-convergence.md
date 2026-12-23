# Review loops

The Overview page’s **Review loops** card shows how many loops are stuck or
converging. Its **Review follow-ups** link opens the findings deferred for later.

The daemon gives each reviewed work item the original job ID as its chain ID.
The first review covers the whole branch. Later reviews verify prior blockers
and inspect the fix diff. Every completed round records the policy, checkout,
findings and effective verdict.

Converge is the default and the selected policy for the Vespiary project.
Use `vespiary config set swarm.review.convergence strict` to keep the legacy
reviewer verdict and blocker rules for new work items. Set
`providerOverrides.review.convergence` to override the instance setting on a
project. The daemon records the selected mode when the chain starts.

Upgrading moves open chains that only ran strict because no mode was chosen to
the configured mode from their next round on. A reviewer already running keeps
its strict format, the first converge round of such a chain is a full review,
and an owner decision already offered for a strict round keeps its land option.
Closed chains keep strict, so a manual review that reopens one stays strict.
Downgrading after this upgrade is not supported while such chains are open.

## Release policy

The daemon applies the first matching rule.

| Condition                                                                                                                                    | Decision                                             | Recorded rule               |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------- |
| Finding is out of scope                                                                                                                      | Follow-up                                            | `out-of-scope`              |
| Finding requires concurrent actors, such as two tabs or a concurrent refresh and save                                                        | Follow-up                                            | `concurrent-actors`         |
| First review                                                                                                                                 | Use the reviewer's blocker flag across the full diff | `full-review`               |
| Previous blocker remains, identified by fingerprint, or reported as previous in the same file with the symbol or class of a previous blocker | Block                                                | `previous-unfixed`          |
| Finding was introduced by the fix                                                                                                            | Block                                                | `introduced-by-fix`         |
| Access control, data loss, draft loss, upgrade breakage, crash or wedge, or failing check with a reproduction and demonstrated reachability  | Block                                                | `reproduced-release-class`  |
| One of those classes with critical or high severity in an ordinary single-user flow                                                          | Block                                                | `high-impact-ordinary-flow` |
| Other findings                                                                                                                               | Follow-up                                            | `below-release-bar`         |

After the first review, a new finding blocks only when the fix introduced it,
or it is a release class that is reproduced or has critical or high severity in
an ordinary single-user flow. Every other new finding is a follow-up, whatever
its severity, so later rounds cannot widen the scope. Triage and the
round limits only weigh the blockers these rules keep. The review panel marks a
reviewer blocker filed as a follow-up as downgraded by policy. Follow-ups are
deduplicated by work item and finding fingerprint.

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
the owner can land with follow-ups, run another fix round, request a class sweep
or cancel. `swarm.review.autoShipWhenTriaged` defaults to false. Enabling it
records approval and files follow-ups on the exact triaged commit. The merge
queue still applies its landing policy and required checks. Set
`providerOverrides.review.autoQueue` to false for manual queue enrollment.

The daemon retries failed fixes and reviews twice with backoff and marks the work
item stuck if recovery fails. A finished fix that could not be committed, for
example because the signing key is unavailable, waits for you instead. Publication
retries use the saved commit and the normal branch protection checks. A satellite retries transport failures during
completion while its grant is valid. If the executor's saved commit is unavailable,
the next round waits and the work item becomes stuck with the executor node recorded.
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
  Every listed file must be in that diff. Reviews must cover every changed
  file. Independent triage requires at least half, rounded up. Verification uses the changes
  since the last reviewed commit. For an unchanged disputed commit, use
  the original branch base. For large diffs, `files` can instead contain
  distinct zero-based indices of opened paths in the output of
  `git diff --no-ext-diff --no-textconv --name-only -z BASE HEAD --`.
- Include at least one entry in `checks`, with the actual `command` and
  its nonempty `result`, for example
  `{"command":"git diff --check BASE HEAD","result":"exit 0, no whitespace errors"}`.

Missing diff data or insufficient evidence makes the report incomplete.
Use single-line file names and symbols so a fix can cite each sweep site.
Every finding contains the following fields.

| Field          | Value                                                                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`           | Lowercase hex SHA-256 of UTF-8 compact `JSON.stringify([location.file, location.symbol, class])`                                                                                     |
| `class`        | `access-control`, `data-loss`, `draft-loss`, `stale-write`, `lease-retry-race`, `upgrade-break`, `crash-wedge`, `failing-check`, `logic`, `ux-polish`, `docs`, `test-gap` or `other` |
| `severity`     | `critical`, `high`, `medium` or `low`                                                                                                                                                |
| `origin`       | `previous-unfixed`, `introduced-by-fix`, `pre-existing-in-branch` or `out-of-scope`                                                                                                  |
| `reachable`    | `ordinary single-user flow`, `multi-actor race`, `admin-only` or `theoretical`                                                                                                       |
| `blocking`     | JSON boolean for the reviewer's release decision                                                                                                                                     |
| `reproduction` | Steps, a test path or null when unavailable                                                                                                                                          |
| `location`     | Object with repo-relative `file`, stable `symbol`, stable subsystem `component` and positive integer `line`                                                                          |
| `suggestion`   | How to resolve the finding                                                                                                                                                           |

Use stable symbols and component names across rounds. Line numbers may change.
Report every finding and use an empty array after completing a review with no
findings. Set `status` to `complete` only after inspecting the code and
finishing the review. Use `incomplete` if you cannot finish. Triage uses the
same completion status. Keep the report within 64 KiB and its JSON within
56 KiB. Missing, invalid and wrong-head review reports follow the retry schedule below.

## Follow-ups and metrics

Open **Follow-ups** in the dashboard or use `vespiary followups ls` and
`vespiary followups show <id>`. Owners can dismiss entries with
`vespiary followups dismiss <id>`, print Markdown with
`vespiary followups export <id>`, or add `--issue` to create an issue using the
project's connected GitHub or GitLab account. The account needs issue write
access. The registry retains the link to the exported issue. If the host
response is lost, retry the export. Vespiary looks for a hidden marker in
open and closed issues. The export stays pending while the outcome is
unknown to avoid creating duplicates. If you have verified on the host that
the earlier request created no issue, run
`vespiary followups export <id> --issue --confirmed-missing`. This checks
for the marker again and allows a new issue if it is still missing.
An incorrect confirmation can create a duplicate.

Work and job pages show round progress and the Overview links to work needing
attention. The scoped `GET /api/v1/review/metrics` endpoint returns blocker
counts, rounds to approval and the fraction of reviewed work items with an
effective approval.

## Completion checks and moving bases

Writable author jobs run the argument vectors in `mergeQueue.checks` in their worktrees.
Project overrides take precedence over instance settings. Configure lint, type checking,
formatting, and your project's test and Storybook commands there. Test commands can use
a project script to select affected tests. The executor runs checks with the setup
environment and keeps their output in the job log. It sends failing output back to the
same provider session for up to two repair turns. A job that exhausts the gate ends with
`blocked: gate failing` and the failing command's diagnostics.

The executor checks ancestry against the current target base before completion and
before starting a pinned review. If the target advanced, the executor checks for
merge conflicts without changing the checkout. Clean reviews keep the pinned commit
and recorded comparison base, falling back to the merge base if needed. Conflicts
trigger a branch refresh when automatic fixes are enabled. The refresh merges the base
without rewriting commits and hands conflicts to the author. The refreshed branch
must pass the gate before review.

Failed reviewer jobs and invalid review output get two retries, with delays of 15 and
30 seconds. Exhaustion raises one infrastructure alert and leaves the series stuck.
Only valid reviews spend rounds. A fix limited to tests or snapshots calls for owner
review. In convergence mode the first blocking review beyond the soft limit asks
for an owner decision with a blocker summary and recommended action. Existing
round grants and strict-mode round limits still apply.
