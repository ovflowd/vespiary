# Cheap conflict resolution before an agent

Proposal for merge queue maintainers, unimplemented. Keep the existing rules first. Try a private
Git resolution cache for retries. Measure incremental Git in shadow mode and leave the small model
off by default. Neither solved a new merge file exactly in this trial. Spend an agent attempt only
on the remaining supported conflicts. Every route must produce the same evidence and pass checks.

## What worked

I replayed all nine merges reachable from `origin/0.2.0` at
`55b1f0e8c24dc6b016b8d07cd6f3d5c938780326` (429 commits) and three reconstructed rebases.
Eight merges conflicted in 409 files. All three rebases conflicted in the changelog.
The existing rules reproduced all three rebased trees. No cheap step finished a conflicting
merge on first encounter.

One case below is one unmerged path in one operation. Exact means the whole proposed file has
the committed Git blob and mode. Wrong means different, even for harmless formatting or a later
edit elsewhere in the file. A refusal, missing answer or truncated generation stays open.
Matching history measures fidelity. It cannot establish that the committed code was correct.

| Trial                             | Files | Exact | Wrong | Open |                   Wall time |
| --------------------------------- | ----: | ----: | ----: | ---: | --------------------------: |
| Merge rules                       |   409 |     0 |     0 |  409 |                       58 ms |
| Rebase rules                      |     3 |     3 |     0 |    0 |                     0.22 ms |
| Earlier resolutions only, merges  |   409 |     0 |     0 |  409 |                       61 ms |
| Earlier resolutions only, rebases |     3 |     0 |     0 |    3 |                      4.4 ms |
| Incremental Git, merges           |   409 |     0 |     0 |  409 |                      2.92 s |
| Incremental Git, rebases          |     3 |     0 |     0 |    3 |                       18 ms |
| Local model, merge sample         |    14 |     0 |    11 |    3 |                      34.2 s |
| Coding agent, same sample         |    14 |     9 |     5 |    0 | about 10 s to write answers |
| Repeat control, merges            |   409 |   398 |     0 |   11 |                      536 ms |
| Repeat control, rebases           |     3 |     3 |     0 |    0 |                       15 ms |

These are separate trials on the same inputs. In order, the rules leave no rebase for the later
steps. On merges, the cache and incremental pass add zero. Rejecting all model answers would
still leave 409 files, of which the agent sample covers 14. The repeat control deliberately
knows the answers. Its 398 matches include one generated file. Counting them as new fixes
would turn a retry experiment into a misleading estimate of agent savings.

## Reproducing the conflicts

Use independent repositories under private scratch, populated from bundles of the pinned branch
and retained job objects. Use no linked worktrees, shared cache, project hooks, global or system
Git configuration. I used Linux x86-64, Git 2.98.0, Node 26.15.1 and zdiff3 markers. For each
merge in reverse revision order, start at parent one and merge parent two with
`--no-commit --no-ff` and rerere disabled. Count the unmerged index paths. Score against the
merge commit. The input pairs are recoverable as `M^1` and `M^2` for each row.

| M           | Incoming commits | Conflicted paths | Text hunks scored by rules |
| ----------- | ---------------: | ---------------: | -------------------------: |
| `5c54f43e0` |                1 |               42 |                         51 |
| `84fde8a60` |                1 |                4 |                          4 |
| `a1501af4d` |                2 |              137 |                        167 |
| `d150557c4` |                1 |               29 |                         22 |
| `57dd91a7b` |                5 |               63 |                         83 |
| `4e2f0b7ae` |                1 |                0 |                          0 |
| `1558ac0b1` |                2 |                1 |                          1 |
| `bb5eee0aa` |                2 |                8 |                         12 |
| `55b1f0e8c` |               12 |              125 |                        225 |

A rebase loses the old parent link. I matched retained job commits to single-parent rewrites by
subject and author timestamp, requiring a moved parent and the same result outside the conflict
after replay. The first pair is an intermediate job rewrite on a base in branch history.
The last two results are in the pinned history. Job refs can expire. These are reproducible
conflicts, with no claim about which command originally resolved them.

| Original O  | New parent T | Committed result R |
| ----------- | ------------ | ------------------ |
| `1ac190a90` | `fe070af89`  | `a8843a9f0`        |
| `e546e081f` | `b1568ecf2`  | `352b3b704`        |
| `d4828274e` | `352b3b704`  | `eef0782b5`        |

Each `git rebase --onto T O^ O` stopped at `CHANGELOG.md`. I measured the executor's
`cherry-pick --no-commit O` on T. Only that path differed between the three-way merge tree
and R. Each had one hunk with independent additions. The rule kept target entries first.

### What the timings include

Single wall-clock passes, without checkout setup, scoring, training, review or project checks.
Git took another 1.26 s to produce the eight conflicting merges and 75 ms for the three picks.
These figures describe resolver costs. They do not predict queue latency.

- **Rules.** I called `mergedMode` and `resolveHunks` from `src/executor/conflict-hunks.mjs`
  with no answers, timing the functions on loaded files including lazy formatter import.
  None of 565 merge hunks qualified. Eleven paths lacked a required side. I reserved
  `docs/api/openapi.json` for regeneration. I ran no historical project commands.
  This measures individual rules beyond the point where `src/executor/replay.mjs` would stop.
  Several operations exceed its 64-hunk or 60,000-character report limit.
- **Rerere.** Start empty separately for each series. Run `git rerere` with explicit enablement
  and autoupdate off on the original conflict. Time that call and compare changed files.
  Only then load the recorded result into index and worktree and run rerere again to learn.
  For the control, repeat each operation with a fresh copy of the completed series cache.
  There were 398 merge postimages. Reuse depends on recurrence, which this history lacks.
- **Incremental Git.** For each three-stage path, hold the target file fixed initially. Walk
  incoming commits oldest first from the merge base. For each change, run `git merge-file -p`
  with the accumulated file, previous incoming version and new version. Carry clean output
  forward. For a single picked commit, start with its file and walk the intervening target
  commits (one, two and three respectively). Stop on missing or empty inputs or conflict.
  Time blob reads, temporary files and merges. Eleven add/add paths and eleven missing-side
  paths in merges had no three-stage trial. This one-direction pass tests whether smaller
  edits avoid overlap. It cannot follow renames or search git-imerge's full grid.
- **Local inference.** Take the first two remaining single-hunk paths per merge in Git path
  order whose Python `json.dumps` hunk fits 1,500 characters. Seven merges contributed two
  each. Send only path, main, incoming, base and up to three lines either side. Ask to preserve
  both changes and return replacement text alone. Use Ollama's
  [Qwen2.5-Coder 0.5B](https://ollama.com/library/qwen2.5-coder:0.5b) Q4_K_M GGUF
  (SHA-256 `20693aeb02c63304e263a72453b6ab89e1c700a87c6948cac523ac1e6f7cade0`)
  in llama.cpp `868803eb5`, four CPU threads, one slot, 2,048 context, temperature zero,
  seed one, 256 output tokens. Time serial chat requests over a private Unix socket after
  loading. Two hit the limit. All twelve complete replies used Markdown fences. Removing
  the outer fence and passing the text through `resolveHunks` rejected one and left eleven
  mismatches. For example, the changelog answer copied the following release heading.
- **Agent.** The coding agent writing this design saw the same hunks and composed one batch
  of replacements before inspecting model answers or scoring against recorded files. I timed
  writing the batch after reading the inputs, excluding reading, startup and validation.
  This is a feasibility sample with repository context, without a separate provider job or
  comparable end-to-end clock. The same hunk validator accepted all fourteen. Five differed,
  including the changelog and `src/git/cli-tokens.mjs`. Small single conflicts favor this test.

## Proposed queue order

Keep [the reviewed range and landing rules](../merge-queue.md#automatic-replay-and-conflict-repair).
With repair disabled, park conflicts. Otherwise try the following inside the existing attempt
budget. Restart from immutable inputs on failure. Never carry a partial worktree to another step.

1. Keep Git and the current executor rules. Squash and keep use an aggregate from the shared
   version. Rebase already picks each linear commit and stops at unresolved work. Preserve
   pinned regular-file reads, mode checks, size limits, marker validation, Markdown and migration
   additions, migration renumbering, reordered imports and optional formatting equivalence.
   Regenerate declared outputs separately in the isolated executor. Only declared tracked
   outputs may return. Never ask a model to invent generated content.
2. Try the private cache below on original conflict inputs. Extract replacements only within
   unresolved marker boundaries. Reject ambiguous mappings, edits outside them or disagreement
   with deterministic answers. Run the existing answer checks again.
3. For linear multi-commit ranges only, trial plain Git incrementally under a time and commit
   cap. Skip duplicate work on rebase. Keep the requested parent structure and reviewed range.
   Discard intermediate trees. Initially record results without using them to land.
4. Only with project permission, trial a pinned local model as a bounded inference call without
   an agent checkout. Require ordered text answers and reject malformed, extra, truncated or
   over-budget replies. Keep this opt-in until new held-out conflicts justify its cost.
5. Give remaining supported hunks to the configured scratch repair worker. The current model
   order can already start with Ollama. Avoid paying twice for the same model. Keep provider
   permissions, attempt limits and the owner decision path. Park unsupported inputs, exhausted
   attempts and missing evidence for a person.

### Keep resolutions outside job reach

Keep `rerere.enabled=false` in normal Git, the jail and replay. Git can enable reuse when
`rr-cache` exists. A job that writes the common Git directory could plant a future answer.
Disabling index autoupdate alone still allows worktree changes.

Use a leader-owned store outside every repository, job mount and export. Isolate it by OS
identity and sandbox, with private directories and files (0700 and 0600 or equivalent ACLs).
When jobs share the daemon identity and isolation cannot be proved, disable reuse. Partition by
project and target policy. Bind records to path, modes, ordered stage blob IDs, Git version
and conflict style as well as the rerere key. This stricter key may reduce hits.

Only the leader may promote a resolution after required checks, review, authorization and
confirmed landing. Reconstruct the conflict and postimage from verified immutable objects in a
fresh private repository. Never import a worker's cache. Copy matching records into a disposable
private Git directory for lookup. Disable hooks, external drivers, filters, network and inherited
configuration. Discard all lookup writes. Reject links, bad ownership, stale keys or corrupt
records as misses. Serialize atomic promotion per key, bound size and age, and allow revocation.
Treat cached file content as private source.

### Checks and evidence

Today rule-only fixes can proceed without configured checks. Change that for every resolved
conflict. Require configured project checks to pass on the exact candidate, including regenerated
outputs. Missing checks, failure or incomplete results block landing. Compare the entire reviewed
patch and every rebased commit, require review of the exact repair and preserve any stricter
owner approval. Recheck authority, reviewed head, target and tested candidate before push.
Movement invalidates the result and starts a fresh replay.

Persist each attempt, including misses and refusals, against the queue entry. Record input
commits, stage and result hashes, modes, method and version, cache provenance or model digest,
elapsed time, reason, resulting tree and SHA, comparison, check runs, review, authorization and
landing outcome. Keep bounded masked evidence with the protected repair report. Emit IDs only
in events. A missing record blocks landing. Track first encounters separately from retries,
including rejected candidates, check failures and later reversions.

## Dependencies and execution

- Vespiary's rules ship under the repository's BUSL-1.1 and run in the executor. The optional
  [Oxc formatter](https://github.com/oxc-project/oxc) here was oxfmt 0.84.0, MIT, an actively
  maintained native dependency. Separate regeneration and checks execute project commands.
- [Git](https://github.com/git/git/blob/master/COPYING) is maintained and GPLv2.
  [Rerere](https://git-scm.com/docs/git-rerere) and
  [merge-file](https://git-scm.com/docs/git-merge-file) ship with it. The latter merges file
  data directly. Repository operations can invoke configured helpers, including merge drivers.
  Keep the protected Git environment even for a cache hit.
- [git-imerge](https://github.com/mhagger/git-imerge/blob/master/gitimerge.py) is GPLv2 or
  later. [PyPI](https://pypi.org/project/git-imerge/) lists 1.2.0 from September 2020 and the
  [upstream repository](https://api.github.com/repos/mhagger/git-imerge) reported its last push
  in July 2024. Its Python program launches Git, maintains refs and intermediate commits and
  can require manual resolution. I inspected it and used plain Git for the trial.
- [llama.cpp](https://github.com/ggml-org/llama.cpp) is actively maintained under MIT.
  The [Qwen weights](https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct) and downloaded
  license layer specify Apache-2.0. Treat the 2024 model as a fixed artifact with no assumed
  support. The native runtime reads weights and generates text locally. No tools, project
  commands or model-supplied code run. Pin and verify both artifacts and isolate the process.
  Agent CLIs have separate provider terms, update cycles and possible tool access. Use only
  approved providers and the existing restricted repair worker.
