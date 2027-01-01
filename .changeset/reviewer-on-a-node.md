---
"vespiary": patch
---

A triage or another independent review now goes only to a provider that a node with job slots has
installed and signed in. With a review provider set, it stays on that provider while it has an
independent model a node can run, so an orchestrator's account no longer pulls reviews to another
one. A queued review whose provider no node can run now moves to such a reviewer by itself, and the
audit log records each move. A node that is offline, draining or at a usage limit is waited for
only in such a review's first 5 minutes in the queue, and a review that waits shows why. Failover
no longer replaces a provider that a person named for a job while it cannot run. Conflict repairs, their reviews and the search for the cause of red CI choose
their model the same way, and a job that no node with job slots could run now shows why it is held.
