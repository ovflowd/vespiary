---
"vespiary": patch
---

On PostgreSQL, the page **Checks** of a project could fail for a while after many check results had
been written or deleted, for example when a project was new beside an older one: the database took
longer than its time limit. The notes beside a failed check, the results of a landed check and the
cleanup of old results could be lost the same way. They now take about as long as at any other time.
