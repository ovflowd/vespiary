---
"vespiary": patch
---

In a project with several merge queues, `pause` and `revoke` without a target branch are now refused
and name the queues, instead of stopping one and leaving the others landing.
