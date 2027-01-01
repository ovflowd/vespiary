# REST API

Anything the dashboard or the CLI does, a script can do through the same API. This page says how
to reach it, sign in and follow its conventions, and lists every route; the
[API reference](#the-reference) has each route's parameters, body, statuses and content types.

## Merge queue

`GET /api/v1/merge-queue` returns the active `landingLock` with its `owner` and
`started`, `heartbeat` and `until` timestamps in epoch milliseconds. Each entry has
a `status`, a `queuedBehind` count and `unchanged`, which is true if a retry can only repeat the
last failure. During parallel preparation, `stackedOn` identifies the previous job. A `direct`
candidate keeps the reviewed SHA. A queue that paused itself because the base fails has a
`pauseReason`. `refused` lists approved jobs that the queue did not take, each with its `id`,
`title`, `reason` and the time in `at`. Optional `history` records preparation details. `overlap`
counts the `files` of a change and how many the target already holds (`contained`). `failedAt` and
`leftAt` say when an entry failed or left. `batchWith` lists the other members of a batch, and
`gate` holds the attempts, jobs and last result of a check repair. See
[merge queue](merge-queue.md).

## Notifications

`GET /api/v1/notifications?limit=100&cursor=0` returns `items`, the unread action `count`,
the number `critical` and the next offset in `next` (null at the end). Pages reflect current
state and may shift when a condition changes. Restart at zero on source events.
Use `vespiary notifications` or MCP `list_notifications` for the same read.

POST to the same path with `{"action":"1h","key":"…"}` to snooze one item. Other
operations are `1d`, `read`, `unread`, `dismiss` and `readAll` (omit the key). Use `mute` or
`unmute` with a `kind` instead of a key. The feed groups repeated alerts and the failed reruns
of a job, and returns their `occurrences` and the overall `unread` count. A job item has the
job's `state`, and its `detail` is the recorded error once it failed. Filter with `kind`,
`severity`, `query`, `actions=1` or `unread=1`. To opt into private chat delivery, send for example
`{"action":"delivery","channels":["web"],"kinds":["approval"],"start":22,"end":7}`.
The `start` and `end` hours are UTC. Optional `startMinute` and `endMinute` default to zero.
Equal times disable quiet hours. Use `onlyCritical` for an array of categories that should
deliver only critical messages and `allowCritical: true` to let them through quiet hours.
Use `{"action":"test","channel":"web"}` to queue a test on a connected private channel.
The personal `notification.read` event tells clients to refresh their counts and lists.
Delivery uses the signed-in person. Token and socket inboxes have separate state.
Decisions still go through the ordinary approval routes.

## The reference

The reference is generated from the code: every route the daemon registers, with the zod schemas
it checks requests against and the roles that may call it. A test fails when a route has no entry
or the committed document is out of date. It does not describe the answers' JSON: the CLI's
`--json` output shows the response shapes.

- **On your daemon**, open `/api/docs`, such as `http://127.0.0.1:7700/api/docs`, in a browser that
  is signed in to the dashboard; without a session it sends you to sign in. Any read role can
  fetch the OpenAPI document itself at `/api/docs/openapi.json`. It always matches the version
  that serves it, and names that daemon as its server.
- **In the repository**, [`docs/api/openapi.json`](api/openapi.json) is the same OpenAPI 3.1
  document for the code on `main`, with a daemon on the default listen address as its server. Code
  generators and API clients take it as it is.

The [MCP server](mcp.md) at `/mcp` has its own reference: its tools are listed there.

## Destructive operations

Use the resolved project or person ID for `DELETE /projects/:id`, `DELETE /people/:id` and
`DELETE /people/:id/identities/:platform/:platformId`, and both IDs for
`DELETE /people/:id/git/:item`. The optional `project` field of
`POST /queue/clear` and `POST /jobs/delete` also requires an ID. These routes no longer
accept names. Git account, profile and mapping deletion also require the account, profile
and project ID respectively, as does `POST /git/profiles/:id/check` for the profile.
Look up the resource first and keep its ID through confirmation.

To confirm a bulk operation, send its body with `"preview": true`. The response contains
`count` and `expected` and leaves the jobs untouched. Repeat the same request without
`preview`, including the returned `expected` digest. If the matching job IDs changed, the
operation fails with HTTP 409 (`E_CONFLICT`). Preview again before asking for confirmation.

## Authentication

| Via             | How                                           | Role                                                          |
| --------------- | --------------------------------------------- | ------------------------------------------------------------- |
| Unix socket     | Connect to `$VESPIARY_HOME/run/vespiary.sock` | admin                                                         |
| Token           | `Authorization: Bearer vsp_...`               | What its list allows of what its person may, or its role      |
| Passkey session | The dashboard's cookie and its page's key     | admin for an owner's passkey, else observer and their actions |

```sh
curl --unix-socket ~/.local/share/vespiary/run/vespiary.sock http://localhost/api/v1/status
curl -H "Authorization: Bearer $VESPIARY_TOKEN" https://vespiary.example.com/api/v1/queue
```

Everybody makes [tokens](security.md#tokens) for themselves on the dashboard, under
**Profile → API tokens**. On the server, `vespiary tokens create --for <name> --access <switches>`
makes one ([cli.md](cli.md#local-and-remote)). A token with [switches](security.md#switches) is
refused, 403, on any route none of its switches opens. It is shown once. An MCP client can also get one by
signing in with [OAuth](mcp.md#oauth), and that token works on `/mcp` only.

A passkey session is two things a signed-in browser holds: the cookie, and in the `x-vespiary-key`
header the key the dashboard stores as `vespiary.key`. Answers that set the cookie carry it. The
cookie alone signs nothing in ([why](security.md#the-dashboard)).

A passkey session must also send an `Origin` from [`dashboard.origins`](configuration.md#dashboard)
on every change. With none set, changes are accepted only from loopback, with the page's own origin.

### Roles

Each route says who may call it. In the [routes](#routes) below, **read** means the read roles:
`admin`, `operator`, `orchestrator` and `observer`. An admin may call every route but the cluster
protocol's, but a full-power token, a person's with `owner` in its list, not every
[sensitive action](#sensitive-actions), and nothing that
[changes people or sign-ins](security.md#what-no-token-changes).

A passkey session acts as its person ([security.md](security.md#the-dashboard)): an owner's as
`admin`, anyone else's as `observer`, which also calls the routes marked **may queue**,
**may approve** or **may request** when the person's roles, groups or own permissions give that
action, in their projects only. A token of theirs may as well, when its list has the action too.
Refused, a caller gets 403; without a session or a token, a route answers 401.
`GET /auth/state` returns what the signed-in person may do as `user.rights`.

| Role           | Who holds it                                            | What it may do                                                                                      |
| -------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `admin`        | The unix socket, an owner's passkey, a full-power token | Everything but the cluster protocol; a token not every [sensitive action](#sensitive-actions)       |
| `orchestrator` | The orchestrator agents                                 | Read, queue and rerun jobs, answer requests, ask for approvals, write the board, send chat messages |
| `operator`     | A person's own [MCP client](mcp.md#roles)               | Read; its control of the day-to-day work goes through MCP                                           |
| `observer`     | Dashboards and scripts that only look                   | Read                                                                                                |
| `agent`        | One job, for as long as it runs                         | Read its own job, ask requests and approvals, report gate decisions, sign commits on satellites     |
| `node`         | A [satellite](cluster.md#satellites)                    | The cluster protocol only                                                                           |
| `runner`       | A [remote runner](runners.md) session                   | The MCP server only                                                                                 |

### Sensitive actions

[Some actions](security.md#sensitive-actions) need more than being signed in. A passkey session gets
`E_CONFIRM` (403) for them unless its passkey confirmation still counts: the
[confirmation window](security.md#sensitive-actions), ten minutes unless an owner set
`dashboard.confirmationMinutes`. No token may change it, and changing it takes a confirmation of the
last ten minutes, whatever the window is. The message says what would happen, and nothing has
happened yet; `error.details.minutes` is the window. Confirm with `POST /auth/login/options` and
`POST /auth/login/verify`, both with `"confirm": true`, then send the request again with the new
session cookie of that answer. The old one stops working. It must be a passkey of the same person.

No token [changes people or sign-ins](security.md#what-no-token-changes): the routes for people,
groups, chat identities, invites and passkeys, and the settings that decide who can sign in, answer
it 403.

A token can't confirm. A person's with `owner` in its list may change commands
and protections, start updates and download backups. A person's own token may also approve a system
upgrade, with `approve` for the whole server, and an owner's with `owner` in its list a new MCP
server or an unsigned skill. For anything else on the
list a token gets `E_FORBIDDEN`, with where to do it on the dashboard. The unix socket is never
asked.

A landing is among them, with a narrower rule: a passkey session of somebody who may approve
landings there approves one, or a person's own token where
[the rules allow it](merge-queue.md#approve-with-your-api-token). One confirmation covers every
landing for the confirmation window, and an older session gets `E_CONFIRM`. Any other caller, the unix socket
included, gets `E_FORBIDDEN`.

## Conventions

**Errors** look like `{ "error": { "code": "E_NOT_FOUND", "message": "..." } }`, with the HTTP
status of the code: `E_INVALID` 400, `E_UNAUTHENTICATED` 401, `E_FORBIDDEN` and `E_CONFIRM` 403,
`E_NOT_FOUND` 404, `E_CONFLICT` 409, `E_RATE_LIMITED` 429, `E_INTERNAL` 500 and `E_UNAVAILABLE` 503,
which says in `Retry-After` when to ask again. A body or query that fails its schema is an
`E_INVALID` with the issues in `details`.

**Limits.** TCP clients may make 600 requests a minute per address. A person, or a token of no
person, may also have 32 requests under way at once, over REST and MCP together, where an answer not
read yet and work still going on count, and 32 event streams open besides them. One more of either
gets `E_RATE_LIMITED` with `Retry-After`. Nodes are left out, chat uploads have a cap of their own on
waiting files, and the socket has none of these limits. A JSON body may be up to 1 MiB.

**Events.** `GET /api/v1/events` is a server-sent event stream: it replays the stored events after
`since` (or the `Last-Event-ID` a reconnecting client sends), then streams new ones. Events carry
ids, never secrets, so a client reads what changed through the routes.

**Paging.** Lists that grow without end take `limit` and a cursor: `before=<id>` for older items,
and for jobs `after=<id>` for newer ones, with `total` and `offset` in the answer.

**Slim lists.** `GET /jobs`, `/queue` and `/approvals` take `view=summary`, which leaves out what a
list does not show: prompts, results, review rounds and most metadata of jobs, and the long parts of
an approval's `detail`, which `omitted` then names. Read one item for the rest. Without `view` the
answer is complete.

**Unchanged lists.** Those three and `GET /notifications` answer with a weak `ETag` (`W/"..."`).
Send it as `If-None-Match`, and an answer that would be the same is an empty 304.

**Compression.** Text answers over 1 KB are compressed with brotli or gzip when `Accept-Encoding`
allows it. Event streams are not, nor routes that can carry a credential, nor what a page of another
site asks for ([security.md](security.md)).

**Lost updates.** A settings section answers with an `ETag`. Send it back as `If-Match` with a
change, and a change someone else made in between is refused with a 409 instead of overwritten.

**Audit.** Every change an admin makes goes to the audit log (`GET /api/v1/audit`).

## Examples

A test runs over these examples: each route must exist and each body must pass its schema.

Queue a job:

```sh
curl -H "Authorization: Bearer $VESPIARY_TOKEN" -H 'content-type: application/json' \
  -d '{ "project": "web", "title": "Fix the login redirect", "prompt": "The login page sends signed-in users back to itself. Find out why and fix it.", "priority": 10 }' \
  https://vespiary.example.com/api/v1/queue
```

Follow the jobs as they change, then read one job's output:

```sh
curl -N -H "Authorization: Bearer $VESPIARY_TOKEN" 'https://vespiary.example.com/api/v1/events?types=job.'
curl -H "Authorization: Bearer $VESPIARY_TOKEN" 'https://vespiary.example.com/api/v1/jobs/j_0123456789/output?tail=50'
```

Change a setting only if nobody changed it since you read it:

```sh
curl -si -H "Authorization: Bearer $VESPIARY_TOKEN" https://vespiary.example.com/api/v1/settings/swarm | grep -i '^etag'
curl -X PATCH -H "Authorization: Bearer $VESPIARY_TOKEN" -H 'content-type: application/json' -H 'If-Match: "3"' \
  -d '{ "maxConcurrentJobs": 4 }' \
  https://vespiary.example.com/api/v1/settings/swarm
```

Ask for an approval from a job and wait up to five minutes for the answer:

```sh
curl -H "Authorization: Bearer $VESPIARY_AGENT_TOKEN" -H 'content-type: application/json' \
  -d '{ "kind": "deploy", "summary": "Deploy the fix to staging: the tests pass on the branch" }' \
  'https://vespiary.example.com/api/v1/approvals?wait=300'
```

## Routes

Paths are under `/api/v1` unless they start elsewhere. Outside `/api/v1` are the dashboard at `/`,
this reference at `/api/docs`, the [MCP server](mcp.md) at `/mcp`, its [OAuth](mcp.md#oauth)
endpoints under `/oauth/` and `/.well-known/`, the health checks and the Prometheus metrics. A
satellite's [tunnel](cluster.md#the-tunnel) is a WebSocket upgrade of `GET /api/v1/cluster/tunnel`,
outside the reference. `GET /api/v1/live` is the dashboard's own
[live socket](security.md#the-dashboards-live-socket): it takes no token and changes without notice,
so scripts follow the event streams instead.

<!-- routes:start (node --run docs:api writes this part) -->

### Status

The instance at a glance, the orchestrator board, usage, the audit log and backups.

| Route                                   | Who           | What                                                                      |
| --------------------------------------- | ------------- | ------------------------------------------------------------------------- |
| `GET /notifications/push`               | any session   | List your browsers and the public Web Push key                            |
| `POST /notifications/push`              | any session   | Turn on notifications for this browser with a recent passkey confirmation |
| `POST /notifications/push/check`        | any session   | Check whether this subscription is yours and link it to this session      |
| `POST /notifications/push/:id/test`     | any session   | Send a test notification to your browser                                  |
| `DELETE /notifications/push/:id`        | any session   | Stop notifications for your browser                                       |
| `GET /capacity`                         | read          | Show node memory pools and admission decisions                            |
| `POST /capacity/reset`                  | admin         | Reset learned peak memory estimates                                       |
| `POST /memories`                        | read, agent   | Search, export, import or manage memories                                 |
| `GET /notifications`                    | read          | List personal notifications and action counts                             |
| `POST /notifications`                   | read          | Manage personal notifications and test delivery                           |
| `GET /status`                           | read          | Show the instance at a glance                                             |
| `GET /board`                            | read          | Read the status board and each orchestrator's section                     |
| `PUT /board`                            | orchestrator  | Replace the board's text                                                  |
| `GET /usage`                            | read          | Report tokens and cost                                                    |
| `GET /usage/limits`                     | read          | List the usage windows last seen                                          |
| `GET /audit`                            | admin         | Read the audit log                                                        |
| `GET /audit/stream`                     | admin         | Follow the audit log                                                      |
| `GET /logs`                             | read          | Read the log                                                              |
| `GET /backup`                           | admin         | Download a new backup of this node's store                                |
| `GET /backups`                          | admin         | List the backups kept on the server                                       |
| `GET /backups/status`                   | admin         | Read the last backup, the key and the last restore                        |
| `POST /backups`                         | admin         | Make a backup now and keep it on the server                               |
| `GET /backups/:id/file`                 | admin         | Download a kept backup                                                    |
| `POST /backups/upload`                  | owner session | Upload a backup, verified whole before it is kept                         |
| `POST /backups/key/show`                | admin         | Read the backup key, to save it                                           |
| `POST /backups/key/change`              | admin         | Make a new backup key                                                     |
| `POST /backups/:id/restore/credentials` | owner session | Which credentials of an upload a restore could keep                       |
| `POST /backups/:id/restore`             | owner session | Restart Vespiary and restore a kept backup                                |

### Events

Every state change, as a server-sent event stream that replays from an id.

| Route                  | Who         | What                             |
| ---------------------- | ----------- | -------------------------------- |
| `GET /events`          | read        | Follow the events                |
| `POST /alerts/dismiss` | admin       | Dismiss alerts for everyone      |
| `GET /live`            | any session | Open the dashboard's live socket |
| `GET /events/recent`   | read        | List the newest events           |

### Queue

The queue in the order it runs, and the controls that queue, move, park and cancel jobs.

| Route                      | Who                     | What                                                                |
| -------------------------- | ----------------------- | ------------------------------------------------------------------- |
| `GET /queue`               | read                    | List the queue                                                      |
| `POST /queue`              | orchestrator, may queue | Queue a job                                                         |
| `POST /queue/clear`        | admin                   | Cancel every queued or parked job                                   |
| `POST /jobs/:id/cancel`    | may queue               | Cancel a job                                                        |
| `POST /jobs/:id/park`      | may queue               | Park a job                                                          |
| `POST /jobs/:id/resume`    | may queue               | Resume a parked or cancelled job (deprecated, use run-again)        |
| `POST /jobs/:id/retry`     | may queue               | Retry a job (deprecated, use run-again)                             |
| `POST /jobs/:id/run-again` | orchestrator, may queue | Run again                                                           |
| `POST /jobs/:id/rerun`     | orchestrator, may queue | Queue a finished job again as a new job (deprecated, use run-again) |
| `POST /jobs/:id/move`      | may queue               | Move a job up or down the queue                                     |
| `POST /jobs/:id/model`     | may queue               | Set a job's model                                                   |
| `PATCH /jobs/:id/model`    | may queue               | Change fields of a queued job's target                              |
| `POST /jobs/:id/node`      | admin                   | Choose the node of a waiting job                                    |
| `POST /jobs/:id/priority`  | may queue               | Set a job's priority                                                |

### Jobs

Jobs in every state: details, output and logs, results, usage, samples, and deleting finished ones.

| Route                           | Who           | What                                                            |
| ------------------------------- | ------------- | --------------------------------------------------------------- |
| `GET /jobs/:id/comments`        | read          | List job comments                                               |
| `POST /jobs/:id/comments`       | may request   | Post a job comment                                              |
| `POST /jobs/:id/stack`          | admin         | Detach or reattach a job and its descendants in the stack view  |
| `POST /jobs/:id/review-loop`    | admin         | Pause, resume, cancel or dismiss a review loop                  |
| `POST /review/loops/dismiss`    | admin         | Dismiss selected waiting review loops                           |
| `POST /jobs/:id/stop-autopilot` | admin         | Stop review autopilot for a job                                 |
| `POST /jobs/:id/recover-push`   | owner session | Authorize a legacy push to a named Git repository               |
| `GET /merge-queue`              | admin         | List merge queues and standing approvals                        |
| `POST /merge-queue`             | admin         | Manage reviewed work and landing grants                         |
| `GET /jobs`                     | read          | List jobs in every state                                        |
| `GET /tasks`                    | read          | List the issues jobs work on                                    |
| `GET /jobs/:id`                 | read, agent   | Read a job                                                      |
| `GET /jobs/:id/output`          | read, agent   | Read a job's output                                             |
| `GET /jobs/:id/log`             | read, agent   | Read a job's stderr log                                         |
| `GET /jobs/:id/setup`           | read, agent   | Read a job's setup log                                          |
| `GET /jobs/:id/result`          | read, agent   | Read a job's result report                                      |
| `GET /jobs/:id/changes`         | read          | List the commits and files a job changed                        |
| `GET /jobs/:id/diff`            | read          | Read the diff of one file a job changed                         |
| `GET /jobs/:id/usage`           | read, agent   | Report a job's token usage                                      |
| `GET /jobs/:id/samples`         | read, agent   | Read a job's CPU and memory samples                             |
| `POST /jobs/:id/push`           | admin         | Push a finished job's branch                                    |
| `DELETE /jobs/:id`              | admin         | Delete a finished job from the history                          |
| `POST /jobs/delete`             | admin         | Delete finished jobs from the history                           |
| `POST /followups/job`           | admin         | Queue one job for open review follow-ups in one project         |
| `POST /followups/clean-up`      | admin         | Queue one job that checks and fixes up to 20 related follow-ups |
| `GET /followups`                | read          | List registered review follow-ups                               |
| `GET /followups/:id`            | read          | Read one review follow-up                                       |
| `POST /followups/:id/dismiss`   | admin         | Dismiss a review follow-up                                      |
| `POST /followups/:id/export`    | admin         | Export a review follow-up to Markdown or the connected git host |
| `GET /review/metrics`           | read          | Read work item progress and convergence metrics                 |

### Tasks

Work somebody wrote down: a list per project, in order, that a person starts one task at a time.

| Route                                       | Who         | What                                        |
| ------------------------------------------- | ----------- | ------------------------------------------- |
| `GET /tasks/planned`                        | read        | List the tasks written down                 |
| `GET /tasks/planned/:id`                    | read        | Read one task                               |
| `POST /tasks/planned`                       | may request | Write a task down                           |
| `PATCH /tasks/planned/:id`                  | may request | Change a task, or close or reopen it        |
| `POST /tasks/planned/:id/move`              | admin       | Move a task in its project’s list           |
| `GET /tasks/planned/:id/issue`              | admin       | Preview an issue from a task                |
| `POST /tasks/planned/:id/issue`             | admin       | Make an issue from a task                   |
| `GET /tasks/planned/:id/start`              | admin       | Read what Start would queue                 |
| `POST /tasks/planned/:id/start`             | admin       | Start a task                                |
| `GET /tasks/planned/:id/jobs`               | admin       | List the jobs that can be linked to a task  |
| `POST /tasks/planned/:id/jobs`              | admin       | Link a job to a task                        |
| `DELETE /tasks/planned/:id/jobs/:jobId`     | admin       | Unlink a job from a task                    |
| `GET /tasks/planned/issues`                 | may request | List the open issues of a project           |
| `POST /tasks/planned/issues`                | may request | Add an open issue as a task                 |
| `GET /tasks/boards`                         | read        | List the boards of tasks                    |
| `POST /tasks/boards`                        | may request | Make a board                                |
| `GET /tasks/boards/:id`                     | read        | Read one board                              |
| `PATCH /tasks/boards/:id`                   | may request | Change a board                              |
| `DELETE /tasks/boards/:id`                  | may request | Delete a board                              |
| `GET /tasks/boards/:id/tasks`               | read        | List the tasks of a board                   |
| `GET /tasks/boards/:id/candidates`          | may request | List the tasks that can be added to a board |
| `POST /tasks/boards/:id/tasks`              | may request | Add a task to a board                       |
| `DELETE /tasks/boards/:id/tasks/:taskId`    | may request | Take a task off a board                     |
| `POST /tasks/boards/:id/tasks/:taskId/move` | may request | Put a card in a column                      |
| `GET /tasks/goals`                          | read        | List the goals                              |
| `GET /tasks/goals/:id`                      | read        | Read one goal with its tasks                |
| `POST /tasks/goals`                         | may request | Write a goal down                           |
| `PATCH /tasks/goals/:id`                    | may request | Change the words of a goal                  |
| `DELETE /tasks/goals/:id`                   | may request | Delete a goal                               |
| `GET /tasks/goals/:id/start`                | admin       | Read what starting a goal agrees to         |
| `POST /tasks/goals/:id/start`               | admin       | Start or resume a goal                      |
| `POST /tasks/goals/:id/pause`               | admin       | Pause a goal                                |

### Requests

Requests for the orchestrator, from people, agents and remote runners, with their replies.

| Route                           | Who                              | What                                   |
| ------------------------------- | -------------------------------- | -------------------------------------- |
| `POST /requests/close-obsolete` | orchestrator                     | Close open requests from finished jobs |
| `GET /requests`                 | read                             | List requests                          |
| `GET /requests/:id`             | read                             | Read a request and its replies         |
| `POST /requests`                | orchestrator, agent, may request | Ask the orchestrator                   |
| `POST /requests/:id/reply`      | orchestrator                     | Answer a request                       |
| `POST /requests/:id/close`      | orchestrator                     | Close a request                        |
| `POST /requests/:id/reopen`     | orchestrator                     | Reopen a closed request                |

### Approvals

Decisions people take for agents and the orchestrator: asked for here, decided by an admin.

| Route                             | Who                 | What                                                          |
| --------------------------------- | ------------------- | ------------------------------------------------------------- |
| `GET /approvals`                  | read                | List approvals                                                |
| `GET /approvals/:ref`             | read                | Read an approval                                              |
| `POST /approvals`                 | orchestrator, agent | Ask for an approval                                           |
| `POST /approvals/bulk-approve`    | admin               | Approve selected pending approvals with their default options |
| `POST /approvals/bulk-decide`     | may approve         | Reject, withdraw, dismiss or decide selected approvals        |
| `GET /standing-approvals`         | admin               | List standing approvals                                       |
| `POST /standing-approvals`        | admin               | Authorize a standing approval as an owner                     |
| `POST /standing-approvals/:ref`   | admin               | Replace a standing approval as an owner                       |
| `DELETE /standing-approvals/:ref` | admin               | Revoke a standing approval                                    |
| `POST /approvals/:ref/approve`    | may approve         | Approve                                                       |
| `POST /approvals/:ref/deny`       | may approve         | Deny                                                          |
| `POST /approvals/:ref/cancel`     | admin               | Cancel a pending approval                                     |
| `POST /approvals/:ref/dismiss`    | may approve         | Close a pending approval without answering it                 |
| `POST /approvals/:ref/choose`     | admin               | Answer a decision by choosing an option                       |

### Settings

The settings a running node keeps in its store, section by section, with versions for safe updates.

| Route                      | Who   | What                                                   |
| -------------------------- | ----- | ------------------------------------------------------ |
| `GET /settings`            | read  | Read every settings section                            |
| `GET /settings/schema`     | read  | Read the JSON Schema of every section                  |
| `GET /settings/:section`   | read  | Read a settings section                                |
| `PATCH /settings`          | admin | Change several sections at once                        |
| `PATCH /settings/:section` | admin | Change a section                                       |
| `PUT /settings/:section`   | admin | Replace a section                                      |
| `GET /mcp-servers`         | admin | Review MCP servers, skill hubs and pins                |
| `POST /mcp-servers`        | admin | Manage MCP policies, verified installs and hub bundles |

### Secrets

Encrypted values other settings refer to as `secret:<id>`. Values go in, never out.

| Route                 | Who   | What                     |
| --------------------- | ----- | ------------------------ |
| `GET /secrets`        | admin | List secrets             |
| `GET /secrets/:id`    | admin | Read a secret's metadata |
| `POST /secrets`       | admin | Store a secret           |
| `PUT /secrets/:id`    | admin | Replace a secret's value |
| `DELETE /secrets/:id` | admin | Delete a secret          |

### Providers

The agent CLIs on a node, the accounts they run with, and guided sign-ins.

| Route                             | Who   | What                                              |
| --------------------------------- | ----- | ------------------------------------------------- |
| `GET /login-tools`                | read  | Check sign-in CLIs on this node                   |
| `POST /login-tools/:id`           | admin | Install a missing sign-in CLI                     |
| `GET /providers`                  | read  | List the providers                                |
| `GET /providers/:id`              | read  | Read a provider                                   |
| `GET /providers/:id/models`       | read  | List known and preferred provider models          |
| `POST /providers/:id/conform`     | admin | Run one conformance check                         |
| `GET /providers/:id/acp`          | read  | Read the ACP adapter switch                       |
| `PUT /providers/:id/acp`          | admin | Switch the ACP adapter on or off                  |
| `POST /providers/:id/acp/conform` | admin | Run one conformance check through the ACP adapter |
| `GET /models/catalogue`           | read  | Search the local model catalogue                  |
| `GET /models`                     | read  | List the nodes' local models                      |
| `POST /models/pull`               | admin | Pull a local model onto a node                    |
| `POST /models/remove`             | admin | Remove a local model from a node                  |
| `GET /accounts`                   | read  | List provider accounts                            |
| `GET /accounts/:id`               | read  | Read a provider account                           |
| `POST /accounts`                  | admin | Add a provider account                            |
| `PATCH /accounts/:id`             | admin | Change a provider account                         |
| `DELETE /accounts/:id`            | admin | Remove a provider account                         |
| `POST /accounts/:id/test`         | admin | Check an account's credentials                    |
| `GET /accounts/:id/login`         | read  | Show how to sign an account in                    |
| `POST /accounts/:id/login`        | admin | Start a guided sign-in                            |
| `DELETE /accounts/:id/login`      | admin | Cancel an account's running sign-in               |
| `GET /login-sessions/:id`         | admin | Follow a guided sign-in                           |
| `GET /login-sessions/:id/qr`      | admin | Draw a sign-in's link as a QR code                |
| `POST /login-sessions/:id/code`   | admin | Paste a code into a guided sign-in                |
| `DELETE /login-sessions/:id`      | admin | Cancel a guided sign-in                           |

### Projects

The repositories and folders jobs run in, imports from Git accounts, and the snapshots of file projects.

| Route                                     | Who                     | What                                                     |
| ----------------------------------------- | ----------------------- | -------------------------------------------------------- |
| `GET /projects`                           | read                    | List projects                                            |
| `GET /projects/:id`                       | read                    | Read a project                                           |
| `POST /projects`                          | admin                   | Add a project                                            |
| `GET /projects/:id/members`               | admin                   | List who is in which group in a project                  |
| `PATCH /projects/:id`                     | admin                   | Change a project                                         |
| `PUT /projects/:id/orchestrator-approval` | admin                   | Allow the orchestrator to approve a project’s landings   |
| `GET /projects/:id/check-steps`           | read                    | See what a project checks and what it can leave out      |
| `PUT /projects/:id/check-steps`           | admin                   | Change what a project can leave out                      |
| `POST /projects/:id/check-steps/answer`   | owner session           | Answer whether a check may be left out                   |
| `DELETE /projects/:id`                    | admin                   | Remove a project by ID                                   |
| `GET /projects/:id/checks`                | read                    | See how the checks of a project do                       |
| `POST /projects/:id/ci/refresh`           | admin                   | Refresh default branch CI or a published job commit      |
| `POST /projects/:id/ci/leave`             | admin                   | Stop repairs and messages for red CI steps               |
| `POST /projects/:id/ci/fix`               | orchestrator, may queue | Queue a reviewed fix for a failing default branch commit |
| `GET /projects/:id/snapshot`              | read                    | Read a file project's last snapshot                      |
| `POST /projects/:id/pull`                 | admin                   | Pull a file project now                                  |
| `GET /sources/git`                        | admin                   | List the Git accounts projects can be imported from      |
| `GET /sources/git/:account/repos`         | admin                   | List the repositories a Git account reaches              |
| `GET /sources/git/:account/branches`      | admin                   | List a repository's branches                             |
| `POST /projects/import`                   | admin                   | Import a project from a Git account                      |

### File remotes

SFTP, SCP and Samba servers that file projects come from, their pinned host keys, and the approved writes back to them.

| Route                             | Who   | What                                            |
| --------------------------------- | ----- | ----------------------------------------------- |
| `GET /sources/remotes`            | read  | List file remotes                               |
| `GET /sources/remotes/:id`        | read  | Read a file remote                              |
| `POST /sources/remotes`           | admin | Add a file remote                               |
| `PATCH /sources/remotes/:id`      | admin | Change a file remote                            |
| `DELETE /sources/remotes/:id`     | admin | Remove a file remote                            |
| `POST /sources/remotes/:id/scan`  | admin | List the SSH host keys a remote's server offers |
| `POST /sources/remotes/:id/pin`   | admin | Pin an SSH remote's host key                    |
| `POST /sources/remotes/:id/test`  | admin | Test a file remote                              |
| `GET /sources/remotes/:id/browse` | admin | List a folder of a file remote                  |
| `GET /sources/writes`             | read  | List writes back to file remotes                |
| `GET /sources/writes/:id/files`   | read  | List the files of a write back                  |
| `GET /sources/writes/:id/diff`    | read  | Read the diff of one file of a write back       |

### People

Who Vespiary knows: groups, roles, permissions and chat identities.

| Route                                                 | Who                            | What                                                      |
| ----------------------------------------------------- | ------------------------------ | --------------------------------------------------------- |
| `GET /people`                                         | read                           | List people                                               |
| `GET /people/:id`                                     | read                           | Read a person                                             |
| `POST /people`                                        | admin                          | Add a person                                              |
| `PATCH /people/:id`                                   | admin                          | Change a person                                           |
| `PUT /people/:id/groups`                              | admin                          | Set a person's groups in one project, or in every project |
| `DELETE /people/:id`                                  | admin                          | Remove a person                                           |
| `DELETE /people/:id/git/:item`                        | admin                          | Remove a person's own Git account                         |
| `DELETE /people/:id/git-links/:item`                  | admin                          | Remove a Git account a person linked                      |
| `POST /people/:id/identities`                         | admin                          | Link a chat identity to a person                          |
| `DELETE /people/:id/identities/:platform/:platformId` | admin                          | Unlink a chat identity by person ID                       |
| `POST /people/:id/link-code`                          | admin, any session for its own | Create a link code                                        |
| `GET /groups`                                         | read                           | List groups                                               |
| `POST /groups`                                        | admin                          | Make a group                                              |
| `PATCH /groups/:id`                                   | admin                          | Change a group                                            |
| `DELETE /groups/:id`                                  | admin                          | Delete a group                                            |
| `POST /people/identity-names`                         | admin                          | Look up the names behind chat identities                  |

### Tokens

API tokens. One acts as its person, with what its list allows; older ones and those of machines have a role instead.

| Route                      | Who                            | What                                   |
| -------------------------- | ------------------------------ | -------------------------------------- |
| `GET /tokens`              | admin, any session for its own | List API tokens                        |
| `POST /tokens`             | admin, any session for its own | Create an API token                    |
| `GET /tokens/access`       | admin, any session for its own | List the switches of a token           |
| `PATCH /tokens/:id`        | admin, any session for its own | Change the switches of a token         |
| `POST /tokens/:id/convert` | admin                          | Turn an old role token into a person’s |
| `POST /tokens/:id/allow`   | admin, any session for its own | Let a token act from an address        |
| `DELETE /tokens/:id`       | admin, any session for its own | Revoke an API token                    |

### Orchestrators

The orchestrator agents: their state, tmux panes and sessions, and the list of them.

| Route                                   | Who   | What                                                         |
| --------------------------------------- | ----- | ------------------------------------------------------------ |
| `GET /orchestrator/status`              | read  | Read the state of the `main` orchestrator                    |
| `GET /orchestrator/doctor`              | read  | Read the automatic recovery state of the `main` orchestrator |
| `GET /orchestrator/pane`                | admin | Read the tmux pane of the `main` orchestrator                |
| `GET /orchestrator/pane/stream`         | admin | Follow the terminal of the `main` orchestrator               |
| `POST /orchestrator/start`              | admin | Start the orchestrator session                               |
| `POST /orchestrator/stop`               | admin | Stop the orchestrator session                                |
| `POST /orchestrator/restart`            | admin | Restart the orchestrator session                             |
| `GET /orchestrator/messages`            | admin | List queued messages for the `main` orchestrator             |
| `POST /orchestrator/messages/drop`      | admin | Drop one queued message for the `main` orchestrator          |
| `POST /orchestrator/nudge`              | admin | Nudge the `main` orchestrator                                |
| `GET /orchestrators`                    | read  | List the orchestrators                                       |
| `POST /orchestrators`                   | admin | Add an orchestrator                                          |
| `PATCH /orchestrators/:id`              | admin | Change an orchestrator                                       |
| `DELETE /orchestrators/:id`             | admin | Remove an orchestrator                                       |
| `GET /orchestrators/:id/status`         | read  | Read the state of an orchestrator                            |
| `GET /orchestrators/:id/doctor`         | read  | Read the automatic recovery state of an orchestrator         |
| `GET /orchestrators/:id/pane`           | admin | Read the tmux pane of an orchestrator                        |
| `GET /orchestrators/:id/pane/stream`    | admin | Follow the terminal of an orchestrator                       |
| `POST /orchestrators/:id/start`         | admin | Start an orchestrator session                                |
| `POST /orchestrators/:id/stop`          | admin | Stop an orchestrator session                                 |
| `POST /orchestrators/:id/restart`       | admin | Restart an orchestrator session                              |
| `GET /orchestrators/:id/messages`       | admin | List queued messages for an orchestrator                     |
| `POST /orchestrators/:id/messages/drop` | admin | Drop one queued message for an orchestrator                  |
| `POST /orchestrators/:id/nudge`         | admin | Nudge an orchestrator                                        |

### Chat

Chat channels on Telegram, Discord, Slack and WhatsApp: setup, pairing, messages and the daily brief.

| Route                                     | Who                | What                                                        |
| ----------------------------------------- | ------------------ | ----------------------------------------------------------- |
| `GET /references/resolve`                 | observer, operator | Resolve a reference                                         |
| `GET /references/search`                  | observer, operator | Search for references                                       |
| `GET /messaging/platforms`                | read               | List the chat platforms                                     |
| `GET /messaging/channels`                 | read               | List chat channels                                          |
| `POST /messaging/channels`                | admin              | Add a chat channel                                          |
| `GET /messaging/channels/:id`             | read               | Read a chat channel                                         |
| `PATCH /messaging/channels/:id`           | admin              | Change a chat channel                                       |
| `DELETE /messaging/channels/:id`          | admin              | Remove a chat channel                                       |
| `GET /messaging/channels/:id/status`      | read               | Read a channel's connection status                          |
| `POST /messaging/channels/:id/group`      | admin              | Point a channel at a group                                  |
| `POST /messaging/channels/:id/test`       | admin              | Send a test message to a channel's group                    |
| `POST /messaging/channels/:id/pair`       | admin              | Open a pairing window                                       |
| `GET /messaging/channels/:id/qr`          | admin              | Read the current pairing QR code                            |
| `GET /messaging/channels/:id/groups`      | admin              | List the groups the bot can post in                         |
| `GET /messaging/channels/:id/members`     | admin              | List the members of a channel's group                       |
| `POST /messaging/channels/:id/connect`    | admin              | Connect a channel                                           |
| `POST /messaging/channels/:id/disconnect` | admin              | Disconnect a channel                                        |
| `POST /messaging/channels/:id/logout`     | admin              | Log a channel out                                           |
| `POST /messaging/notify`                  | orchestrator       | Send a message                                              |
| `GET /messaging/brief`                    | read               | Preview the daily brief                                     |
| `POST /messaging/brief`                   | admin              | Send the daily brief now                                    |
| `POST /messaging/web/conversations`       | may ask            | Create, rename, clear or delete your dashboard conversation |
| `GET /messaging/web/messages`             | may ask            | Read your dashboard chat                                    |
| `POST /messaging/web/messages`            | may ask            | Write to the orchestrator from the dashboard                |
| `POST /messaging/web/read`                | may ask            | Mark your dashboard chat read                               |
| `GET /messaging/web/commands`             | may ask            | List the chat commands you may run                          |
| `PUT /messaging/web/uploads`              | may ask            | Attach a file to your next message                          |
| `GET /messaging/web/uploads/:id`          | may ask            | Download a file of your dashboard chat                      |
| `DELETE /messaging/web/uploads/:id`       | may ask            | Take a file off before sending it                           |

### Integrations

Everything Vespiary connects to, in one list: provider accounts, Git accounts, file remotes, runner pools and chat channels. Adding, changing and signing in stay on each group's own routes.

| Route                                | Who   | What                                       |
| ------------------------------------ | ----- | ------------------------------------------ |
| `POST /integrations/terms/challenge` | read  | Request a single-use terms challenge       |
| `POST /integrations/terms/install`   | admin | Accept terms for a standalone installation |
| `POST /integrations/:id/terms`       | admin | Accept current integration terms           |
| `GET /integrations`                  | read  | List every integration                     |
| `GET /integrations/kinds`            | read  | List the kinds of integration              |
| `GET /integrations/:id`              | read  | Read an integration                        |
| `POST /integrations/:id/test`        | admin | Test an integration                        |
| `DELETE /integrations/:id`           | admin | Remove an integration                      |

### Git

Git accounts, commit profiles and signing keys, per-project mappings, and signing for jobs.

| Route                                          | Who   | What                                           |
| ---------------------------------------------- | ----- | ---------------------------------------------- |
| `POST /git/cleanup`                            | admin | Preview, delete or restore landed job branches |
| `GET /git`                                     | read  | Read the git overview                          |
| `GET /git/accounts`                            | read  | List git accounts                              |
| `POST /git/accounts`                           | admin | Add a git account                              |
| `PATCH /git/accounts/:id`                      | admin | Change a git account                           |
| `DELETE /git/accounts/:id`                     | admin | Remove a git account                           |
| `POST /git/accounts/:id/test`                  | admin | Check a git account's credential               |
| `POST /git/device`                             | admin | Start a device sign-in                         |
| `POST /git/device/:id/poll`                    | admin | Poll a device sign-in once                     |
| `GET /git/device/:id/qr`                       | admin | Draw a device sign-in's link as a QR code      |
| `DELETE /git/device/:id`                       | admin | Cancel a device sign-in                        |
| `GET /git/profiles`                            | read  | List commit profiles                           |
| `POST /git/profiles`                           | admin | Add a commit profile                           |
| `PATCH /git/profiles/:id`                      | admin | Change a commit profile                        |
| `DELETE /git/profiles/:id`                     | admin | Remove a commit profile and its key            |
| `POST /git/profiles/:id/check`                 | admin | Check that the host lists a profile's key      |
| `GET /git/mappings`                            | read  | List the project mappings                      |
| `PUT /git/mappings/:project`                   | admin | Set a project's account and profile            |
| `DELETE /git/mappings/:project`                | admin | Put a project back on the defaults             |
| `PUT /git/mappings/:project/tokens/:use`       | admin | Store a token for one project                  |
| `DELETE /git/mappings/:project/tokens/:use`    | admin | Remove a project's own token                   |
| `POST /git/mappings/:project/tokens/:use/test` | admin | Test a project's own token                     |
| `PUT /git/mappings/:project/projects-account`  | admin | Set a project's GitHub Projects account        |
| `GET /git/doctor`                              | read  | Read the git checks                            |
| `POST /git/sign`                               | agent | Sign a commit or tag for a job                 |
| `POST /git/hosts/oauth`                        | admin | Start Gitea browser authorization              |
| `POST /git/hosts/oauth/finish`                 | admin | Complete Gitea browser authorization           |
| `POST /git/hosts/discover`                     | admin | Check a git host before sign-in                |
| `POST /git/hosts/permissions`                  | admin | Prepare git host permissions                   |
| `POST /git/accounts/:id/verify-grants`         | admin | Refresh git host grants                        |
| `PATCH /git/accounts/:id/permissions`          | admin | Replace a credential or change GitHub CI write |

### Nodes

The machines of a cluster, their health and capabilities, and the executor and janitor of the node that answers.

| Route                           | Who   | What                                                 |
| ------------------------------- | ----- | ---------------------------------------------------- |
| `GET /nodes`                    | read  | List the nodes                                       |
| `GET /nodes/forwards`           | admin | List the SSH connections to nodes                    |
| `PATCH /nodes/:id/forward`      | admin | Move or end the SSH connection to a node             |
| `GET /nodes/:id`                | read  | Read a node                                          |
| `GET /nodes/:id/limits`         | read  | Read a node's limits                                 |
| `PUT /nodes/:id/limits`         | admin | Set a node's limits                                  |
| `GET /nodes/:id/samples`        | read  | Read a node's resource samples                       |
| `GET /nodes/:id/live`           | read  | Ask a node how it is                                 |
| `GET /nodes/:id/tunnel`         | admin | Read a satellite's tunnel                            |
| `POST /nodes/:id/drain`         | admin | Drain a node                                         |
| `POST /nodes/:id/undrain`       | admin | Undrain a node                                       |
| `PATCH /nodes/:id/capabilities` | admin | Switch a node's capabilities on or off               |
| `PATCH /nodes/:id/labels`       | admin | Set a satellite's labels                             |
| `DELETE /nodes/:id`             | admin | Remove a node                                        |
| `POST /nodes/join-tokens`       | admin | Create a token for a new node, with its join command |
| `GET /executor`                 | read  | Read this node's executor                            |
| `GET /janitor/report`           | read  | Read a node's last disk report                       |
| `POST /janitor/run`             | admin | Run the janitor on a node                            |
| `GET /metrics/overview`         | read  | Read host and job metrics                            |
| `GET /environment`              | admin | Read what this node's daemon runs with               |

### Files

Files on nodes that share them, fetched and dropped through the primary.

| Route                                 | Who   | What                                                           |
| ------------------------------------- | ----- | -------------------------------------------------------------- |
| `GET /nodes/files`                    | admin | List the nodes that share files                                |
| `GET /nodes/:id/files`                | admin | Read a node's shared roots and policy                          |
| `GET /nodes/:id/files/ls`             | admin | List a folder in a node's shared root                          |
| `GET /nodes/:id/files/stat`           | admin | Describe an entry in a node's shared root                      |
| `GET /nodes/:id/files/content`        | admin | Fetch a file from a node                                       |
| `PUT /nodes/:id/files/content`        | admin | Drop a file into a node's inbox                                |
| `PATCH /nodes/:id/files/policy`       | admin | Narrow what the primary does with a node's roots               |
| `GET /nodes/:id/files/queue`          | admin | List the drops waiting for a node that is away                 |
| `DELETE /nodes/:id/files/queue/:drop` | admin | Cancel a drop waiting for a node                               |
| `GET /files/held`                     | admin | List the drops and fetches waiting for the person on this node |
| `POST /files/held/:hold/accept`       | admin | Land a held drop, or allow a held fetch for 25 hours           |
| `POST /files/held/:hold/reject`       | admin | Delete a held drop, or refuse a held fetch                     |

### Cluster

The protocol satellites speak to the primary, and the state of the cluster.

| Route                          | Who        | What                                           |
| ------------------------------ | ---------- | ---------------------------------------------- |
| `POST /cluster/git/grant`      | node       | Get a satellite job's git grant                |
| `POST /cluster/git/release`    | node       | Revoke the tokens minted for a satellite's job |
| `GET /cluster/status`          | read       | Read the cluster                               |
| `GET /cluster/info`            | read, node | Read this instance                             |
| `GET /cluster/tunnel/sessions` | admin      | List local tunnel sessions                     |
| `GET /cluster/tunnel`          | admin      | Read the local tunnel endpoint                 |
| `POST /cluster/node-token`     | node       | Swap a join code for the node's token          |
| `POST /cluster/join`           | node       | Join as a satellite                            |
| `POST /cluster/node`           | node       | Report a satellite's stats                     |
| `POST /cluster/lease`          | node       | Lease a job                                    |
| `GET /cluster/leased`          | node       | List the jobs this satellite holds             |
| `POST /cluster/heartbeat`      | node       | Renew a lease                                  |
| `POST /cluster/waits`          | node       | Count what a leased job waits for              |
| `POST /cluster/running`        | node       | Mark a leased job running                      |
| `POST /cluster/complete`       | node       | Complete a leased job                          |
| `POST /cluster/fail`           | node       | Fail a leased job                              |
| `POST /cluster/usage`          | node       | Record token usage                             |
| `POST /cluster/samples`        | node       | Record resource samples                        |
| `POST /cluster/records`        | node       | Record usage and resource samples together     |
| `POST /cluster/copy`           | node       | Read what a node keeps of the primary          |
| `GET /cluster/primary-view`    | admin      | Read a satellite's copy of its primary         |

### Runners

Remote runner pools: Claude Code and Codex sessions, and GitHub Actions runners.

| Route                         | Who   | What                                                        |
| ----------------------------- | ----- | ----------------------------------------------------------- |
| `GET /runners`                | admin | List runner pools                                           |
| `POST /runners`               | admin | Add a runner pool                                           |
| `GET /runners/doctor`         | admin | Check this node's runner setup                              |
| `GET /runners/:pool`          | admin | Read a runner pool                                          |
| `PATCH /runners/:pool`        | admin | Change a runner pool                                        |
| `DELETE /runners/:pool`       | admin | Remove a stopped runner pool                                |
| `PUT /runners/:pool/secret`   | admin | Replace a pool's environment secret                         |
| `POST /runners/:pool/:action` | admin | Start, stop, restart or drain a pool or one slot            |
| `GET /runners/:pool/logs`     | admin | Read the end of a pool's log                                |
| `POST /runners/:pool/pair`    | admin | Pair a Codex instance (experimental)                        |
| `POST /runners/:pool/login`   | admin | Start a Codex instance's device-code sign-in (experimental) |
| `GET /runners/:pool/login`    | admin | Read where a Codex instance's sign-in is (experimental)     |

### Updates

Agent CLI, system and Vespiary versions per node, and agent CLI updates.

| Route                              | Who   | What                                                          |
| ---------------------------------- | ----- | ------------------------------------------------------------- |
| `POST /cluster/updates`            | node  | Sync a satellite's versions and update request                |
| `POST /updates/cluster`            | admin | Preview, start or control a rolling Vespiary update           |
| `GET /updates/releases/:component` | read  | List recent release notes for Vespiary or an agent CLI        |
| `GET /updates`                     | read  | List versions per node                                        |
| `POST /updates/check`              | admin | Check for newer versions                                      |
| `POST /updates/apply`              | admin | Update an agent CLI, the system packages or Node.js on a node |
| `DELETE /updates/requests/:id`     | admin | Cancel a node's pending update                                |

### Security

The confirmation gate, its audit log and the commit signer.

| Route                       | Who                 | What                                          |
| --------------------------- | ------------------- | --------------------------------------------- |
| `GET /security/gate`        | read                | Read the confirmation gate's config and rules |
| `POST /security/gate/check` | read                | Dry-run the gate on a command or path         |
| `GET /security/gate/audit`  | admin               | Read the gate's log                           |
| `POST /security/gate/audit` | orchestrator, agent | Report a gate decision                        |
| `GET /security/signer`      | read                | Read the commit signer's state                |

### Sign-in

Passkey sign-in, the setup code, invites, passkeys and web sessions.

| Route                                      | Who         | What                                             |
| ------------------------------------------ | ----------- | ------------------------------------------------ |
| `GET /auth/profile`                        | read        | Read your People profile, passkeys and sessions  |
| `GET /auth/state`                          | anyone      | Read the sign-in state                           |
| `POST /auth/setup/check`                   | anyone      | Check a setup code                               |
| `POST /auth/invites/check`                 | anyone      | Check an invite code                             |
| `POST /auth/login/options`                 | anyone      | Start a passkey sign-in                          |
| `POST /auth/login/verify`                  | anyone      | Finish a passkey sign-in                         |
| `POST /auth/logout`                        | anyone      | Sign out                                         |
| `POST /auth/register/options`              | anyone      | Start adding a passkey                           |
| `POST /auth/register/verify`               | anyone      | Finish adding a passkey                          |
| `POST /auth/wizard`                        | admin       | Save setup progress, finish or reopen the wizard |
| `POST /auth/setup-code`                    | admin       | Create a fresh setup code                        |
| `GET /auth/invites`                        | admin       | List open invites                                |
| `POST /auth/invites`                       | admin       | Create an invite                                 |
| `DELETE /auth/invites/:id`                 | admin       | Revoke an invite                                 |
| `GET /auth/passkeys`                       | admin       | List passkeys                                    |
| `PATCH /auth/passkeys/:id`                 | admin       | Rename or move a passkey                         |
| `DELETE /auth/passkeys/:id`                | admin       | Remove a passkey                                 |
| `GET /auth/sessions`                       | admin       | List web sessions                                |
| `DELETE /auth/sessions/:id`                | admin       | Revoke a web session                             |
| `POST /auth/sessions/revoke-all`           | admin       | Revoke every web session                         |
| `GET /auth/profile/git`                    | any session | Read your own Git accounts and names             |
| `POST /auth/profile/git/accounts`          | any session | Connect a Git account of your own                |
| `PATCH /auth/profile/git/accounts/:id`     | any session | Renew a token, or make an account your default   |
| `DELETE /auth/profile/git/accounts/:id`    | any session | Remove a Git account of your own                 |
| `POST /auth/profile/git/accounts/:id/test` | any session | Ask the host about a Git account of your own     |
| `POST /auth/profile/git/device`            | any session | Sign in to a Git account of your own with a code |
| `POST /auth/profile/git/device/:id/poll`   | any session | Poll your sign-in once                           |
| `GET /auth/profile/git/device/:id/qr`      | any session | Draw your sign-in's link as a QR code            |
| `DELETE /auth/profile/git/device/:id`      | any session | Cancel your sign-in                              |
| `POST /auth/profile/git/profiles`          | any session | Add a name you commit as                         |
| `PATCH /auth/profile/git/profiles/:id`     | any session | Make a name the one you commit as                |
| `DELETE /auth/profile/git/profiles/:id`    | any session | Remove a name you commit as                      |
| `GET /auth/profile/git/links`              | any session | Read the Git accounts you linked                 |
| `POST /auth/profile/git/links`             | any session | Sign in at a host to link your account there     |
| `POST /auth/profile/git/links/finish`      | any session | Finish the sign-in a host sent you back from     |
| `DELETE /auth/profile/git/links/:id`       | any session | Remove a Git account you linked                  |

### Health

Liveness, readiness and Prometheus metrics.

| Route          | Who            | What                           |
| -------------- | -------------- | ------------------------------ |
| `GET /healthz` | anyone         | Check that the daemon is alive |
| `GET /readyz`  | anyone         | Check that the daemon is ready |
| `GET /metrics` | read, loopback | Read the Prometheus metrics    |

### MCP

The MCP server Vespiary's agents and people's own MCP clients use, and the clients signed in to it with OAuth. Its tools are listed in the MCP guide.

| Route                            | Who                 | What                                      |
| -------------------------------- | ------------------- | ----------------------------------------- |
| `POST /mcp`                      | read, agent, runner | Send a message to the MCP server          |
| `GET /api/v1/mcp/clients`        | admin               | List the MCP clients signed in with OAuth |
| `DELETE /api/v1/mcp/clients/:id` | admin               | Remove an MCP client                      |

### OAuth

The OAuth 2.1 authorization server MCP clients sign in through: metadata, registration, the consent page, tokens and revocation. Only approving on the consent page needs a sign-in, a passkey session; the other endpoints answer browser-based clients from any origin.

| Route                                           | Who    | What                                             |
| ----------------------------------------------- | ------ | ------------------------------------------------ |
| `GET /.well-known/oauth-protected-resource/mcp` | anyone | Read the protected resource metadata of /mcp     |
| `GET /.well-known/oauth-protected-resource`     | anyone | Read the protected resource metadata at the root |
| `GET /.well-known/oauth-authorization-server`   | anyone | Read the authorization server metadata           |
| `POST /oauth/register`                          | anyone | Register an MCP client                           |
| `GET /oauth/authorize`                          | anyone | Show the consent page                            |
| `POST /oauth/token`                             | anyone | Redeem a code or a refresh token                 |
| `POST /oauth/revoke`                            | anyone | Revoke an access or refresh token                |

<!-- routes:end -->
