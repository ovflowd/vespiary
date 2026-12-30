---
"vespiary": patch
---

The process that runs a job starts without the whole CLI: 155 ms of CPU for each job instead of
416, where jobs start directly or through systemd. With a separate agent user this was so already.
