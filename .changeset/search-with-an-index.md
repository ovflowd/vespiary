---
"vespiary": minor
---

Searching jobs and, on PostgreSQL, the log stays fast with thousands of jobs. It finds the same
entries as before. The first start after the update builds the index and answers nothing until
then: about 20 seconds with 50,000 jobs, longer on a slow disk. In a cluster on PostgreSQL, stop
every member before you start the first one on this version, as for every upgrade. A member that
still runs cannot write jobs or events meanwhile, and the leader loses its lease. The database
grows, on SQLite by about twice the size of all prompts. The words of deleted jobs leave the index
within about a day. PostgreSQL needs its extension `pg_trgm`, which Vespiary adds itself if its role
may. Otherwise searches work as before and `vespiary doctor` says what to do.
