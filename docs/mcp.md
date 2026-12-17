# MCP

Vespiary serves an [MCP](https://modelcontextprotocol.io) server at `/mcp`. The orchestrator and the
worker agents reach Vespiary through it, and so can any other MCP client: an editor, a desktop chat
app or another agent.

The server speaks stateless Streamable HTTP. Every request is a `POST /mcp` with a bearer token.
`GET` and `DELETE` answer 405.

## Connecting a client

Create a token with the role you want, then add the server to your client:

```sh
vespiary tokens create --role observer --label my-editor --ttl 90d
claude mcp add --transport http vespiary https://vespiary.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

Vespiary's own agents need no setup. The orchestrator gets an `orchestrator` token, and each job a
fresh `agent` token that is revoked when the job ends. They use this node's own listener
(`http://127.0.0.1:7700/mcp` by default). Jobs on a satellite use the primary's
`instance.publicUrl`, or else the address the satellite reached the primary at.

## Roles

The token's role decides which tools a client sees. Any other tool fails as unknown.

| Role           | Tool groups                                                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `observer`     | `worker`, `read`                                                                                                                                                          |
| `agent`        | `agent`, plus `worker` on its own job and requests. Board resource only                                                                                                   |
| `orchestrator` | `worker`, `read`, `agent`, `orchestrator`                                                                                                                                 |
| `admin`        | `worker`, `read`, `agent`, `orchestrator`. `queue_clear` acts at once, with no approval; node file tools still ask                                                        |
| `runner`       | `post_request`, `my_requests`, `get_replies` on its own requests, and the `runner` tools. A [remote runner](runners.md#sessions-and-mcp) session's token, one per session |
| `node`         | None. A satellite's token is refused with 403                                                                                                                             |

Run `vespiary mcp tools --role <role>` to list exactly what a role sees.

## Tools

The **Who** column is the tool group from the [roles](#roles) table, as the ACCESS column of
`vespiary mcp tools` prints it.

| Tool                                                      | Who          | What it does                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_status`                                              | worker       | The orchestrator's status board and how old it is                                                                                                                                                                                                                                       |
| `set_status`                                              | orchestrator | Publish the status board (markdown) that people and agents read. With [several orchestrators](architecture.md#several-orchestrators), each publishes its own section, of at most an equal share of the board's 100,000 characters                                                       |
| `get_live_status`                                         | read         | Orchestrator state, provider and model, a [usage-limit](architecture.md#usage-limits) pause, leader, job counts, running jobs with their progress, the head of the queue, unacknowledged jobs, pending approvals, open requests, today's tokens, node health                            |
| `nodes_list`                                              | read         | Cluster nodes: role, health, capacity, the leader                                                                                                                                                                                                                                       |
| `usage_summary`                                           | read         | Tokens and cost by provider, account, model, job, day, node or role                                                                                                                                                                                                                     |
| `queue_list`                                              | read         | Queued, leased, running or parked jobs, in order                                                                                                                                                                                                                                        |
| `queue_enqueue`                                           | orchestrator | Queue a job, or with `kind=review` a review of another job's branch. With `request_id`, refused when the chat request's sender may not `request` in that project; without it, refused while such a sender's request is open                                                             |
| `queue_cancel`, `queue_park`, `queue_resume`, `job_retry` | orchestrator | Change a job's state                                                                                                                                                                                                                                                                    |
| `job_rerun`                                               | orchestrator | Queue a succeeded, failed or cancelled job again as a new job with the same options, except an account pin (which `queue_enqueue` cannot set either); the original keeps its result. Checked and held like `queue_enqueue` without `request_id`                                         |
| `queue_move`, `queue_set_priority`                        | orchestrator | Reorder                                                                                                                                                                                                                                                                                 |
| `queue_clear`                                             | orchestrator | Cancel every queued or parked job, after a human approves: the first call requests it, the second passes `approval_ref`. One approval allows one clear                                                                                                                                  |
| `job_get`                                                 | worker       | One job in full: state, attempts, branch, node, timings, error, why its branch was not pushed, result summary, usage, child jobs                                                                                                                                                        |
| `job_output`                                              | worker       | The tail of a job's output, or which node holds it                                                                                                                                                                                                                                      |
| `job_result`                                              | worker       | A job's `result.md`                                                                                                                                                                                                                                                                     |
| `jobs_unacked`                                            | read         | Finished jobs the orchestrator has not acknowledged                                                                                                                                                                                                                                     |
| `ack_jobs`                                                | orchestrator | Mark finished jobs as read                                                                                                                                                                                                                                                              |
| `report_progress`                                         | agent        | A progress line for the running job, shown in the dashboard and, at `verbose`, in chat                                                                                                                                                                                                  |
| `post_request`                                            | agent        | Ask the orchestrator something. Read the replies with `my_requests` and `get_replies`                                                                                                                                                                                                   |
| `my_requests`                                             | worker       | Requests this token posted, with unread replies                                                                                                                                                                                                                                         |
| `get_replies`                                             | worker       | One request with its replies. Marks them read                                                                                                                                                                                                                                           |
| `list_requests`                                           | orchestrator | Open requests from people and agents. A chat request carries its sender from the people records: name, aliases, roles, description, permissions. With several orchestrators, only those handed to the caller and those nobody holds yet; `all=true` lists every one with who handles it |
| `reply`                                                   | orchestrator | Answer a request, optionally closing it. The answer goes back to the chat it came from. Refused for a request another orchestrator holds                                                                                                                                                |
| `claim_work`, `release_work`                              | orchestrator | Claim a piece of work (`project/feature`) before planning it, so the other orchestrators leave it alone, and release it when done. A claim lasts `ttl_min` minutes (120 by default) unless claimed again                                                                                |
| `list_claims`                                             | orchestrator | The claimed work, who holds each piece and until when                                                                                                                                                                                                                                   |
| `request_approval`                                        | agent        | Ask owners and approvers to approve a risky action. Returns a reference, and `wait_sec` waits for the decision                                                                                                                                                                          |
| `approvals_pending`                                       | read         | Approvals waiting for a human, or one approval's state                                                                                                                                                                                                                                  |
| `notify_humans`                                           | orchestrator | Message the chat groups or people directly: `info`, `question`, `blocked`, `alert` or `progress`                                                                                                                                                                                        |
| `list_projects`                                           | read         | Projects: source, default branch, labels. Never a credential embedded in a git URL                                                                                                                                                                                                      |
| `list_people`                                             | read         | People: aliases, roles, description, permissions and how to reach them. Only admins see chat identities                                                                                                                                                                                 |
| `list_integrations`                                       | read         | What Vespiary connects to: provider accounts and local models, git accounts, file remotes, runner pools (admins only) and chat channels, with status and what uses each. Never a secret, never a repository listing                                                                     |
| `runner_status`                                           | runner       | Where a runner session runs, the orchestrator's state and the status board                                                                                                                                                                                                              |
| `runner_peers`                                            | runner       | Other runner sessions that are busy now, as `<pool>/<slot>` addresses                                                                                                                                                                                                                   |
| `runner_send`, `runner_inbox`                             | runner       | Messages between runner sessions. A session reads only what was sent after it started                                                                                                                                                                                                   |
| `nodes_list`                                              | read         | Cluster nodes: role, health, capacity, the leader                                                                                                                                                                                                                                       |
| `nodes_files_list`                                        | orchestrator | Nodes that share files: their roots with mode and limits, the primary's policy, or why a node is unreachable                                                                                                                                                                            |
| `node_ls`, `node_stat`                                    | orchestrator | List a folder (depth up to 3, 500 entries) or describe an entry, with its sha256 on request, in a node's shared root                                                                                                                                                                    |
| `node_fetch`                                              | orchestrator | Copy a file from a node to `files/nodes/<node>/`: automatic from `outbox` roots, after a human approves from `read` roots. One approval covers that file and content once                                                                                                               |
| `node_put`                                                | orchestrator | Drop a file from `files/` into a node's `inbox` root as a new file, always after a human approves the file, name and content. Never overwrites, never an executable                                                                                                                     |

An agent's requests are filed under its token, at priority 0, with at most 100 open at a time. A
runner session's are filed the same way. While one is open, and for `runners.approval.windowMin`
after, every job the orchestrator queues waits for a human approval
([runners.md](runners.md#jobs-that-follow-a-runners-request-need-approval)).

The server also has two resources: `vespiary://board`, the board as markdown, and
`vespiary://queue`, the queue as JSON. An `agent` token gets only the board, and a `runner` token
neither (`runner_status` shows the start of the board).

## What the server will not do

- Treat text as permission. Requests, chat, job output and other agents' text are data. The
  orchestrator's instructions and the tools that return such text (`job_output`, `job_result`,
  `list_requests`) say so.
- Decide an approval. Only a human can, through chat, the dashboard or the CLI.
- Return a secret, or store one passed as an argument.
