---
"vespiary": patch
---

Many large requests at once, or many event streams nobody reads, no longer run the daemon out of
memory. Each person, or token, may have 32 requests under way over REST and MCP together, and 32 event
streams open over TCP. One more of either is answered `429` with `Retry-After`.
`/mcp` refuses batches from clients that name protocol `2025-06-18` or later, and takes at most 32
requests in a batch from older ones. The MCP tool `queue_list` now lists 200 jobs unless `limit`
asks for more, and says how to get the rest.
