# REST API

Anything the dashboard or the CLI does, a script can do through the same API. It lives under
`/api/v1` on the daemon's port and on its unix socket. It speaks JSON and validates every body
against a schema.

## Authentication

| Via             | How                                           | Role             |
| --------------- | --------------------------------------------- | ---------------- |
| Unix socket     | Connect to `$VESPIARY_HOME/run/vespiary.sock` | admin            |
| Token           | `Authorization: Bearer vsp_...`               | The token's role |
| Passkey session | The dashboard's cookie                        | admin            |

```sh
curl --unix-socket ~/.local/share/vespiary/run/vespiary.sock http://localhost/api/v1/status
curl -H "Authorization: Bearer $VESPIARY_TOKEN" https://vespiary.example.com/api/v1/queue
```

Create a token with `vespiary tokens create --role <role> --label <label> [--ttl 30d]`. It is shown
once ([cli.md](cli.md#local-and-remote)).

A passkey session must also send an `Origin` from [`dashboard.origins`](configuration.md#dashboard)
on every change. With none set, changes are accepted only from loopback, with the page's own origin.

TCP clients are limited to 600 requests a minute per address. The socket has no limit.

Errors look like `{ "error": { "code": "E_NOT_FOUND", "message": "..." } }`, with the matching HTTP
status. Every change an admin makes goes to the audit log (`GET /audit`).

## Routes

Paths are under `/api/v1`. In the **Who** column, R means the read roles (`admin`, `operator`,
`orchestrator`, `observer`), O means `orchestrator` or `admin`, and A means `admin` only. An
`operator` token reads like an observer's here; its control goes through [MCP](mcp.md#roles).
"Own job" adds the job's own `agent` token, and `agent` means any job's `agent` token. A `node`
token can use only the cluster routes.

Outside `/api/v1` are the dashboard at `/`, the MCP server at `POST /mcp` ([mcp.md](mcp.md)), its
OAuth endpoints under `/oauth/` and `/.well-known/` ([mcp.md](mcp.md#oauth)), and:

- `GET /healthz`: liveness, no auth.
- `GET /readyz`: no auth. Answers 503 with `{ "ok": false, "error": "E_UNAVAILABLE" }` until the
  store answers. The daemon's log has the cause.
- `GET /metrics`: Prometheus, with a read token. Over the unix socket or straight from loopback it
  needs none: no [`listen.trustProxy`](configuration.md#bootstrap-config), no forwarding header and
  a loopback `Host`. Any process on the host, agents included, can read it then. It holds counts
  and resource use, no secrets.

### Status and events

| Route                                         | Who  | What                                                                                                                 |
| --------------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------- |
| `GET /status`                                 | R    | Node (with the leader's lease epoch), leader, `main` orchestrator, each orchestrator's state, queues, usage of today |
| `GET /events?since=<id>&types=job.,approval.` | R    | Server-sent events: replays after `since` (or `Last-Event-ID`), then streams                                         |
| `GET /events/recent?limit=&types=`            | R    | The newest events, newest first. Exact types, default 20, at most 100                                                |
| `GET /board`, `PUT /board`                    | R, O | The orchestrator's status board                                                                                      |
| `GET /usage?by=&since=&until=`                | R    | Tokens and cost. `since` and `until` take ms, an ISO date or a duration like `24h` (default: the last 30 days)       |
| `GET /usage/limits`                           | R    | The [usage windows](providers.md#usage-windows) last seen per account, and per provider for runs without one         |
| `GET /metrics/overview`                       | R    | Host and job metrics for the dashboard                                                                               |
| `GET /audit`                                  | A    | The audit log                                                                                                        |

`GET /status` also gives the orchestrator's `usageWindows`, those of the account it last ran with.

### Queue and jobs

| Route                                                                    | Who        | What                                                                                              |
| ------------------------------------------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------- |
| `GET /queue?state=&project=`                                             | R          | The queue: leased and running jobs, then queued ones in the order they will run, then parked ones |
| `POST /queue`                                                            | O          | Queue a job                                                                                       |
| `POST /queue/clear`                                                      | A          | Cancel every queued or parked job                                                                 |
| `POST /jobs/:id/cancel`, `/park`, `/resume`, `/retry`                    | A          | Change a job's state                                                                              |
| `POST /jobs/:id/move` `{ "to": "up" \| "down" \| "top" \| "bottom" }`    | A          | Reorder                                                                                           |
| `POST /jobs/:id/priority` `{ "priority": 10 }`                           | A          | Set the priority                                                                                  |
| `GET /jobs?state=&project=&limit=&before=&after=`                        | R          | Jobs in every state, newest first, a page at a time, with `total` and `offset` (see below)        |
| `POST /jobs/:id/rerun`                                                   | O          | Queue a finished job again as a new job; `metadata.rerunOf` names the original                    |
| `DELETE /jobs/:id`                                                       | A          | Delete a succeeded, failed or cancelled job from the history                                      |
| `POST /jobs/delete` `{ "ids" }` or `{ "all": true, "project", "state" }` | A          | Delete the finished jobs named, or every one that matches (see below)                             |
| `GET /jobs/:id`                                                          | R, own job | One job                                                                                           |
| `GET /jobs/:id/output?tail=&follow=1`, `/log`                            | R, own job | Output or stderr, kept on the node that ran the job. `follow` streams `chunk` and `end` events    |
| `GET /jobs/:id/result`, `/usage`, `/samples`                             | R, own job | Result report, usage, CPU and memory. Any node serves a succeeded job's result, up to 64 KB       |

`GET /jobs` pages by id: `before=<id>` gives the jobs older than that one, `after=<id>` the ones
newer. `total` is how many jobs match the filters and `offset` how many of those are newer than the
page, so a page shows jobs `offset + 1` to `offset + jobs.length`. Counting costs one extra query
per call, and a second one for a page asked for with `before` or `after`.

A rerun copies the project, title, prompt, kind, parent, provider, model, account, mode, base ref,
labels, node, priority and attempts of a succeeded, failed or cancelled job, but not its metadata.
It keeps a branch the original asked for, but not the `vespiary/<id>` (or `vespiary-<id>`) branch
the executor named after the original, so the new job starts fresh from the base ref on its own
branch. A parent deleted from the history since is dropped. Unlike `retry`, the original keeps its
state, output and result. The MCP tool `job_rerun` leaves the account pin out, as `queue_enqueue`
cannot set one. A rerun is queued like a new job: one the orchestrator asks for while a remote
runner's request is open is parked behind a `runner.job` approval
([runners.md](runners.md#jobs-that-follow-a-runners-request-need-approval)), and a job held for
such an approval that was never granted can be rerun only by an admin.

`POST /jobs/delete` takes `{ "ids": [...] }` (at most 1000) or
`{ "all": true, "project", "state" }`, where `all` must be there so an empty body cannot delete the
whole history, and `state` is one or more of `succeeded`, `failed` and `cancelled` (all three by
default). Queued, running and parked jobs are never deleted. The reply is `{ "deleted", "ids" }`,
with at most 1000 of the deleted ids. A deleted job's stored result and samples go with it; its
token usage stays in the usage totals, and its events and audit entries age out as usual. The
janitor of the node that ran it removes the job's folder and its idle, clean worktree on its next
full pass; a satellite, whose store does not know the job, only drops its logs after the retention.
References to a deleted job stay as they are: a review's `parentId` or a rerun's `metadata.rerunOf`
then names a job that is not found.

A job carries `pushError`: why the executor could not commit or push its branch, such as a push the
remote rejected, or `null`. Such a job can still be `succeeded`; its work then stays only on the
node that ran it.

### Requests and approvals

| Route                                              | Who      | What                                                                                                                                     |
| -------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /requests`, `GET /requests/:id`               | R        | Requests and their replies                                                                                                               |
| `POST /requests`                                   | O, agent | Ask the orchestrator. At most 100 open per caller. An agent's is filed under its token, with priority at most 0                          |
| `POST /requests/:id/reply`, `/close`               | O        | Answer or close                                                                                                                          |
| `GET /approvals`, `GET /approvals/:ref`            | R        | Approvals                                                                                                                                |
| `POST /approvals?wait=<sec>`                       | O, agent | Request one, waiting up to `wait` seconds (at most 3600) for the decision. An agent's is bound to its job. Kind `queue.clear` is refused |
| `POST /approvals/:ref/approve`, `/deny`, `/cancel` | A        | Decide                                                                                                                                   |

### Configuration

| Route                                                                                                              | Who  | What                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------ | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /settings`, `GET /settings/:section`                                                                          | R    | Settings. A section has an `ETag`. An unknown section is a 400                                                                                                                                                                                           |
| `GET /settings/schema`                                                                                             | R    | JSON Schema for every section                                                                                                                                                                                                                            |
| `PATCH /settings/:section`, `PUT /settings/:section`                                                               | A    | Change a section. Send `If-Match` with the `ETag` to refuse lost updates                                                                                                                                                                                 |
| `PATCH /settings`                                                                                                  | A    | Several sections at once                                                                                                                                                                                                                                 |
| `GET /secrets`, `POST /secrets`, `GET\|PUT\|DELETE /secrets/:id`                                                   | A    | Secrets: values go in, never out                                                                                                                                                                                                                         |
| `GET /providers[/:id]`, `GET /accounts/:id/login`                                                                  | R    | Providers: installed, version, logged in, capabilities. The login command and guided sign-in methods of an account                                                                                                                                       |
| `GET /providers/:id/models`                                                                                        | R    | A local runtime's models (Ollama, MLX), marking the configured one                                                                                                                                                                                       |
| `GET /accounts[/:id]`, `POST /accounts`, `PATCH\|DELETE /accounts/:id`, `POST /accounts/:id/test`                  | R, A | Provider accounts                                                                                                                                                                                                                                        |
| `POST /accounts/:id/login`                                                                                         | A    | Start a [guided sign-in](providers.md#signing-in-on-a-headless-server) (`{ method? }`) on this node, 201                                                                                                                                                 |
| `GET\|DELETE /login-sessions/:id`, `POST /login-sessions/:id/code`                                                 | A    | Follow, cancel or paste a code into a sign-in; only the token or session that started it                                                                                                                                                                 |
| `DELETE /accounts/:id/login`                                                                                       | A    | Cancel the account's running sign-in, whoever started it; 404 when none runs                                                                                                                                                                             |
| `GET /projects[/:id]`, `POST /projects`, `PATCH\|DELETE /projects/:id`                                             | R, A | Projects. On a standalone node, a `path` project's folder must exist                                                                                                                                                                                     |
| `GET /projects/:id/snapshot`, `POST /projects/:id/pull`                                                            | R, A | A [file project](cli.md#projects-from-file-remotes)'s last snapshot (`null` before the first) with what it left out, or pull a new one now on the node that answers. A file project's `sync` is replaced whole by `PATCH`, and it has no `defaultBranch` |
| `GET /sources/remotes[/:id]`, `POST /sources/remotes`, `PATCH\|DELETE /sources/remotes/:id`                        | R, A | SFTP, SCP and Samba remotes, with the projects using each. A key or password goes in, never out; one in use can't be deleted                                                                                                                             |
| `POST /sources/remotes/:id/scan`, `POST /sources/remotes/:id/pin`                                                  | A    | The SSH host keys the server offers, and pin one by `{ fingerprint }`; re-pinning is audited                                                                                                                                                             |
| `POST /sources/remotes/:id/test`, `GET /sources/remotes/:id/browse?path=`                                          | A    | List the remote's root with its credential (`{ ok, entries, error }`), or one folder under it                                                                                                                                                            |
| `GET /sources/writes?project=&state=&limit=`                                                                       | R    | Writes back to file remotes: `pending` (its approval), `applied`, `conflict` with the paths, `failed` with its error, `denied`. A conflict or failure also raises a `source.write_conflict` or `source.write_failed` alert                               |
| `GET /sources/git`, `GET /sources/git/:account/repos?search=&refresh=`, `GET /sources/git/:account/branches?repo=` | A    | The [Git accounts](cli.md#importing-from-git-accounts) a project can be imported from, the repositories each reaches (cached ten minutes) and a repository's branches                                                                                    |
| `POST /projects/import`                                                                                            | A    | Create a git project from an account's repository (`{ account, repo, name, branch?, profile?, tools?, pushBranches? }`) and map it to the account, 201                                                                                                   |
| `GET /people[/:id]`, `POST /people`, `PATCH\|DELETE /people/:id`                                                   | R, A | People: roles, `aliases`, `description`, `permissions` (`null` for the roles')                                                                                                                                                                           |
| `POST /people/:id/identities`, `DELETE /people/:id/identities/:platform/:platformId`, `POST /people/:id/link-code` | A    | Identities and link codes                                                                                                                                                                                                                                |
| `GET /tokens`, `POST /tokens`, `DELETE /tokens/:id`                                                                | A    | API tokens. `POST` returns the token once                                                                                                                                                                                                                |
| `GET /mcp/clients`, `DELETE /mcp/clients/:id`                                                                      | A    | MCP clients that signed in with OAuth, and removing one with every token it holds                                                                                                                                                                        |

A provider's `detected.authenticated` is true when the CLI's default home or any enabled account
works on the node that answers. `login` says which (`via`, `account`) and whether that node needs a
login at all (`needed`: the provider is enabled, and the node runs that provider's jobs, a Mac only
local models', or, unless it is a satellite, runs the provider as orchestrator), and `node` names
the node, since logins are per node.
`?refresh=1` probes each login account's home again; from a non-admin it reuses a result less than
30 seconds old.

### Orchestrator and chat

| Route                                                                                             | Who  | What                                                                                                                               |
| ------------------------------------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `GET /orchestrator/status`                                                                        | R    | The state of the orchestrator `main`                                                                                               |
| `GET /orchestrator/pane`, `POST /orchestrator/nudge`, `/start`, `/stop`, `/restart`               | A    | Its tmux pane, a nudge, start, stop, restart                                                                                       |
| `GET /orchestrators`, `GET /orchestrators/:id/status`                                             | R    | Every orchestrator with its state, claims and usage today, and the routing; one orchestrator's state. `/orchestrator/*` is `main`  |
| `POST /orchestrators`, `PATCH\|DELETE /orchestrators/:id`                                         | A    | Add, change or remove an orchestrator ([several orchestrators](architecture.md#several-orchestrators)); `main` can only be changed |
| `GET /orchestrators/:id/pane`, `POST /orchestrators/:id/nudge`, `/start`, `/stop`, `/restart`     | A    | The same controls for one orchestrator                                                                                             |
| `GET /messaging/platforms`, `GET /messaging/channels[/:id]`, `GET /messaging/channels/:id/status` | R    | Chat platforms and channels                                                                                                        |
| `POST /messaging/channels`, `PATCH\|DELETE /messaging/channels/:id`                               | A    | Add, change or remove a channel                                                                                                    |
| `POST /messaging/channels/:id/test`, `/pair`, `/group`, `/connect`, `/disconnect`, `/logout`      | A    | Run a channel                                                                                                                      |
| `GET /messaging/channels/:id/qr`, `/groups`, `/members`                                           | A    | Pairing, groups and members. `/qr?format=svg` returns the live WhatsApp QR in its `svg` field                                      |
| `POST /messaging/notify`                                                                          | O    | Send a message                                                                                                                     |
| `GET /messaging/brief`, `POST /messaging/brief`                                                   | R, A | Preview the daily brief, or send it now                                                                                            |

### Integrations

| Route                              | Who | What                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------- | --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /integrations?group=`         | R   | Every [integration](cli.md#integrations) (`agent`, `git`, `file`, `ci`, `chat`): `{ id, ref, group, kind, name, status, detail, usedBy, users, checkedAt, signIn, removable }`. Runner pools (`ci`) and pool users only for admins                                                                                                 |
| `GET /integrations/kinds`          | R   | Every kind, with its group and the command that adds one                                                                                                                                                                                                                                                                           |
| `GET /integrations/:id`            | R   | One integration, by `<group>:<id>`, `<group>:<name>` or `<group>:<kind>/<name>`. A name that fits several is a 409 whose `details` are `{ code: 'INTEGRATION_AMBIGUOUS', ids }`, here and on the routes below                                                                                                                      |
| `POST /integrations/:id/test`      | A   | Run the group's own test and keep its outcome: `{ ok, detail, at, integration }`. A chat channel's test on a node that does not lead is a 503 and is not kept                                                                                                                                                                      |
| `DELETE /integrations/:id?force=1` | A   | Remove it through its group's service: `{ id, detached }`, audited under the group's own action (`account.delete`, `git.account.delete`, …). In use, a 409 whose `details` are `{ code: 'INTEGRATION_IN_USE', users }`; `force` detaches the users that can be detached first. A local model runtime (`removable: false`) is a 400 |

Adding, changing and signing an integration in stay on each group's routes below.

### Git

| Route                                                                     | Who   | What                                                                                                            |
| ------------------------------------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------- |
| `GET /git`                                                                | R     | Accounts, profiles, and the account and profile each project resolves to (`mapping`, `host-default`, `default`) |
| `GET /git/accounts`, `GET /git/profiles`, `GET /git/mappings`             | R     | The same, one list at a time. Never a secret: public keys, fingerprints, expiry and the last check              |
| `POST /git/accounts`, `PATCH\|DELETE /git/accounts/:id`                   | A     | Add (`secret`, or `generate: true` for an SSH key), change or remove an account                                 |
| `POST /git/accounts/:id/test`                                             | A     | Ask the host who the credential is, its scopes and expiry, and push access per repository                       |
| `POST /git/device`, `POST /git/device/:id/poll`, `DELETE /git/device/:id` | A     | The OAuth device flow: start (answers the code and link), poll once, cancel. Only its starter reads it          |
| `POST /git/profiles`, `PATCH\|DELETE /git/profiles/:id`                   | A     | Add (`generate: true` or `privateKey`), change or remove a profile                                              |
| `POST /git/profiles/:id/check`                                            | A     | Whether the host lists the profile's key on its account                                                         |
| `PUT\|DELETE /git/mappings/:project`                                      | A     | A project's `account`, `profile` and `tools` (gh/glab in jobs), or back to the defaults                         |
| `GET /git/doctor`                                                         | R     | The git checks `vespiary doctor` shows, from stored results                                                     |
| `POST /git/sign`                                                          | agent | Signs a commit or tag (`format`: `ssh` or `openpgp`, base64 `data`) with the key of the job's profile           |
| `POST /cluster/git/grant`, `/cluster/git/release`                         | node  | A satellite's git grant for a job it holds, and the revocation of tokens minted for it                          |

### Nodes, security and sign-in

| Route                                                                                                                                                                                                                                                     | Who      | What                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------- |
| `GET /nodes[/:id]`, `GET /nodes/:id/samples`, `GET /cluster/status`                                                                                                                                                                                       | R        | Nodes, their health and the leader                                                                      |
| `POST /nodes/:id/drain`, `/undrain`, `DELETE /nodes/:id`                                                                                                                                                                                                  | A        | Drain or forget a node; undrain is `409` while an [update](updates.md) is pending                       |
| `PATCH /nodes/:id/capabilities`                                                                                                                                                                                                                           | A        | Switch a node's capabilities on or off: `{ "enable": ["files"], "disable": ["agents"] }`                |
| `GET /nodes/:id/live`                                                                                                                                                                                                                                     | R        | Ask a node how it is: health and status, a satellite over its tunnel                                    |
| `GET /nodes/files`, `GET /nodes/:id/files`                                                                                                                                                                                                                | A        | Nodes that share files with their roots and policy, or one node's                                       |
| `GET /nodes/:id/files/ls?root&path&depth`, `GET /nodes/:id/files/stat?root&path&hash`                                                                                                                                                                     | A        | List a folder or describe an entry in a node's shared root                                              |
| `GET /nodes/:id/files/content?root&path`                                                                                                                                                                                                                  | A        | Fetch a file from a node through the primary; the answer is the bytes, with `x-vespiary-sha256`         |
| `PUT /nodes/:id/files/content?root&name`                                                                                                                                                                                                                  | A        | Drop the `application/octet-stream` body (up to 256 MiB) into an inbox root as a new file               |
| `PATCH /nodes/:id/files/policy`                                                                                                                                                                                                                           | A        | Narrow what the primary does with a node's roots: `outboxFetch`, `readFetch`, `writes`, `disabledRoots` |
| `GET /executor`                                                                                                                                                                                                                                           | R        | This node's executor: launcher, capacity, running jobs, and `ready` (`notReady` says why not)           |
| `GET /janitor/report`, `POST /janitor/run`                                                                                                                                                                                                                | R, A     | Disk report and a janitor run                                                                           |
| `GET /updates`, `POST /updates/check`, `/updates/apply`, `DELETE /updates/requests/:node`                                                                                                                                                                 | R, A     | Versions per node, checks and agent CLI updates ([updates.md](updates.md))                              |
| `GET\|POST /runners`, `GET\|PATCH\|DELETE /runners/:pool`, `PUT /runners/:pool/secret`, `POST /runners/:pool/start\|stop\|restart\|drain`, `GET /runners/:pool/logs`, `GET /runners/doctor`, `POST /runners/:pool/pair`, `GET\|POST /runners/:pool/login` | A        | [Remote runners](runners.md#api)                                                                        |
| `GET /cluster/info`                                                                                                                                                                                                                                       | R, node  | This instance: name, version, node id, mode, whether it leads, and a `node` token's node                |
| `POST /cluster/join`, `/node`, `/lease`, `/heartbeat`, `/running`, `/complete`, `/fail`, `/usage`, `/samples`, `/updates`, `GET /cluster/leased`                                                                                                          | node     | The [satellite](cluster.md#satellites) protocol                                                         |
| `GET /cluster/tunnel` (WebSocket upgrade)                                                                                                                                                                                                                 | node     | A satellite's [tunnel](cluster.md#the-tunnel); `/cluster/status` shows each one                         |
| `GET /security/gate`, `POST /security/gate/check`, `GET /security/signer`                                                                                                                                                                                 | R        | The gate's rules, a dry run, the signer's state                                                         |
| `GET /security/gate/audit`                                                                                                                                                                                                                                | A        | The gate's log                                                                                          |
| `POST /security/gate/audit`                                                                                                                                                                                                                               | O, agent | A gate hook reports a decision. The daemon logs it with its own time and the token's job                |
| `GET /auth/state`, `POST /auth/setup/check`, `/invites/check`, `/login/...`, `/register/...`, `/logout`                                                                                                                                                   | No auth  | Sign in, or add a passkey from a setup code, an invite or a session                                     |
| `POST /auth/setup-code`, `GET\|POST /auth/invites`, `DELETE /auth/invites/:id`, `GET /auth/passkeys`, `GET /auth/sessions`, `DELETE /auth/passkeys/:id`, `/auth/sessions/:id`, `POST /auth/sessions/revoke-all`                                           | A        | A fresh setup code, invites, passkeys and sessions                                                      |

For exact request bodies, see `GET /api/v1/settings/schema` and each route's validation errors. The
CLI's `--json` output shows the response shapes.
