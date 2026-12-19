# Job MCP servers and skills

Owners curate a catalog of servers, skill hubs and pinned skills. Jobs inherit
installation defaults with project overrides and job-specific server choices.
The marketplace presents declarations and usage alongside installation controls.

## Data and trust

Store server transport, launch arguments, secret names and approved tool
descriptions together. Bind human approval to the entire declaration so edits
invalidate consent. Keep a job snapshot for availability and audit calls.
Generate provider settings in the private job home. A job-local MCP bridge
filters discovery and calls before forwarding to sandboxed stdio or HTTP.
Keep credentials out of catalog responses and provider configuration.

Hub indexes describe versioned folders of text files including SKILL.md.
Check bounded content against an owner-selected SHA-256 digest and verify
signatures against owner keys. Show untrusted instructions before installation.
Copy regular files into the private home without running hooks. New versions
produce notices and require a fresh decision.

## Delivery

1. For 0.3.0 build owner management, approval, job delivery, audit and
   marketplace views. Test provider formats and trust boundaries.
2. For 0.3.0 verify [signed hubs and offline mirrors](../skills.md), chain
   installation receipts and enforce [tool policies](../mcp-servers.md)
   in the daemon. A job socket carries requests for the approved snapshot.
