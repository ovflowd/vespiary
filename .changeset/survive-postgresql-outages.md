---
"vespiary": patch
---

With PostgreSQL, a database that restarts, hangs or disappears behind a broken network no longer
ends or blocks a running Vespiary. A lost connection fails only what was running on it, every wait
has a time limit, and the daemon leads again by itself once the database is back. A job that ends
meanwhile keeps its result. When the answer to a change got lost, Vespiary says that it may be
saved, and looks it up later. It also stops in time while the database is silent. At start it waits
up to 60 seconds for the database and says so, and the system service starts after a PostgreSQL on
the same machine. To get that order for an existing system service, run
`vespiary install service --systemd-system` once as root with the original options. Values of rows
that PostgreSQL quotes in its errors no longer reach the log.

**If your PostgreSQL runs on another machine, look at `store.url`.** Without `sslmode` the connection
is not encrypted, so others on the way can read the password. `vespiary init` now refuses that for a
new installation. An existing one keeps working, with a warning in the daemon's log at each start and
in `vespiary doctor`. A later version will not start without a decision: add `sslmode=verify-full` to
the URL, with `sslrootcert=/path/ca.pem` for an authority of your own, or `sslmode=disable` if you
trust the network. The Compose files now say `sslmode=disable`, since their database is on the same
machine. Add it to the URL in your own `.env`. A `store.url` that contains `://` but does not begin
with `postgres://` or `postgresql://` is now refused, and so is one with a login but no `://`, such
as `user:password@host/db` or `host=... password=...`. They used to create a SQLite file under that
name.
