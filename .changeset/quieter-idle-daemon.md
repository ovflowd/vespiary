---
"vespiary": patch
---

An idle daemon does less. A review loop that waits for a person's answer is now looked at when it
is answered or its work gets a new or changed job, and otherwise once a minute, not every 5 s.
Network rates are read from `/sys` without a shell for every interface, watching for providers
that ran out no longer lists the queue, and `vespiary` commands start a little faster.
