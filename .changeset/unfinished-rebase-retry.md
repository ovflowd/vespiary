---
"vespiary": patch
---

Stage and merge nothing while a job's rebase is unfinished. A retry keeps the job's branch, so its
agent can finish or abort the rebase and the work is committed there. If the target moved, the job
says to start a new one instead. Neither message asks you to run Git in the job's checkout.
