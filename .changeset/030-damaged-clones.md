---
"vespiary": patch
---

A machine that restarted without shutting down no longer leaves a project failing every job with
`object file … is empty`. Vespiary's Git now flushes what it writes to the disk, and a node repairs
a damaged clone by itself, without deleting anything or using up job attempts. `vespiary doctor`
names broken files. A node that cannot repair a clone leaves that project's jobs for 30 minutes and
says so in an alert.
