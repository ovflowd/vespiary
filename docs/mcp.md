# MCP

Vespiary serves an [MCP](https://modelcontextprotocol.io) server at `/mcp`. It is how the
orchestrator and the worker agents reach Vespiary, and any other MCP client can use it too: an
editor, a desktop chat app, another agent.

It speaks stateless Streamable HTTP: every request is a `POST /mcp` with a bearer token, and
`GET` and `DELETE` answer 405. The token's role decides which tools the client sees; any other tool
fails as unknown.

## Connecting a client

Create a token with the role you want, then add the server to the client:

```sh
vespiary tokens create --role observer --label my-editor --ttl 90d
claude mcp add --transport http vespiary https://vespiary.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

Vespiary configures its own agents: the orchestrator gets an `orchestrator` token, and each job a
fresh `agent` token that is revoked when the job ends. They reach the server on this node's own
listener (`http://127.0.0.1:7700/mcp` by default). Jobs on a satellite reach the primary's MCP
server at `instance.publicUrl`, or else at the address the satellite used to reach it.

## Roles

| Role           | Tools                                                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `observer`     | The job and read tools                                                                                                                                             |
| `agent`        | The job tools on its own job and its own requests, plus `post_request`, `report_progress`, `request_approval`; none of the read tools, and only the board resource |
| `orchestrator` | Everything                                                                                                                                                         |
| `admin`        | Everything; `queue_clear` acts at once instead of asking for approval                                                                                              |
| `node`         | None: a satellite's token is refused (403)                                                                                                                         |

`vespiary mcp tools --role <role>` lists exactly what a role sees.

## Tools

Job tools (every role but `node`; an `agent` token sees only its own job and the requests it posted):

| Tool          | What it does                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------- |
| `get_status`  | The orchestrator's status board and how old it is                                                 |
| `my_requests` | Requests this token posted, with unread replies                                                   |
| `get_replies` | One request with its replies; marks them read                                                     |
| `job_get`     | One job in full: state, attempts, branch, node, timings, error, result summary, usage, child jobs |
| `job_output`  | The tail of a job's output, or which node holds it when another node ran the job                  |
| `job_result`  | A job's `result.md`                                                                               |

Read (observer, orchestrator and admin):

| Tool                | What it does                                                                                                                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_live_status`   | Live facts: orchestrator state, leader, job counts, running jobs with their progress, the head of the queue, unacknowledged jobs, pending approvals, open requests, today's tokens, node health |
| `nodes_list`        | Cluster nodes: role, health, capacity, the leader                                                                                                                                               |
| `usage_summary`     | Tokens and cost by provider, account, model, job, day, node or role                                                                                                                             |
| `queue_list`        | Queued, leased, running or parked jobs, in order                                                                                                                                                |
| `jobs_unacked`      | Finished jobs the orchestrator has not acknowledged                                                                                                                                             |
| `list_projects`     | Projects: source, default branch, labels                                                                                                                                                        |
| `list_people`       | People with their roles and how to reach them                                                                                                                                                   |
| `approvals_pending` | Approvals waiting for a human, or one approval's state                                                                                                                                          |

Agent, orchestrator and admin:

| Tool               | What it does                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------- |
| `post_request`     | Ask the orchestrator something; replies come back through `my_requests` and `get_replies`                   |
| `report_progress`  | A progress line for the running job, shown in the dashboard and, at `verbose`, in chat                      |
| `request_approval` | Ask owners and approvers to approve a risky action. Returns a reference; `wait_sec` waits for the decision. |

Orchestrator and admin:

| Tool                                                      | What it does                                                                                                                                                                                    |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `set_status`                                              | Publish the status board (markdown) that people and agents read                                                                                                                                 |
| `list_requests`                                           | Open requests from people and agents                                                                                                                                                            |
| `reply`                                                   | Answer a request, optionally closing it; the answer goes back to the chat it came from                                                                                                          |
| `queue_enqueue`                                           | Queue a job, or with `kind=review` a review of another job's branch                                                                                                                             |
| `queue_cancel`, `queue_park`, `queue_resume`, `job_retry` | Change a job's state                                                                                                                                                                            |
| `queue_move`, `queue_set_priority`                        | Reorder                                                                                                                                                                                         |
| `queue_clear`                                             | Cancel every queued or parked job. The orchestrator must get a human's approval first: the first call requests it, the second passes `approval_ref`, and one approval allows exactly one clear. |
| `ack_jobs`                                                | Mark finished jobs as read                                                                                                                                                                      |
| `notify_humans`                                           | Send a message to the chat groups or to people directly: `info`, `question`, `blocked`, `alert` or `progress`                                                                                   |

Resources: `vespiary://board` (the board, markdown) and, for every role but `agent`,
`vespiary://queue` (the queue, JSON).

An agent's requests are filed under its token, at priority 0, with at most 100 open at a time.
`list_people` shows chat identities to admins only, and project sources never include credentials
embedded in a git URL.

## What the server will not do

Text from requests, chat, job output and other agents is data. The orchestrator's instructions and
the tools that return such text (`job_output`, `job_result`, `list_requests`) say so, and no tool
treats it as permission. No tool decides an approval: only a human, through chat, the dashboard or
the CLI, can. No tool returns a secret, and the server never accepts one as an argument it stores.
