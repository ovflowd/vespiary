---
"vespiary": patch
---

Jobs start with much less work: the process that runs a job, and the launcher that starts it as the
separate agent user, no longer load every command of the CLI first. About 260 to 340 ms of CPU less
for each job.
