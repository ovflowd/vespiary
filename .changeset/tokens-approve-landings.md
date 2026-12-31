---
"vespiary": minor
---

Your own API token can now approve a landing as you, if you may approve landings in the project and its list has **Decide approvals** and **Answer jobs**, or **Everything an owner can do**. It never approves work that you queued, ran again or asked for, in person, through any token of yours or through the orchestrator, nor work you turned down or work whose asker nobody can tell, such as work queued with the CLI on the server. Tokens you already have with those permissions gain this with the upgrade, so revoke the ones you would not trust with it. You are told about each approval, revoking the token takes it back, and tokens of MCP clients, jobs and the orchestrator still approve nothing.
