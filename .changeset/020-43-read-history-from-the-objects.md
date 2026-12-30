---
"vespiary": patch
---

Git that Vespiary, a job or a review starts now reads history and objects from the objects themselves: the commit-graph of a clone is not used, and neither is its multi-pack-index, except by jobs that write and by the maintenance of a clone, which keep it true to the packs. Walking a long history can take longer. Update every node.
