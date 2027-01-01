---
"vespiary": patch
---

Let only a few jobs of a node run their checks at the same time, one for every 8 CPU threads and at
least two, so that test suites no longer all start on top of each other. A job that waits says so in
its log and stops waiting after 10 minutes, or after 20 minutes in all. The wait counts against
neither the job's time limit nor a check's. Linux only.
