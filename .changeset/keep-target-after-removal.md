---
"vespiary": patch
---

Sub-jobs and **Run again** copies queued from now on can still join the merge queue after you remove
the job they were made from. Fixes, follow-ups and runs on the same commit still wait for a person
then. The checkout name a node reports only counts if it matches the job's
own base. In path projects with a default branch, a job for review follow-ups now needs a known
branch, as in Git projects, and no longer takes the default branch instead.
