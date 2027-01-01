# Cheap conflict resolution

Status: as of 0.3.0, the replay this page keeps is built, in `src/executor/replay.mjs`. git-imerge
and the smaller first question are not. For maintainers of rebase and
[queue repair](../merge-queue.md#automatic-replay-and-conflict-repair): keep the current rules and
leave git-imerge out. It asked for help on all 12 conflicts. A smaller first question can be useful
to a person, but gives the queue no finished answer to check.

## Results on 0.2.0

A case finishes when every unmerged path has a proposed resolution. Count a file as wrong if its
bytes or mode differ from the committed version. Separately compare the entire proposed Git tree
with the recorded tree. A mismatch by that stricter measure can include edits outside conflicts.
Neither test establishes intent.

| Method                    | Finished cases | Wrong trees among finished | Finished files | Wrong files | Files / hunks / lines left | Seconds |
| ------------------------- | -------------: | -------------------------: | -------------: | ----------: | -------------------------- | ------: |
| Git alone                 |              0 |                          0 |              0 |           0 | 423 / 590 / 19713          |   3.576 |
| Current rules             |              3 |                          1 |              3 |           0 | 420 / 587 / 19692          |   7.997 |
| Empty rerere cache        |              0 |                          0 |              0 |           0 | 423 / 590 / 19713          |   0.132 |
| Rerere with earlier cases |              0 |                          0 |              0 |           0 | 423 / 590 / 19713          |   0.079 |
| Rerere on exact repeat    |             10 |                          7 |            412 |           0 | 11 / 0 / 0                 |   0.277 |
| git-imerge at first stop  |              0 |                          0 |              0 |           0 | 126 / 144 / 12091          |  15.154 |

All three rule wins were additions to `CHANGELOG.md` on rebases. At `19138fc81` the proposed
changelog matched but six other files differed, including `src/mcp/tools/confirm.mjs`. The two
other rebases and merge `1558ac0b1` were the only exact trees on repeat. Eleven modify/delete
paths remained open on repeat, seven at `d150557c4` and four at `a1501af4d`. They count as files
with no marker hunks. Zero wrong answers from a method that abstained gives no accuracy estimate.

### What the agent would see first

Each triple counts unmerged paths, conflict blocks and lines on both sides combined, excluding
base, markers and context. Count paths again in each case. The last column times git-imerge.

| Recorded result | Operation | Direct           | First pair     | Pair coordinates |   ms |
| --------------- | --------- | ---------------- | -------------- | ---------------- | ---: |
| `5c54f43e0`     | Merge     | 42 / 51 / 1088   | 45 / 54 / 1198 | 1-1              | 1507 |
| `84fde8a60`     | Merge     | 4 / 4 / 29       | 4 / 4 / 29     | 1-1              |  782 |
| `a1501af4d`     | Merge     | 137 / 167 / 1683 | 2 / 2 / 214    | 1-1              | 1871 |
| `d150557c4`     | Merge     | 29 / 22 / 9437   | 29 / 22 / 9437 | 1-1              |  720 |
| `57dd91a7b`     | Merge     | 63 / 82 / 1510   | 33 / 43 / 1020 | 1-1              | 2116 |
| `1558ac0b1`     | Merge     | 1 / 1 / 48       | 1 / 1 / 28     | 1-1              |  862 |
| `352b3b704`     | Rebase    | 1 / 1 / 8        | 1 / 1 / 8      | 2-1              |  828 |
| `eef0782b5`     | Rebase    | 1 / 1 / 11       | 1 / 1 / 10     | 2-1              | 1501 |
| `bb5eee0aa`     | Merge     | 8 / 12 / 202     | 5 / 8 / 109    | 1-1              |  912 |
| `55b1f0e8c`     | Merge     | 125 / 226 / 5359 | 1 / 1 / 2      | 1-1              |  895 |
| `6ba19da71`     | Merge     | 11 / 22 / 336    | 3 / 6 / 34     | 1-4              | 2513 |
| `19138fc81`     | Rebase    | 1 / 1 / 2        | 1 / 1 / 2      | 1-1              |  647 |

After rules and cold rerere, only the nine merges reach step three. Their first questions shrink
from 420 / 587 / 19692 to 123 / 141 / 12071 (71%, 76% and 39% smaller). At `5c54f43e0` four
paths in the first question did not even conflict at the tips. The tool searches pairs of commits
along both histories. Each answer becomes input to later pairs. All runs exited zero with unmerged
index entries and a request to commit and continue. No run reached finish. Crediting any missing
path as solved, or using the final tree to answer an earlier pair, would overstate savings.
Without an answer the fallback still faces all 420 files. Total agent effort remains unknown.

## How to repeat the measurement

- Start from `19138fc819f24071f5d77241b340fa81c9e9d1a9` on 0.2.0. Of ten reachable merges,
  `4e2f0b7ae` merged cleanly. Merge parent two into parent one with `merge --no-commit` for the
  rest. Use the actual parents even when the incoming history contains other merges.
- Reconstruct single-commit rebases from surviving job tips with the same Vespiary job trailer as
  a different landed commit. Replay `e546e081f9` onto the parent of `352b3b704`, `d4828274e4`
  onto the parent of `eef0782b5` and `f45f598235` onto the parent of `19138fc81` with
  `cherry-pick -n`. The fourth match, `96f8b08c54`, already had the destination parent.
  These are reconstructions. Git does not record the rebase command and job refs can disappear.
- Use disposable repositories with separate indexes, refs and caches, a private scratch object
  pool, empty home, system config and hooks disabled, fake identity and no editor interaction.
  The partial checkout lacked historical blobs, so the pool also included a fresh fetch of the
  pinned tip. Use Git 2.98.0. Restore marked paths with `restore --merge --conflict=zdiff3`
  before counting in every arm. Git's initial rendering can differ from replay's.
- Measure the rule pass in [replay.mjs](../../src/executor/replay.mjs) by calling
  [mergedMode, rewrite and resolveHunks](../../src/executor/conflict-hunks.mjs) with oxfmt
  installed, no answers and no generated paths. Capture replacements without changing the inputs.
  Count every path even after a refusal. This isolates the rules from signing, migration renumbering,
  report limits and early stops. For the three complete proposals, the repeat pass produced the
  same bytes and modes, so its staged tree also checks the rule result.
- Run [rerere](https://git-scm.com/docs/git-rerere) explicitly with automatic staging off.
  Try an empty cache per case, then a separate series in committer time order recording only
  preceding resolutions. For the repeat experiment record committed conflict contents, reset,
  replay the identical inputs with implicit rerere off and invoke it again. Stage only for tree
  comparison. This last experiment measures a retry with a known answer.
- Run the unmodified [1.2.0 wheel](https://pypi.org/project/git-imerge/1.2.0/) module with
  Python 3.14.10 in isolated mode. From target use `merge --first-parent work`, from work use
  `rebase --first-parent target`. This selects a path through nonlinear ancestry on each axis.
  Start each from clean branches with no cached answers. Stop at the first required intervention.
- Times sum one wall-clock run per case on Linux. Git measures the initial operation. Rules and
  rerere are additional passes, including Node startup and per-path Git calls for rules.
  git-imerge starts independently and includes Python and its Git subprocesses. Exclude repository
  setup, measurement, cache training and comparison. Treat small timing differences as noise.

The earlier eight-case trial used 56 files, found three rule matches and 53 repeat hits, and
finished no case by walking one side with Git. Its 0.5B model gave no correct answers. Keep those
figures separate. This sample includes large historical merges and only three small rebases.
No model or agent ran in this measurement.

## What git-imerge can change

The [tested source](https://github.com/mhagger/git-imerge/blob/v1.2.0/gitimerge.py) matches the
wheel module byte for byte. Its header says GPL-2.0-or-later. PyPI's latest release is from
September 2020. The [upstream tip](https://github.com/mhagger/git-imerge/commit/9bde208ce9d33e65d1c5930be676f6725f4d3d4b)
in January 2021 updated installation documentation. Budget for compatibility work and license
review before distributing it. This design ships none of it.

The Python program starts Git by argument list and sets `GIT_IMERGE=1`. Its automatic probes
force checkout, disable rerere for that merge and reset failed merges. The manual stop runs
`merge --no-commit`. It changes HEAD, the index, checkout and merge state, writes objects,
intermediate commits and `refs/imerge/<name>/` (including a state blob), and uses a scratch branch
under `refs/heads/imerge/`. It can set `imerge.default` in local config and update the result
branch on finish. A linked worktree shares refs, objects and usually configuration.

A job with repository write access could steer later runs through refs, saved state, config,
attributes or hooks. Git can run [hooks](https://git-scm.com/docs/githooks) during checkout,
merge, commits and ref updates. One commit path uses `--no-verify`, which leaves other hooks
active. [Attributes](https://git-scm.com/docs/gitattributes) select clean and smudge filters
and merge drivers whose commands come from configuration. Even built-in union merging can
silently change the result. Disabling hooks alone is insufficient. This assessment comes from
source inspection. No hostile hooks or drivers were run.

## Order and fallback

1. Keep the existing guarded replay. Combine independent Markdown list or migration registry
   additions and recognize equivalent imports or formatting where supported. Preserve the
   reviewed range and commit order, generated-file policy, mode checks and repair limits.
2. Keep rerere disabled. The leader [reuses accepted answers](../merge-queue.md#resolve-conflicts)
   only on the same queue entry with matching reviewed inputs, policy and exact hunks. The
   executor validates them again and the candidate goes through review and checks as usual.
3. Skip git-imerge. Reconsider only with end-to-end measurements through every continuation.
   Any further trial belongs in a disposable sandbox with independent metadata, verified object
   copies, fixed refs, trusted Git and Python, clean config, disabled hooks, no external drivers,
   filters, credentials or network, and time, disk and process limits. Reject untrusted attribute
   behavior. Discard the sandbox on failure. Never import its refs, commits or index for landing.
4. Skip the unproven small model by default. If configured and allowed to see the code, give a
   local model and then an agent only the remaining eligible hunks under the existing checks and
   answer validation. Rebuild from the original stages. Keep comparison, review, signing and the
   leader's final verification intact.
5. Apply the same decision to every path regardless of extension. Preserve binary bytes and modes.
   Leave ambiguous markers, invalid encodings, oversized inputs, symlinks, submodules, unresolved
   renames, deletions and mode conflicts to explicit repair. Never turn them into text or accept
   one side by default. If checks, permission or a safe answer are missing, stop the rebase or
   park the entry for [Queue fix](../merge-queue.md#automatic-replay-and-conflict-repair).
