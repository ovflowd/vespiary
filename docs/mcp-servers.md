# Job MCP servers

Under **Integrations → Marketplace → MCP servers**, select a template and edit its JSON. The
executable must already exist in the sandbox. Save, then review the command, arguments, scope and
tool descriptions before you approve that exact revision. Every edit resets approval. Existing jobs
keep their settings.

Installing another version from a hub keeps the server's global, project and job settings, default
policy and the overrides of tools with matching names. Review the declaration first. If the source,
launch settings or tool list changed, confirm the differences. Removed tools lose their overrides.
In the CLI, after reviewing, pass the installed server's `revision` from `vespiary mcp-servers ls`
as `reviewedRevision` in the install action. Omit `global` and `projects` to keep the scope.

**Refresh MCP Registry** under **Manage hubs** requests up to 50 latest listings from the [official
directory](https://registry.modelcontextprotocol.io/docs), which publishes metadata only. Supply a
local name, launch details and reviewed tools before you request approval. A refresh executes no
package.

The admin CLI is `vespiary mcp-servers ls` and `vespiary mcp-servers apply action.json`, which call
GET and POST on `/api/v1/mcp-servers`. Save, install and registry sync ask for [terms
acknowledgement](legal.md), so scripts pass `--accept-terms` after reviewing the terms. To save,
replace or remove an installed server, include its `revision` as `reviewedRevision` next to
`action`. On HTTP 409, reload the declaration and reapply your edits. Omit `reviewedRevision` for a
new server.

An action file for a new HTTPS endpoint:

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

After reviewing the pending request, approve it with `vespiary approvals approve <ref>`. Job
overrides come before project IDs, then the global flag. For stdio, set `transport` to `stdio` and
replace `url` with `command`, `args` and an empty `env` object. Never put secrets in arguments.
Secret references are reserved, and servers with them are skipped.

Only isolated launches on a node that shares the daemon's database use the catalog. Claude, Codex,
Grok, Copilot and OpenCode run a stdio bridge under the job identity, and so do `ollama`, `mlx` and
Perplexity jobs, which run through OpenCode. A Perplexity Sonar model cannot call tools and gets
none. Neither does the job that looks for the [cause of a red CI
step](ci-observe.md#let-vespiary-repair-it), since it reads a log that anybody may have written. The
bridge exposes only declared tool names and descriptions, and the job view reports calls after
cleanup. A job of a [satellite](cluster.md) runs without them, and its page says which it went
without. The [built-in connection](mcp.md) is managed separately.

Each call of theirs follows the [tool's policy](#tool-approvals) as well, so give a server only to the
projects that need it.

## Tool approvals

Open a server in the marketplace, choose a default and any tool overrides, then save and approve the
new declaration. In the CLI, set `policy` on the server or on entries of `tools` in the save action.
The tool setting wins. Without either, every call asks, reads, writes, execution and network access
included.

| Policy  | Effect                                                                                                      |
| ------- | ----------------------------------------------------------------------------------------------------------- |
| `ask`   | Ask an owner each time.                                                                                     |
| `once`  | Reuse the owner's approval or denial for this tool, server revision and job, even with different arguments. |
| `allow` | Forward without another prompt.                                                                             |
| `deny`  | Block the call.                                                                                             |

The approval card shows the reviewed description and the supplied arguments. Treat both as
untrusted. Chat never shows an argument's value, yet a yes or a 👍 there [approves the
call](security.md#approvals). With the policy `once`, chat can only deny. Arguments are stored in
the approval, so keep secrets out of them. A call not answered within 50 seconds is denied.
Decisions are audited as `mcp-server.decision`. Only admins manage declarations. A job requests
calls through the job socket and cannot set policy there. The policies govern calls through the
catalog bridge only, so keep sandbox and network restrictions for commands or endpoints a job can
reach by itself.
