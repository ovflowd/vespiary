---
"vespiary": patch
---

A Git account, a Git profile or a file remote can no longer be removed in the same moment as a
project, a profile or a runner pool starts to use it, which left a name that led nowhere and broke
the Git pages. A worker that is being cancelled together with its sub-jobs cannot add another one,
and signing in with a passkey that was just removed is refused properly instead of failing with an
internal error.
