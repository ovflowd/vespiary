---
"vespiary": patch
---

A job no longer commits conflict markers that its agent's own cherry-pick, revert, stash or merge
left behind, or a commit out of an unfinished rebase. It fails with the reason and can run again in
the same worktree.
