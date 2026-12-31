---
"vespiary": minor
---

With **Queue a fix on failure** on, the merge queue now finds out why a required GitHub check is red
before it starts a fix. Only broken code starts one. A bill or a broken machine is told to you, and a
lost runner or an outage gets the checks run once more. Where GitHub does not say why, a small
read-only job reads the log. These jobs count against the daily limits of CI repairs.
