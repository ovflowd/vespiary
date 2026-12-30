---
"vespiary": patch
---

Work made from other work keeps its target branch. Sub-jobs, splits, children of waiting or read-only
jobs and **Run again** on finished work no longer go to the default branch. If the branch of the
source is not known, Vespiary asks you to name one with `--base-ref`, `base_ref` or **Base branch**.
Jobs that a running worker asks for then start where its own job started.
A review finding no longer joins a fix for another branch. The queue, job page, `queue add` and spawn
answers show the base. Jobs queued by an earlier version keep the base recorded for them.
