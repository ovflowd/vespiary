---
"vespiary": minor
---

Your own access token now counts for some approvals that needed your passkey. An owner's token with "Everything an owner can do" may approve a new MCP server or an unsigned skill. An agent's question about changing Vespiary itself still needs a passkey or the CLI on the server. A token of somebody who may approve for the whole server may approve a system upgrade. Tokens of jobs, nodes and the orchestrator, and older `admin` tokens, get no new right. No token can approve what it asked for itself, and an MCP server or skill that a token installs now counts as asked for by it. A new kind of request that Vespiary files is only for owners with a passkey until it gets a rule of its own. Approvals now record how they were answered.
