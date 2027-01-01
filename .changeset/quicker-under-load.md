---
"vespiary": patch
---

Vespiary now answers faster while many jobs run. A lead saves the samples and the live usage of its
own jobs together every 10 seconds, as other nodes already do, so saving something no longer waits
behind a write to the disk for each job, which on a slow disk took several seconds. Their charts and
usage totals can therefore be up to 10 seconds behind. Load charts, notifications and the status
page also open faster, as does the tasks page of a long history on PostgreSQL, and a project's list
of checks no longer fails once its history names more than 32,766 jobs on SQLite.
