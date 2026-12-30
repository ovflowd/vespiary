---
"vespiary": minor
---

Set CPU cores and affinity per job or project and see measured limits. Jobs without a limit start and run as before. Update the primary first, then workers and their system units.
Projects ignore legacy `cpu` values that do not match the new settings. A job that times out during preparation releases its CPU reservation.
