---
"vespiary": minor
---

A job now shows what it waits for: each approval it still needs and how that approval stands, on the job's page, in `vespiary queue show`, and as `waits` in the API and MCP. A job with more than one approval to wait for is queued only after every one of them got a yes, and a no to any of them cancels it. Jobs that wait for a runner approval when you upgrade keep waiting.
