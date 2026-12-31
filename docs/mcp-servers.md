# Job MCP servers

Open Integrations → Marketplace → MCP servers. Select a template and edit its JSON.
The executable must already exist in the sandbox. Save, then review the command,
arguments, scope and tool descriptions before approving the exact revision.
Every edit resets approval. Existing jobs keep their settings.

When you install another version from a hub, the server keeps its global, project
and job settings, its default policy and overrides for tools with matching names.
Review the proposed declaration before installing. If the source, launch settings
or tool list changes, confirm the differences first. Removed tools lose their
overrides. For CLI updates, include the installed server's `revision` from
`vespiary mcp-servers ls` as `reviewedRevision` in the install action after
reviewing these changes. Omit `global` and `projects` to keep the current scope.

Under **Manage hubs**, select **Refresh MCP Registry** to request up to 50 latest
listings from the [official directory](https://registry.modelcontextprotocol.io/docs).
The directory publishes metadata. Supply a local name, launch details and reviewed tools
in the editor before requesting approval. No package is executed on refresh.

The admin CLI uses `vespiary mcp-servers ls` and
`vespiary mcp-servers apply action.json`. These call GET and POST on
`/api/v1/mcp-servers`. For save, install and registry sync actions the CLI asks for
[terms acknowledgement](legal.md). In scripts use `--accept-terms` after reviewing the terms.
When saving, replacing or removing an installed server, include its `revision` from
`vespiary mcp-servers ls` as `reviewedRevision` alongside `action`. If the request
returns HTTP 409, reload the declaration and reapply your edits to the current
version. Omit `reviewedRevision` when creating a server.

Here is an example action file for a new HTTPS endpoint.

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

Only isolated launches on a node that shares the daemon's database use the catalog. Claude,
Codex, Grok, Copilot and OpenCode run a stdio bridge under the job identity, and so do `ollama`,
`mlx` and Perplexity jobs, which run through OpenCode. A Perplexity Sonar model cannot call tools
and gets none, and so does the job that looks for the [cause of a red CI step](ci-observe.md), since
it reads a log that anybody may have written. The bridge exposes only declared tool names and
descriptions. The job view reports
calls after cleanup. A job of a [satellite](cluster.md) runs without them, and its page says which
it went without. The [built-in connection](mcp.md) is managed separately.

Each call of theirs follows the [tool's policy](#tool-approvals) as well, so give a server only to the
projects that need it.

## Tool approvals

Open a server in the marketplace. Choose a server default and any tool
overrides, then save and approve the new declaration. From the CLI set
`policy` on the server or on individual objects in `tools` in the save action.
The tool setting takes precedence. Without either setting every call asks,
including reads, writes, execution and network access.

| Policy  | Effect                                                                                                      |
| ------- | ----------------------------------------------------------------------------------------------------------- |
| `ask`   | Ask an owner each time.                                                                                     |
| `once`  | Reuse the owner's approval or denial for this tool, server revision and job, even with different arguments. |
| `allow` | Forward without another prompt.                                                                             |
| `deny`  | Block the call.                                                                                             |

The approval card shows the reviewed description and the supplied arguments.
Treat both as untrusted. Chat never shows an argument's value, yet a yes or a 👍
there [approves the call](security.md#approvals); with the policy `once` it can only be denied.
Arguments are stored in the approval, so keep secrets out of them. A timeout after 50 seconds denies
that call. The daemon audits decisions as `mcp-server.decision`. Only admins manage declarations.
Job agents can request a call through the job socket and cannot set policy there. These policies
govern calls through the catalog bridge. Keep sandbox and network restrictions in place for commands
or endpoints a job can access independently.
