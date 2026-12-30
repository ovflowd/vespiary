---
"vespiary": minor
---

Jobs, their checks and the checks of the merge queue now give way to the other programs on the machine and to the daemon. While others want the CPU, jobs get about a tenth of it. On an idle machine they run as fast as before. This needs no setting. With the separate agent user, run `vespiary install service --systemd-system` as root once with the original options: it adds `vespiary.slice`, which also covers remote runners on that machine, and keeps one of your own. Until then, jobs share the CPU as before. A `sched_ext` scheduler such as `scx_lavd` ignores these priorities. [Job capacity](docs/capacity.md#jobs-give-way) says how to keep CPUs free there.
