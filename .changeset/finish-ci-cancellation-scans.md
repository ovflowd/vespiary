---
"vespiary": patch
---

Finish scanning each page of active GitHub runs before canceling displaced pushes from that scan.
Retry throttled cancellations while new pushes are still arriving. Update the leader to pick up
both fixes.
