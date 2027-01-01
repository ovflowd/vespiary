---
"vespiary": patch
---

Use less of the machine for `/status` and `/queue` while many jobs are queued. The review series,
the review stops and the nodes' offers are now each read once for a whole answer, not for every job.
