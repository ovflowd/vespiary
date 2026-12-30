---
"vespiary": patch
---

Removing a person now deletes the files they sent in the dashboard chat within about a minute, on
every node that has some, also if Vespiary stops in between or the files are on a node that no longer
leads. Files they had waiting for a node that is away go too, and so do copies of their chat files
that the orchestrator queued for a node. An alert says when a node cannot delete a file. After
restoring an older backup, chat files that are newer than the backup stay for as long as the chat
keeps files (90 days unless you changed `messaging.web.retentionDays`), counted from when Vespiary
first finds them unknown, instead of being deleted after an hour. Update every node that shares the
database before you remove somebody: files of a person whom an older version removes wait that long
too, and so do files still left from people removed before the update.
