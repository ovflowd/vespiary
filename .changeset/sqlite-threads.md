---
"vespiary": minor
---

With SQLite, the dashboard stays fast while Vespiary saves or searches, also on a slow disk. The
database now has threads of its own: one saves, three answer pages, and a slow search no longer
holds up everything else. Slow searches and totals use two of the three at most, so one stays free
of them for small pages. A backup no longer stops the daemon either. A change that takes longer than
60 seconds is undone and can be tried again, and one long wait for the disk no longer makes a node
with SQLite give up the lead. SQLite now also overwrites most of what deleting or replacing text
frees in its file; this does not erase a deleted prompt for sure. If the database stops answering
for 5 minutes, Vespiary stops and its service starts it again. The daemon uses about 100 MB more
memory for this. Nothing has to be changed for the update, and PostgreSQL works as before.
