---
"vespiary": patch
---

The lists of approvals and of notifications open faster when many approvals wait, most of all with PostgreSQL. They now read what they need once for the whole list instead of several times for each approval. Two things still take longer the more there are: requests of the review loop, since Vespiary looks at the work and its branch on the Git host for each, and landings in many merge queues, which take one more query for each queue. Who sees an approval and who may answer it has not changed.
