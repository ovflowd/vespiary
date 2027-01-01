---
"vespiary": minor
---

Reconsider parked jobs after six quiet hours, once per temporary cause and within the existing
limit of two tries per work item. The queue and job pages explain the plan. Set
`swarm.parkedRetryHours` to `0` to disable this. Existing parked jobs are eligible too.
In a cluster, update the leader first and all members before changing the setting.
