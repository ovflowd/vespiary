---
"vespiary": patch
---

Two jobs that ended at the same moment with results of the same checks could block each other on
PostgreSQL, which then ended one of the two writes. The history now writes its rows in one order.
