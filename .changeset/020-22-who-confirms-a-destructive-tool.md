---
"vespiary": minor
---

**Who confirms a destructive tool call changed.** An owner or admin of the project it acts on
confirms it, and a global owner or admin one of no project. Whoever only has `approve`, the
older Approver role included, can no longer approve one; they can still deny it. A call that
changes what is for owners takes an owner. An API token needs `manage` besides `approve` for
it. Confirmations waiting during the upgrade name no
project, so a global owner or admin decides them. Update all cluster members: one on an older
release still lets whoever may approve confirm them.
