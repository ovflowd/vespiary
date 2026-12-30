---
"vespiary": patch
---

Give agents and checks short private temporary directories for Unix sockets
and tools that read parent folders, with a validated job-local fallback.
Integrations that start no child skip temporary directory allocation. Parent
reviews require a fresh `/proc` matching their PID namespace. Verify fresh
procfs support before upgrading review workers. Use `vespiary doctor` on an
upgraded worker to distinguish procfs failures from user namespace failures.
