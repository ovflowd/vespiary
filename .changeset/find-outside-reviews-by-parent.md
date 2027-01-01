---
"vespiary": patch
---

On SQLite, looking up whether finished work was approved outside its review loop no longer reads
every succeeded job, which made task, follow-up and landing checks slower as the history grew. The
alert sweep no longer does so either when it looks for a manual review of a stuck review loop.
