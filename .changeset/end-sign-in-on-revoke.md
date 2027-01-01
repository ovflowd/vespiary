---
"vespiary": patch
---

Revoking the access token of an MCP client that signed in now ends that sign-in: the client could
get a new token with its refresh token before, and now it has to sign in and be approved again.
Other sign-ins stay. If you revoked such a token before this update, the client may still have
access: remove it with `vespiary mcp clients rm <id>` (`vespiary mcp clients ls` lists them). In a
cluster, update every machine: one that is not updated yet still revokes only the token.
