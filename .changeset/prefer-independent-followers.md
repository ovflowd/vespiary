---
"vespiary": minor
---

The merge queue prefers entries that change separate files when filling a batch or preparing
work in parallel. Set `batchSize` above 1 to test and land entries together. Conflict errors now
show how many hunks and how much report space the repair needed. Nodes can update in either order.
