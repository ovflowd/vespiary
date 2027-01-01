---
"vespiary": patch
---

Keep build folders that are or contain bare Git repositories during disk space cleanup, also ones
whose objects and refs a `commondir` file places elsewhere. Files that only share the names `HEAD`,
`objects` and `refs` no longer count as a repository.
