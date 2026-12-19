# Job MCP servers

Open Integrations → MCP servers & Skills. Select a template and edit its JSON.
The executable must already exist in the sandbox. Save, then review the command,
arguments, scope and tool descriptions before approving the exact revision.
Every edit resets approval. Existing jobs keep their settings.

The admin CLI uses `vespiary mcp-servers ls` and
`vespiary mcp-servers apply action.json`. These call GET and POST on
`/api/v1/mcp-servers`. Example action file for an HTTPS endpoint:

```json
{
  "action": "save",
  "server": {
    "name": "manuals",
    "publisher": "Example",
    "description": "Search documentation",
    "tags": ["docs"],
    "version": "1",
    "transport": "http",
    "url": "https://example.org/mcp",
    "tools": [{ "name": "search", "description": "Search the manual" }],
    "global": false,
    "projects": { "p_example": true },
    "jobs": {}
  }
}
```

Use `vespiary approvals approve <ref>` after reviewing the
pending MCP server request. Job overrides take precedence over project IDs,
then the global flag. For stdio replace url with command, args and an empty
env object and change transport to stdio. Never put secrets in arguments.
Secret references are reserved and servers with references are skipped.

Only isolated local launches use the catalog. Claude, Codex, Grok, Copilot
and OpenCode run a stdio bridge under the job identity. The bridge exposes
only declared tool names and descriptions. The job view reports calls after
cleanup. The [built-in connection](mcp.md) is managed separately.
