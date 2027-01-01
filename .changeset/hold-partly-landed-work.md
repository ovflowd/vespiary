---
"vespiary": patch
---

A standing, automatic or orchestrator approval no longer lands only a part of what a review read.
Work that starts on a commit whose changes the target lacks, such as a follow-up of a job that
nobody approved or that the queue holds and has not landed, now waits for a person unless approved
work that is not in the queue reaches down to the target. Work that the queue had already built
before the upgrade waits for a person too. In a cluster, upgrade every
node that can lead: an older one still lands such work.
