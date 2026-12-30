---
"vespiary": patch
---

Vespiary stops after two tries at the same failed work and says so once. A follow-up that two
fix jobs left in place moves to **Needs you**, and clean-ups leave it alone. The orchestrator
can run or redo failed work twice. The merge queue starts at most two fix jobs for work that a
check failed, also where **Most repair attempts** is higher, and its alert names them. After an upgrade, follow-ups that
already had two tries move to **Needs you** without an alert.
