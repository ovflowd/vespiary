---
"vespiary": patch
---

Write a GitHub slot's cleanup record readable by the daemon through the state directory's group. Under the unit's `UMask=0077` it was root's alone, so reading it failed and the primary showed the node's CI calls as failed. Run `sudo vespiary install runners --kind github` again on each runner node to get the new cleanup script.
