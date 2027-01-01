---
'vespiary': patch
---

An upgrade now logs each database migration as it starts and how long it took. On SQLite, the
rewrite of the database file that erases old plain text no longer starts while jobs run, as every
write and most requests wait for it. It still happens after a day at the latest, is logged, and is skipped on a new
database, which holds nothing to erase.
