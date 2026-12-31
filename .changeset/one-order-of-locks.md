---
"vespiary": patch
---

With PostgreSQL, two changes at the same moment no longer end in a server error for one of them:
stopping a paused review loop while its fix completes, asking for a review while another one is
resumed, choosing follow-ups or leaving a red CI step while one of their jobs is resumed, moving two
jobs in the queue, also while a node takes one of them, finishing the setup while a new setup code is
made, asking for another review of approved work while a job for follow-ups is queued, making a Git
account the default while a person with several accounts is removed, starting a job while its
notes are deleted, and reporting a bug while the follow-ups are gone through. Entries of the audit log are written at the end of a change, so one long change
does not hold up all others. A follow-up that is
reported again while a job is made for it is not taken with its old text.
