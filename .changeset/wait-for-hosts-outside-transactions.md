---
"vespiary": patch
---

A slow Git host no longer makes the rest of Vespiary wait while you add a Git account, queue a job
with linked issues or file a landing decision. Removing a project now holds up beside jobs that are
queued, resumed or retried at that moment, and a job left without a project is cancelled and no
longer holds up a satellite.
