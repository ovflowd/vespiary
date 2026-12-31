---
"vespiary": patch
---

When Git runs into its time limit while the merge queue fetches the commits of several waiting jobs
at once, the queue now fetches those commits one by one, instead of running into the limit again
after each move of the target branch. Fetching a single commit to compare it no longer downloads the
whole history again. The queue also counts at most one unanswered comparison per minute, so a fault
that lasts a minute no longer uses up all three tries.
