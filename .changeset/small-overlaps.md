---
"vespiary": patch
---

Several things that happen at once no longer get in each other's way. Two jobs that start with the same
notes do not end in a server error with PostgreSQL, and a note that is deleted meanwhile does not
fail the start. One clean-up of follow-ups runs per project, two restored branches both stay, and two
servers can be set up at once with one configuration. The orchestrator cannot be moved to a provider
that is being switched off, a project that is being removed gets no more reviews, and a forced removal
of an account does not undo a change of the orchestrators made at that moment. A file dropped on a
node lands once when the connection breaks, and the folder's size limit holds for drops that arrive
together. The janitor asks again whether a job has started before it deletes the folder.
