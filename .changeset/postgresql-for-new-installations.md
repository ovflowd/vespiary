---
"vespiary": minor
---

New installations that can lead use PostgreSQL, set up for you, with a role that owns one database and nothing more. The `.env.example` of Compose selects it, the Helm chart takes `postgresql.enabled=true` at installation, and on Debian and Ubuntu `vespiary init` suggests it: `vespiary install postgres` lists each step that needs root and asks before running them (also on Arch, where `init` suggests SQLite). Satellites, macOS, Windows and unattended `init` without `--store` use SQLite.

Existing installations keep their database until you move it with `vespiary store move`, so keep your `.env`: the daemon does not start on an empty PostgreSQL beside an installation in SQLite, such as after copying the new `.env.example` over yours. When you upgrade:

- The daemon no longer starts with the database password `change-me`. Give the role a password of its own (`\password` in `psql`) and put it in `store.url` (with Compose: `POSTGRES_PASSWORD` and `VESPIARY_STORE_URL`) before upgrading.
- Jobs, runners and reviews no longer see `/run/postgresql`. A project whose checks use the machine's own PostgreSQL over that socket has to connect over TCP. Run `vespiary install service` (and `vespiary install runners`) again for the new units.
- With Compose, the database container now starts through a script of the checkout: update the whole `deploy/` folder, not `compose.yaml` alone. A new database, also an empty one under an old `.env`, gets the weak role.
