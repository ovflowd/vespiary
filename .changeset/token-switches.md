---
"vespiary": minor
---

API tokens and MCP sign-ins can be narrowed with Read and Write switches by category, such as
`vespiary tokens create --access jobs:read,queue:write`: one reaches only what is on, and what
Activity shows follows the other reads. A person can change a token's switches later, with
`vespiary tokens edit` or `PATCH /api/v1/tokens/:id`; adding rights takes a passkey. The MCP consent
page now asks for switches, with the reads anybody holds ticked. The dashboard shows the switches
when a token is made or converted, and a pencil on your own tokens changes them. Every token
made or converted there has switches. Approving a landing with a narrowed
token takes the Landings switch, with Approvals and Jobs Write.

Upgrading: existing tokens and MCP sign-ins keep exactly their rights. Saving one with switches
changes that in one case: a token that decides approvals and may operate or manage, but not answer
jobs, then no longer approves landings. Versions before this refuse tokens and sign-ins that have
switches, so update every node of a cluster before you make one. A restore run by an older version
keeps the records of such sign-ins; they no longer work.
