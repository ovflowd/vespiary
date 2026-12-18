import { BODY_LIMIT, RATE_LIMIT } from '../constants.mjs';

/** The largest JSON body, in MiB. */
const BODY_MIB = BODY_LIMIT / 1024 / 1024;

/**
 * What the reference says before its first route: how to reach the API,
 * sign in, and read its errors and limits. Markdown, as OpenAPI's `info`
 * description is.
 */
export const INFO_DESCRIPTION = `Anything the dashboard or the CLI does, a script can do through this API. It lives under \`/api/v1\` on the daemon's port and on its unix socket, speaks JSON, and checks every body against the schemas shown here.

## Signing in

| Via             | How                                             | Role                                                                    |
| --------------- | ----------------------------------------------- | ----------------------------------------------------------------------- |
| Unix socket     | Connect to \`$VESPIARY_HOME/run/vespiary.sock\` | \`admin\`                                                               |
| Token           | \`Authorization: Bearer vsp_...\`               | The token's role                                                        |
| Passkey session | The dashboard's cookie                          | \`admin\` for an owner's passkey, else \`observer\` and the person's actions |

Create a token with \`vespiary tokens create --role <role> --label <label> [--ttl 30d]\`. It is shown once. A passkey session must also send an \`Origin\` from \`dashboard.origins\` on every change; with none set, changes are accepted only from loopback, with the page's own origin.

Each route says which roles may call it. A passkey session of someone who is not an owner reads what an \`observer\` reads, of their projects only when their permissions name some (each route says whether it is cut to them or refused), and may call a route that names a person action (\`queue\`, \`approve\` or \`request\`) when that person's roles or own permissions give it, in their projects only, as in chat. The read roles are \`admin\`, \`operator\`, \`orchestrator\` and \`observer\`; an \`operator\` is a person's own MCP client, which reads here and steers the work through MCP. An \`agent\` token belongs to one job: it reads only that job, and may ask requests and approvals, report gate decisions and sign the job's commits. A \`node\` token reaches only the cluster routes, and a \`runner\` token only the MCP server, as does a token an MCP client got by signing in with OAuth.

## Errors

An error is \`{ "error": { "code": "E_NOT_FOUND", "message": "..." } }\` with the HTTP status of its code. A body or query that fails its schema is an \`E_INVALID\` (400) with the issues in \`details\`.

## Limits and records

TCP clients may make ${RATE_LIMIT.max} requests a minute per address; the socket has no limit. A JSON body may be up to ${BODY_MIB} MiB. Every change an admin makes goes to the audit log (\`GET /api/v1/audit\`), and every state change is an event (\`GET /api/v1/events\`).`;
