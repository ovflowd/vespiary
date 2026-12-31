---
"vespiary": patch
---

Let Codex write jobs start on a node with an agent user. Codex's own sandbox failed there with "Can't mkdir parents ... Permission denied". These jobs now run Codex with `danger-full-access` inside Vespiary's own bubblewrap, which shows them only their own job folder, worktree and clone of Vespiary's home. With `providers.codex.networkAccess` off they fail with an error that says so.
