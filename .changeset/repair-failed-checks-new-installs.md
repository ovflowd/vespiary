---
"vespiary": minor
---

On a new installation the merge queue now repairs work that fails the project checks: two tries, each reviewed, before it asks you. This uses your provider's usage. An existing installation keeps its setting; set "Repair attempts for failed checks" (`mergeQueue.gateRepairAttempts`) to turn it on or off.
