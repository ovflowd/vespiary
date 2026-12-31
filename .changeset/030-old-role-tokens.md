---
"vespiary": minor
---

Old role tokens no longer work (breaking). These are the tokens with a role and no person: all made before 0.2, and those made with `vespiary tokens create --role admin`, `operator` or `observer` since. A program that sends one gets a 401 that says to make a new one, and join codes and file drops still waiting from one end with it. One made with an older version later, for example after a rollback, stops working when an updated one starts. Before or after you update, make a token for each program with `vespiary tokens create --for <name> --allow <permissions>`, or let an MCP client sign in; `vespiary doctor` and **Security → API tokens** name the ones to replace. A `/metrics` scraper can use a token made with `--allow none`. `--role` now makes `node` tokens only. Tokens of machines, jobs, the orchestrator, runners and MCP clients that signed in work as before. With a shared PostgreSQL database, stop all members before you start an upgraded one.
