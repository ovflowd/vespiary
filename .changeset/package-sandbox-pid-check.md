---
"vespiary": patch
---

Extend managed package upgrade coverage to workers where the review sandbox
reports a mismatched PID namespace. The rollout keeps the package when the
Codex user namespace check succeeds.
