---
"vespiary": patch
---

Add `store.synchronous` to the bootstrap config, so a SQLite node can run with `NORMAL` instead of `FULL`. On a slow disk the fsync after every commit blocked the daemon long enough for a satellite to miss its tunnel pings and drop. `FULL` stays the default; set `store.synchronous: NORMAL` in `config.yaml` and restart the daemon to use it.
