# Memories

Open **Memory** in the dashboard. Choose **Shared** for install-wide reference
notes, **Project** for one project or **Mine** for a personal note. Pick a
project before creating a project note. Filter by text and comma-separated tags.
Use **Pending review** to edit, approve or reject a proposal. Archive a note to
stop using it. Hover over the job count for usage.

## Context

Jobs receive active, unexpired notes from Shared, their project and their
requester's Mine when a person is known. Pins come first, then matching tags
and words, with recent updates breaking ties. Whole notes must fit the budget.
A job links to the current versions you can still read. Deleting a note
removes its links. Orchestrator direct messages receive shared and personal
context when the daemon's orchestrator reads open chat requests.

## CLI and REST

The local socket and administrator tokens have no personal identity. Use a
passkey session for Mine. The CLI accepts a JSON object, a file with an
`@` prefix or standard input with `-`. Keep exports private.

```sh
vespiary memory create '{"scope":"shared","title":"Tests","body":"Tests use Node 24.","tags":["node"]}'
vespiary memory search '{"search":"Node","tags":["node"]}'
vespiary memory export '{"scope":"shared"}' > notes.json
vespiary memory import @notes.json
```

POST a JSON object to [the API](api.md) at `/api/v1/memories`. Set `action`
to `list` (optional search, tags, scope, projectId, status, limit and offset),
`create` (scope, title, body, optional tags, pinned and expiresAt in epoch
milliseconds, plus projectId for projects), `export` or `import` (items array,
up to 500 records per batch). Imports create copies. Supply an id for
`update`, `pin` (pinned false to unpin), `archive`, `delete`, `approve` or
`reject`. The CLI uses these action names too.

See [security](security.md#memory-privacy) and [settings](configuration.md).
Local Ollama embeddings, suggestions after jobs and file imports including
CLAUDE.md are planned.
