# Skills and hubs

Use the [catalog CLI](mcp-servers.md) or Integrations → MCP servers & Skills.
Submit `{"action":"hub","hub":{"name":"manuals","url":"https://example.org/index.json"}}`.
For a GitHub repository, use its HTTPS repository URL and include a ref field
with a branch, commit or tag. Vespiary reads index.json at that revision.
Refresh the index with `{"action":"refresh","name":"manuals"}`. Inspect the
publisher, signature status and files before installing. The action
`{"action":"install","hub":"manuals","name":"guide","checksum":"...","global":false,"projects":{"p_example":true}}`
pins the reviewed content. Refreshing only changes previews. Updates shows
other indexed versions. Removing a source leaves its pins in place.

## Publishing an HTTPS index

Serve a JSON array up to 512 KiB with at most 100 records. Each record has
name, version (commit or tag), publisher, description, tags (strings), files
(a map of relative paths to UTF-8 text including SKILL.md), checksum and
optional signature. Use at most 64 files and 128 KiB per bundle.

Compute the lowercase hex SHA-256 checksum over the UTF-8 bytes of
`JSON.stringify([name,version,publisher,description,tags,entries])`, where
entries are path and text pairs sorted by ascending ASCII path. Sign the
same bytes with Ed25519 and encode the signature as base64. Owners can
provide the trusted public PEM in the hub's key field to require verification.
Without a key publisher claims are unverified. No install hooks run.
