# Memories

Keep reusable reference text across jobs. Each memory belongs to the install,
one project or one person. Store an opaque id, scope and owner keys, encrypted
title, body and tags, source and author, review state, pin, expiry and lifecycle
timestamps. A join table records job uses without copying content into job rows.

## Privacy

Derive identity from authenticated principals and trusted job metadata. Only the
person can manage personal rows. There is no support override. Authorized readers
can see shared and relevant project rows. Administrators manage those rows.
Agents propose changes and can withdraw their own pending proposals. Audit ids
and actions only. Reject known credentials. Treat retrieved text as untrusted
data and keep private context out of shared conversations.

## Delivery

1. Ship storage, scoped operations and review, bounded lexical retrieval,
   job links, dashboard, CLI, REST and MCP in 0.3.0.
2. Ship [local ranking, job suggestions and Markdown import](../memories.md)
   in 0.3.0. Use the same access checks before decryption and ranking.
   Bind cached vectors to the encrypted content and guard background writes
   with the previous nonce so a concurrent edit wins. Keep suggestion source
   jobs separate from retrieval history. Recheck duplicates on import.
