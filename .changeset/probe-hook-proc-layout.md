---
"vespiary": patch
---

Keep isolated pre-push hooks working on workers that deny fresh procfs by testing the hook's empty-directory fallback in its own sandbox.
