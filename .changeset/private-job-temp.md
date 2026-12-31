---
"vespiary": patch
---

Give agents and checks short private temporary directories for Unix sockets
and tools that read parent folders, with a validated job-local fallback.
Integrations that start no child skip temporary directory allocation.
