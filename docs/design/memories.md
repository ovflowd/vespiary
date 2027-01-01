# Memories

Status: built as of 0.3.0, in `src/services` (`memory*.mjs`). The [memory guide](../memories.md)
covers how to use it. Each memory belongs to the install, one project or one person. Store an opaque
id, scope and owner keys, encrypted title, body and tags, source and author, review state, pin,
expiry and lifecycle timestamps. A join table records job uses without copying content into job
rows.

## Privacy

Derive identity from authenticated principals and trusted job metadata. Only the
person can manage personal rows. There is no support override. Authorized readers
can see shared and relevant project rows. Administrators manage those rows.
Agents propose changes and can withdraw their own pending proposals. Audit ids
and actions only. Reject known credentials. Treat retrieved text as untrusted
data and keep private context out of shared conversations.

## Delivery

All six steps are built.

1. Storage, scoped operations and review, bounded lexical retrieval,
   job links, dashboard, CLI, REST and MCP.
2. [Local ranking, job suggestions and Markdown import](../memories.md). Use the same access checks
   before decryption and ranking. Bind cached vectors to the encrypted content and guard background
   writes with the previous nonce so a concurrent edit wins. Keep suggestion source jobs separate
   from retrieval history. Recheck duplicates on import.
3. Learning. Agents suggest facts from their work, linked to the
   job. The review queue is the Memory page with a count in the sidebar, not a
   [typed request](../dashboard.md#requests): requests close with their job, wait for
   an answer or expire, while a suggestion stays until a person decides. Nothing
   is used without that decision, whatever the model's confidence. Approval names
   a hash of the text that was read, because the job may edit its suggestion
   until then. A job that read an owner's personal notes may still suggest
   project facts, but only that owner sees them first (`memories.reviewer_id`).
4. Copy the sealed text into `memory_versions` before an edit replaces it. Only
   editors read it, because an edit may take something out for a reason.
5. Compare the words of notes in one place when a person lists them, instead of
   storing links between notes. A merge is one more reviewed edit of the earlier
   note, bound to the revisions of both texts. It appends the whole second text
   and archives that note: one swapped word can turn a rule around, so comparing
   words cannot tell what is safe to drop.
6. Let the janitor archive and never delete or rewrite. Count a note as unused
   only while at least 20 jobs started in its scope, so a quiet project keeps its
   notes. Skip personal notes, which only their owner manages.
