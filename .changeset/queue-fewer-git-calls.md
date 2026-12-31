---
"vespiary": patch
---

The merge queue is faster when many jobs wait. After the target branch moved, it asks the Git host
once for the commits of all waiting jobs instead of once per job, and no longer downloads the whole
history again for each of them. Looking at ten waiting jobs takes about half as many Git processes,
and a landing about a sixth fewer. What may land, and what the queue says about it, stays the same.
