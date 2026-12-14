# REST API

The dashboard and the CLI use the same API as everyone else, so anything they do, a script can do.
It lives under `/api/v1` on the daemon's port and on its unix socket, speaks JSON, and validates
every body against a schema.

## Authentication

| Via             | How                                                                                                                                                                  | Role             |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Unix socket     | Connect to `$VESPIARY_HOME/run/vespiary.sock`                                                                                                                        | admin            |
| Token           | `Authorization: Bearer vsp_...`                                                                                                                                      | The token's role |
| Passkey session | The dashboard's cookie, plus on every change an `Origin` from [`dashboard.origins`](configuration.md#dashboard) (with none set, the page's own origin from loopback) | admin            |

```sh
curl --unix-socket ~/.local/share/vespiary/run/vespiary.sock http://localhost/api/v1/status
curl -H "Authorization: Bearer $VESPIARY_TOKEN" https://vespiary.example.com/api/v1/queue
```

`vespiary tokens create --role <role> --label <label> [--ttl 30d]` makes a token, shown once
([cli.md](cli.md#local-and-remote)). Read routes accept `admin`, `orchestrator` and `observer`
tokens. A job's `agent` token reads only its own job (`GET /jobs/:id` and its output, log, result,
usage and samples, marked "R, own job" below). `node` tokens can use only the cluster routes. TCP
clients are limited to 600 requests a minute per address; the socket is not.

Errors look like `{ "error": { "code": "E_NOT_FOUND", "message": "..." } }` with the matching HTTP
status. Every change made by an admin is in the audit log (`GET /audit`).

## Routes

R: read roles. A: admin. O: orchestrator (and admin). Paths are under `/api/v1`, except the
dashboard at `/`, the MCP server at `POST /mcp` ([mcp.md](mcp.md)) and these three at the root:

- `GET /healthz`: liveness, no auth.
- `GET /readyz`: no auth. Answers 503 with `{ "ok": false, "error": "E_UNAVAILABLE" }` until the
  store answers; the daemon's log has the cause.
- `GET /metrics`: Prometheus. Needs a read token, except over the unix socket or straight from
  loopback: no [`listen.trustProxy`](configuration.md#bootstrap-config), no forwarding header and a
  loopback `Host`. Any process on the host can read it then, agents included. It holds counts and
  resource use, no secrets.

### Status and events

| Route                                         | Who  | What                                                                                  |
| --------------------------------------------- | ---- | ------------------------------------------------------------------------------------- |
| `GET /status`                                 | R    | Node (with the leader's lease epoch), leader, orchestrator, queue counts, usage today |
| `GET /events?since=<id>&types=job.,approval.` | R    | Server-sent events: replays after `since` (or `Last-Event-ID`), then streams          |
| `GET /events/recent?limit=&types=`            | R    | The newest events (exact types, default 20, at most 100), newest first                |
| `GET /board`, `PUT /board`                    | R, O | The orchestrator's status board                                                       |
| `GET /usage?by=&since=&until=`                | R    | Tokens and cost; `since` takes ms, ISO dates, `24h`, `7d` (default 30 days)           |
| `GET /audit`                                  | A    | The audit log                                                                         |

### Queue and jobs

| Route                                                                 | Who        | What                                                                                           |
| --------------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------- |
| `GET /queue?state=&project=`                                          | R          | The queue in order                                                                             |
| `POST /queue`                                                         | O          | Queue a job                                                                                    |
| `POST /queue/clear`                                                   | A          | Cancel every queued (or parked) job                                                            |
| `POST /jobs/:id/cancel`, `/park`, `/resume`, `/retry`                 | A          | Change a job's state                                                                           |
| `POST /jobs/:id/move` `{ "to": "up" \| "down" \| "top" \| "bottom" }` | A          | Reorder                                                                                        |
| `POST /jobs/:id/priority` `{ "priority": 10 }`                        | A          | Set the priority                                                                               |
| `GET /jobs?state=&project=&limit=&before=`                            | R          | Jobs in every state                                                                            |
| `GET /jobs/:id`                                                       | R, own job | One job                                                                                        |
| `GET /jobs/:id/output?tail=&follow=1`, `/log`                         | R, own job | Output or stderr; `follow` streams `chunk` and `end` events. Kept on the node that ran the job |
| `GET /jobs/:id/result`, `/usage`, `/samples`                          | R, own job | Result report (any node serves a succeeded job's, up to 64 KB), usage, CPU and memory          |

### Requests and approvals

| Route                                              | Who      | What                                                                                                                                                    |
| -------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /requests`, `GET /requests/:id`               | R        | Requests and their replies                                                                                                                              |
| `POST /requests`                                   | O, agent | Ask the orchestrator. At most 100 open per caller. From an agent: priority at most 0, filed under its token                                             |
| `POST /requests/:id/reply`, `/close`               | O        | Answer or close                                                                                                                                         |
| `GET /approvals`, `GET /approvals/:ref`            | R        | Approvals                                                                                                                                               |
| `POST /approvals?wait=<sec>`                       | O, agent | Request one; waits up to `wait` seconds (at most 3600) for the decision. An agent's is bound to its own job. Kind `queue.clear` is reserved and refused |
| `POST /approvals/:ref/approve`, `/deny`, `/cancel` | A        | Decide                                                                                                                                                  |

### Configuration

| Route                                                                                                              | Who  | What                                                                     |
| ------------------------------------------------------------------------------------------------------------------ | ---- | ------------------------------------------------------------------------ |
| `GET /settings`, `GET /settings/:section`                                                                          | R    | Settings; a section has an `ETag`; an unknown section is a 400           |
| `GET /settings/schema`                                                                                             | R    | JSON Schema for every section                                            |
| `PATCH /settings/:section`, `PUT /settings/:section`                                                               | A    | Change a section; send `If-Match` with the `ETag` to refuse lost updates |
| `PATCH /settings`                                                                                                  | A    | Several sections at once                                                 |
| `GET /secrets`, `POST /secrets`, `GET\|PUT\|DELETE /secrets/:id`                                                   | A    | Secrets; values go in, never out                                         |
| `GET /accounts[/:id]`, `POST /accounts`, `PATCH\|DELETE /accounts/:id`, `POST /accounts/:id/test`                  | R, A | Provider accounts                                                        |
| `GET /projects[/:id]`, `POST /projects`, `PATCH\|DELETE /projects/:id`                                             | R, A | Projects; on a standalone node a `path` project's folder must exist      |
| `GET /people[/:id]`, `POST /people`, `PATCH\|DELETE /people/:id`                                                   | R, A | People                                                                   |
| `POST /people/:id/identities`, `DELETE /people/:id/identities/:platform/:platformId`, `POST /people/:id/link-code` | A    | Identities and link codes                                                |
| `GET /tokens`, `POST /tokens`, `DELETE /tokens/:id`                                                                | A    | API tokens; `POST` returns the token once                                |
| `GET /nodes[/:id]`, `GET /nodes/:id/samples`                                                                       | R    | Nodes                                                                    |
| `POST /nodes/:id/drain`, `/undrain`, `DELETE /nodes/:id`                                                           | A    | Drain or forget a node                                                   |

### Modules

| Route                                                                                                                                                                                                           | Who      | What                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /orchestrator/status`                                                                                                                                                                                      | R        | The orchestrator's state                                                                                                                                                                  |
| `GET /orchestrator/pane`, `POST /orchestrator/nudge`, `/start`, `/stop`, `/restart`                                                                                                                             | A        | Its tmux pane, a nudge, start, stop, restart                                                                                                                                              |
| `GET /messaging/platforms`, `GET /messaging/channels[/:id]`, `GET /messaging/channels/:id/status`                                                                                                               | R        | Chat platforms and channels                                                                                                                                                               |
| `POST /messaging/channels`, `PATCH\|DELETE /messaging/channels/:id`                                                                                                                                             | A        | Add, change or remove a channel                                                                                                                                                           |
| `POST /messaging/channels/:id/test`, `/pair`, `/group`, `/connect`, `/disconnect`, `/logout`                                                                                                                    | A        | Run a channel                                                                                                                                                                             |
| `GET /messaging/channels/:id/qr`, `/groups`, `/members`                                                                                                                                                         | A        | Pairing, groups and members; `/qr?format=svg` returns the live WhatsApp QR as SVG in its `svg` field                                                                                      |
| `POST /messaging/notify`                                                                                                                                                                                        | O        | Send a message                                                                                                                                                                            |
| `GET /messaging/brief`, `POST /messaging/brief`                                                                                                                                                                 | R, A     | Preview the daily brief, or send it now                                                                                                                                                   |
| `GET /providers[/:id]`, `GET /accounts/:id/login`                                                                                                                                                               | R        | Providers: installed, version, logged in, capabilities; the command that logs a CLI-login account in                                                                                      |
| `GET /executor`                                                                                                                                                                                                 | R        | This node's executor: launcher, capacity, running jobs, and `ready` with `notReady` saying why it leases nothing                                                                          |
| `GET /janitor/report`, `POST /janitor/run`                                                                                                                                                                      | R, A     | Disk report and a janitor run                                                                                                                                                             |
| `GET /security/gate`, `POST /security/gate/check`, `GET /security/signer`                                                                                                                                       | R        | The gate's rules, a dry run, the signer's state                                                                                                                                           |
| `GET /security/gate/audit`                                                                                                                                                                                      | A        | The gate's log                                                                                                                                                                            |
| `POST /security/gate/audit`                                                                                                                                                                                     | O, agent | A gate hook reports a decision; the daemon appends it to the log with its own time and the token's job                                                                                    |
| `GET /metrics/overview`                                                                                                                                                                                         | R        | Host and job metrics for the dashboard                                                                                                                                                    |
| `GET /cluster/status`                                                                                                                                                                                           | R        | Nodes with health and the leader                                                                                                                                                          |
| `GET /cluster/info`                                                                                                                                                                                             | R, node  | This instance: name, version, node id, mode, whether it leads, and for a `node` token the node it is bound to                                                                             |
| `POST /cluster/join`, `/node`, `/lease`, `/heartbeat`, `/running`, `/complete`, `/fail`, `/usage`, `/samples`, `GET /cluster/leased`                                                                            | node     | Satellites only. `/lease` takes a `requestId` and answers a retry with the same lease; `/complete` takes the job's `resultText`; a `/usage` record with a `key` already stored is dropped |
| `GET /auth/state`, `POST /auth/setup/check`, `/invites/check`, `/login/...`, `/register/...`, `/logout`                                                                                                         | No auth  | The dashboard's sign-in, and a new passkey from a setup code, an invite or a session                                                                                                      |
| `POST /auth/setup-code`, `GET\|POST /auth/invites`, `DELETE /auth/invites/:id`, `GET /auth/passkeys`, `GET /auth/sessions`, `DELETE /auth/passkeys/:id`, `/auth/sessions/:id`, `POST /auth/sessions/revoke-all` | A        | A fresh setup code, invites, passkeys and sessions                                                                                                                                        |

`GET /api/v1/settings/schema` and each route's validation errors are the precise reference for
bodies; the CLI's `--json` output shows the response shapes.
