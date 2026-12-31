---
"vespiary": patch
---

A node no longer fills its disk. Under disk pressure the janitor removes dependency and build
folders, such as `node_modules`, `target` and `.venv`, from idle worktrees that it has to keep, for
example those of failed jobs with uncommitted changes. Only folders that Git ignores whole and
tracks nothing in go, so source and other files stay, and the next attempt installs again. A node
with less than `janitor.minFreeGb` (5 GiB) free, or than what is left at `diskCriticalPct` if that
is less, starts no jobs, raises one alert and goes on by itself once there is room. A job that ends
on a full disk is reported as that, not as a crash, and does not use up an attempt.
