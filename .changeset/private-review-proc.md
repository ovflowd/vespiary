---
"vespiary": patch
---

Keep parent reviews working on packaged workers that deny a fresh procfs
mount. New reviews still run in a private PID namespace and get an empty
read-only `/proc` on those workers. Managed package upgrades retain the
existing service hardening and require no manual service changes. Use a
worker that supports a fresh mount for review tools that require procfs.
