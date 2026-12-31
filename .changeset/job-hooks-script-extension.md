---
"vespiary": patch
---

Name the GitHub runner job hooks `job-started.sh` and `job-completed.sh`. The runner refuses a hook path without a script extension and fails every job with it. `vespiary runners doctor` flags a unit with the old names; run `sudo vespiary install runners --kind github` again, with the options of the first install (`--max-slots`, `--docker`, `--memory`, `--cpu`), as it does not remember them, on each runner node, then restart the idle slots.
