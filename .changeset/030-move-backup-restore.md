---
"vespiary": minor
---

Vespiary can now take its database from SQLite to PostgreSQL and back, and back up and restore both.
`vespiary store move` copies everything into an empty database and switches to it, after a `--check`
run that changes nothing; `vespiary store undo` goes back before the new one is used. `vespiary
backup` now works with PostgreSQL too and writes one SQLite file, without extra programs. `vespiary
restore <file>` puts a backup back, and does not bring back access that was taken away since: all
sign-ins and tokens end, so sign in again, make new tokens and join other nodes again. Approvals
that were open or not yet used expire, unfinished jobs and merge queues wait until you resume them,
and runner pools are stopped until you start them. Settings in use that run programs, decide who
signs in or protect something stay as they are; on an empty database the backup's are listed and you
are asked. Restore only a backup that you made. `vespiary doctor` shows the database and how old the last backup is. All three run on the server while
Vespiary is stopped, except `backup`. See [the guide](docs/deployment/bare-metal.md#backups).
