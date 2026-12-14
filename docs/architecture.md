# Architecture

Vespiary is one Node.js daemon per machine, a store, and processes it starts: the orchestrator
agent and one process per job. This page explains how they fit, and why they fit that way.

## The daemon

`vespiary daemon` runs one Fastify app on two listeners:

- TCP, `listen.host:listen.port` (default `127.0.0.1:7700`): the REST API under `/api/v1`, server-sent
  events at `/api/v1/events`, MCP at `/mcp`, the dashboard at `/`, `/healthz`, `/readyz` and
  Prometheus metrics at `/metrics`. Requests need a passkey session or a bearer token.
- A unix socket, `$VESPIARY_HOME/run/vespiary.sock`, mode 0600. Whoever can open it is the admin.
  This is how the local CLI talks to the daemon, with no password and no token.

Inside, the daemon starts modules in this order: providers, security, auth, mcp, cluster, metrics,
executor, janitor, messaging, orchestrator. It stops them in reverse. A module that fails to start is
logged and left stopped; the rest keep running. Two modules run only on the cluster leader: the
orchestrator and messaging, because there must be exactly one orchestrator and one connection per
chat bot. Everything else runs on every node.

| Module       | Job                                                                                                                     |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| providers    | Adapters for Claude Code, Codex, OpenCode, Grok and Perplexity: how to run each, parse its output and count its tokens. |
| security     | The confirmation gate (`vespiary gate`, a Claude Code hook) and the optional commit signer.                             |
| auth         | Passkeys, setup code, invites and web sessions.                                                                         |
| mcp          | The MCP server at `/mcp`.                                                                                               |
| cluster      | Leader election, node health, and the routes satellites use.                                                            |
| metrics      | Host and per-job CPU, memory and disk, and `/metrics`.                                                                  |
| executor     | Leases jobs, prepares worktrees, starts agents, watches them and reports the result.                                    |
| janitor      | Removes idle worktrees, compresses and deletes old logs, prunes events and samples, and Docker if asked.                |
| messaging    | Chat platforms, the router for inbound messages, notifications, progress and the daily brief.                           |
| orchestrator | Starts the orchestrator agent, watches its pane, wakes it, restarts it.                                                 |

## The store

SQLite (`$VESPIARY_HOME/vespiary.db`, WAL, synchronous writes) for one node, PostgreSQL when several
nodes share state. Both hold the same tables: settings, encrypted secrets, accounts, projects, jobs,
events, usage, samples, nodes, leases, requests and replies, the board, people, approvals, passkeys
and sessions, API tokens, the audit log and a key-value table for module state (for example the
WhatsApp session). No SQL lives outside `src/store` and `src/services`: the REST routes, MCP tools,
chat commands, CLI and modules all call the same services, which is why the CLI, the dashboard, chat
and MCP can never disagree about what an action does.

Secrets are encrypted with AES-256-GCM under the master key (`$VESPIARY_HOME/master.key`, or
`VESPIARY_MASTER_KEY`). Everything else stores a `secret:<id>` reference. The API never returns a
plaintext secret, only whether it is set and a fingerprint (an HMAC keyed from the master key, HKDF
info `vespiary:secret-fingerprint`).

## Events

Every state change appends a row to `events` in the same transaction as the change, and goes out on
an in-process bus after the commit. The dashboard follows them over SSE (`GET /api/v1/events`, which
replays from an id and then streams), chat progress subscribes to them, and in a cluster each node
tails the table every second, so events from other nodes arrive too. Event payloads carry ids, never
secrets.

## The queue

```mermaid
stateDiagram-v2
  [*] --> queued: enqueue
  queued --> leased: lease (node, token, 60 s)
  leased --> running: agent started
  running --> succeeded
  running --> failed
  failed --> queued: attempts left (backoff)
  failed --> parked: attempts used up
  leased --> queued: lease expired
  running --> queued: lease expired
  queued --> parked: held by a human
  queued --> cancelled
  running --> cancelled
  parked --> queued: resume or retry
  cancelled --> queued: resume or retry
```

Jobs are ordered by priority (higher first), then by rank, then by age. Moving a job up, down, to the
top or to the bottom changes its rank; crossing into another priority takes that priority. Leasing
is atomic (SQLite `BEGIN IMMEDIATE`, PostgreSQL `FOR UPDATE SKIP LOCKED`), and every lease carries a
random token. Every later call (heartbeat, running, complete, fail) must present it, so a node that
lost its lease, for example after a network split, can never overwrite a job another node now holds.

Each node calls `reclaimExpired` every 15 seconds: a leased or running job whose lease ran out goes
back to the queue with the attempt counted, or to `parked` when attempts are used up. Tokens keep a
node that lost its lease from writing; the executor also keeps it from running. It stops a job whose
lease it could not renew for `max(2 × heartbeat, lease TTL − heartbeat − cancel grace − 2 s)`, so
the agent is gone before the lease runs out, and on start it stops what is left of jobs this node no
longer holds. With the reattach (below) this is the whole crash story: nothing is lost, and nothing
runs twice at the same time.

## Jobs

For each job the executor:

1. picks an account for the job's provider: enabled ones by weight and least recent use, skipping
   accounts that hit a rate limit within the cooldown;
2. fetches the project (a blobless clone in `repos/<project>`, shared by its jobs) and creates a
   worktree in `worktrees/<project>/<job>` on a branch `vespiary/<job-id>` from the job's base ref,
   with a scratch folder as `TMPDIR`. A `path` project that is a git repository gets worktrees from
   the folder itself; a plain folder allows read-only jobs only;
3. creates an `agent` token for the job, so the worker can report progress and ask questions over
   MCP, and nothing more;
4. starts `vespiary exec-wrapper --job <id>` as a detached process in its own process group, as a
   transient systemd user unit (`vespiary-job-<id>`) when `executor.launcher` allows it, or through
   the agent launcher as the agent user ([security.md](security.md#agent-user)). A job leased again
   on the same node first waits for its previous attempt to stop. The wrapper runs the project's
   setup command in a new worktree, then the agent CLI, streams its output to
   `jobs/<id>/output.jsonl`, counts tokens, and writes `status.json` when the agent exits;
5. heartbeats the lease every 15 seconds while the process lives, then records usage, keeps the first
   lines of `result.md` as the job's summary, pushes the branch if the project says so, and completes
   or fails the job, retrying the result while the queue is unreachable. The job's token is
   revoked.

The executor keeps its own state for each job (lease token, pid, attempt) in `executor/<id>.json`,
out of the job's folder, which the agent can write.

Jobs are not children of the daemon. When the daemon stops, they keep running; when it starts, it
finds this node's leased and running jobs, checks each pid against `/proc/<pid>/stat` (start time
included, so a reused pid does not count), and resumes watching the live ones. A job whose process
died while the daemon was down finishes from its `status.json`, or fails as retryable without one.
In a container the jobs share the container's life, so a container restart ends them and the queue
gives them back.

Worktrees share their project's repository, so one job can break the next: a test that runs
`git config` with an inherited `GIT_DIR` rewrites the shared config, and a shallow fetch makes the
shared repository shallow. The legacy VM learned this the hard way. The executor snapshots the
shared repository's protected config keys and shallow state before a job, and after it restores
both, keeps a copy of what the job changed in the job's folder, and reports it with the result.

## The orchestrator

The orchestrator agent runs in a tmux session `vespiary-orchestrator` on a dedicated tmux socket
(`tmux -L vespiary`), in `$VESPIARY_HOME/orchestrator`, which holds its instructions file
(`CLAUDE.md` or `AGENTS.md`, built from Vespiary's prompt plus `orchestrator.promptAppend` and the
project list). It reaches Vespiary only through MCP, with an `orchestrator` token.

Its loop is MCP calls: read the live status and open requests, reply, read finished jobs and their
results, acknowledge them, queue new jobs and reviews, publish the board, and ask people with
`notify_humans` or `request_approval`. Reviews are jobs of kind `review` with a parent; the
instructions cap the rounds (`swarm.review.maxRounds`) and sort findings into blockers and minor
notes, so a review never loops forever.

A guard watches the pane. When the pane has not changed for `orchestrator.guard.nudgeAfterIdleSec`,
no busy hint shows, and work is waiting (an open request, a finished job not acknowledged, a decided
approval), it types a one-line nudge, never while a dialog is open. When nudges do not help, it
restarts the agent with its session continued, at most once per `restartMinIntervalSec`. An idle
orchestrator with nothing to do gets heartbeats on the `heartbeatAfterMin` schedule. Messages from an
owner are typed into the pane right away, marked `[chat from <name> via <platform>]`.

To watch or answer it yourself, `vespiary orchestrator attach` (or `tmux -L vespiary attach -t
vespiary-orchestrator`; detach with Ctrl-b d). Vespiary never answers a dialog in the pane; one left
open longer than the approval timeout raises an alert.

In `headless` mode there is no tmux: each wake runs one non-interactive turn of the provider with the
batched events, resuming the same session.

## Leadership and failover

Leadership is a row in `leases`, taken and renewed with compare-and-set on an epoch: TTL 20 seconds,
renewed every 5. A node steps down when it cannot renew for half the TTL; another takes over after
the TTL. The epoch is a fencing token for leader-only work. On becoming leader a node starts the
orchestrator fresh, with a resume prompt built from the board, the open requests, the queue and
recent events. The agent's own transcript stays on the node that ran it, so a failover continues the
work, not the conversation. [cluster.md](cluster.md) has the modes and when to use each.

## Where things live

`VESPIARY_HOME` is `$XDG_DATA_HOME/vespiary` (`~/.local/share/vespiary`) by default and
`/var/lib/vespiary` in the container:

| Path                         | What                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------- |
| `config.yaml`                | Bootstrap config ([configuration.md](configuration.md))                           |
| `master.key`                 | The key that encrypts secrets. Back it up.                                        |
| `vespiary.db`                | The SQLite store                                                                  |
| `node-id`                    | This node's id                                                                    |
| `run/`                       | The unix socket and the pidfile                                                   |
| `repos/<project>/`           | Clones                                                                            |
| `worktrees/<project>/<job>/` | Job worktrees                                                                     |
| `jobs/<job>/`                | `prompt.md`, `output.jsonl`, `stderr.log`, `result.md`, `status.json`, `scratch/` |
| `orchestrator/`              | The orchestrator's working folder and instructions                                |
| `files/`                     | Attachments received over chat                                                    |
| `messaging/`                 | Platform caches                                                                   |
| `logs/`, `backups/`          | Logs and backups                                                                  |
