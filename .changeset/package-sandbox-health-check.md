---
"vespiary": patch
---

Regression-test managed package upgrades on Codex workers. Keep the new
package when only the parent-review procfs probe fails, and restore the
previous package when the worker cannot create a user namespace.
