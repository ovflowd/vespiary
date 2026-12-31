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
| Token           | \`Authorization: Bearer vsp_...\`               | What its list allows of what its person may, or its role                |
| Passkey session | The dashboard's cookie and its page's key       | \`admin\` for an owner's passkey, else \`observer\` and the person's actions |

Everybody makes tokens for themselves on the dashboard, under Profile; on the server, \`vespiary tokens create --for <name> --allow <permissions>\` makes one. It is shown once. A passkey session is two things a signed-in browser holds: the cookie, and in the \`x-vespiary-key\` header the key the dashboard stores as \`vespiary.key\` (answers that set the cookie carry it). The cookie alone signs nothing in. A passkey session must also send an \`Origin\` from \`dashboard.origins\` on every change; with none set, changes are accepted only from loopback, with the page's own origin.

A token acts as its person: it can never do more than they can at that moment, nor what its list leaves out. The list limits what is done with it; what it reads is what its person may, but for their private notes and the pages of owners. With \`owner\` in its list it does what an owner's session does. A token with a role that somebody made by hand, as all were before 0.2, no longer works since 0.3.0, except a machine's \`node\` token.

Each route says which roles may call it. A passkey session of someone who is not an owner reads what an \`observer\` reads, of their projects only when their permissions name some (each route says whether it is cut to them or refused), and may call a route that names a person action (\`queue\`, \`approve\` or \`request\`) when that person's roles or own permissions give it, in their projects only, as in chat. A token of theirs that has the action may as well. The read roles are \`admin\`, \`operator\`, \`orchestrator\` and \`observer\`; an \`operator\` is a person's own MCP client, which reads here and steers the work through MCP. An \`agent\` token belongs to one job: it reads only that job, and may ask requests and approvals, report gate decisions and, on a satellite, sign the job's commits. A \`node\` token reaches only the cluster routes, and a \`runner\` token only the MCP server, as does a token an MCP client got by signing in with OAuth.

## Sensitive actions

Some actions need more than being signed in: who may do what, sign-in links and passkeys, Git accounts and signing keys, tokens and MCP clients, landing, approvals only owners may give, commands and protections, updates, and backups. A passkey session gets \`E_CONFIRM\` (403) for them unless its passkey was used within the confirmation window (10 minutes, unless an owner set \`dashboard.confirmationMinutes\`). The message says what would happen, and nothing has happened yet. Confirm with \`POST /api/v1/auth/login/options\` and \`POST /api/v1/auth/login/verify\`, both with \`"confirm": true\`, and send the request again with the new session cookie of that answer.

A token cannot confirm. One with \`owner\` in its list, like an \`admin\` token, may change commands and protections, start updates and download backups. For the others it gets \`E_FORBIDDEN\`, with where to do them on the dashboard. No token, whatever it may do, changes people, roles, groups, chat identities, invites or passkeys, or the settings that decide who can sign in (\`instance.publicUrl\`, \`dashboard.origins\`, \`dashboard.rpId\`, \`dashboard.sessionTtlHours\` and the server a chat bot talks to): those routes answer it \`E_FORBIDDEN\`. The unix socket is never asked, but it approves no landing: a passkey session of somebody who may does, or the own token of such a person, with \`approve\` and \`steer\` in its list, for work they did not ask for.

## Errors

An error is \`{ "error": { "code": "E_NOT_FOUND", "message": "..." } }\` with the HTTP status of its code. A body or query that fails its schema is an \`E_INVALID\` (400) with the issues in \`details\`.

## Limits and records

TCP clients may make ${RATE_LIMIT.max} requests a minute per address; the socket has no limit. A JSON body may be up to ${BODY_MIB} MiB. Every change an admin makes goes to the audit log (\`GET /api/v1/audit\`), and every state change is an event (\`GET /api/v1/events\`).`;
