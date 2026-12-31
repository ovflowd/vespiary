---
"vespiary": minor
---

A job can wait until other work has landed and then starts from the new state: `vespiary queue add --after-landed <job>`, `startAfter: "landed"` with `dependsOn` in the API, and `start_after` in the MCP tools, so the orchestrator and running agents can ask for it too. If that work will not land, the waiting job is parked with the reason.
