---
"vespiary": patch
---

Hardening: when Vespiary writes a job's final, repaired or replayed commits, it updates only the branch it read from the checkout before, directly and from the commit it expects, and only if that branch may take the job's work.
