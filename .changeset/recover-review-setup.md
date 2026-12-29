---
"vespiary": patch
---

Retry a failed review once after a version or setup change and show when it failed.
Rebuild work that would bring unreviewed parents into the target and repair missing lockfile
entries. The replacement needs its own review. Update workers before the primary for lockfile
regeneration before setup.
