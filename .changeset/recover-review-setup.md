---
"vespiary": patch
---

Retry a failed review once after a version or setup change and show when it failed.
Rebuild work that would bring unreviewed parents into the target and repair missing lockfile
entries. The replacement needs its own review. Workers need this version to load reviewed
ranges for rebuilds and regenerate lockfiles before setup.
