---
"vespiary": minor
---

With **Queue a fix on failure** on, the merge queue now finds out why a required GitHub check is red
before it starts a fix. Only broken code starts one. A bill or a broken machine is told to you, and a
lost runner or an outage gets the checks run once more. Where GitHub does not say why, a small
read-only job reads the log. The queue starts at most three such jobs a day in a project, and they
count towards the 16 jobs a day of CI repairs.

A required check that is not a GitHub Actions run of a push, such as an app or a commit status, no
longer gets an automatic fix: the entry tells you, and you choose **Queue fix** or **Retry**.
