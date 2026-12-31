---
"vespiary": patch
---

Show when required host checks began holding a merge queue entry or batch. The clock
keeps its start while the same candidate waits and clears when the hold ends. Update
the primary to record the hold.
