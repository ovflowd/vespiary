---
"vespiary": patch
---

A job whose sandbox keeps Git metadata read-only, as Codex's does, can finish a merge conflict in a
project whose checks need a merged index, such as lint-staged. Its prompt now says which commands
and hooks such a sandbox rules out. Update every node that runs jobs.
