# Architecture

Vespiary is one Node.js daemon per machine, a store, and the processes the daemon starts: the
orchestrator agent and one process per job. This page explains how they fit together.

## The daemon

`vespiary daemon` runs one Fastify app on two listeners:

- TCP, `listen.host:listen.port` (default `127.0.0.1:7700`): the REST API under `/api/v1`, server-sent
  events at `/api/v1/events`, MCP at `/mcp`, the dashboard at `/`, `/healthz`, `/readyz` and
  Prometheus metrics at `/metrics`. The API, the event stream and MCP need a passkey session or a
  bearer token. `/healthz`, `/readyz` and the dashboard's files are open, and `/metrics` is open to
  requests made directly from this host.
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
WhatsApp session). Apart from one query that reads the database's clock, no SQL lives outside
`src/store` and `src/services`. The REST routes, MCP tools, chat commands, CLI and modules all call
the same services, so an action does the same thing from the CLI, the dashboard, chat or MCP.

Secrets are encrypted with AES-256-GCM under the master key (`$VESPIARY_HOME/master.key`, or
`VESPIARY_MASTER_KEY`). Everything else stores a `secret:<id>` reference. The API never returns a
plaintext secret, only whether it is set and a fingerprint (an HMAC keyed from the master key, HKDF
info `vespiary:secret-fingerprint`).

## Events

Every state change appends a row to `events` in the same transaction as the change, and goes out on
an in-process bus after the commit. The dashboard follows them over SSE (`GET /api/v1/events`, which
replays from an id and then streams), chat progress subscribes to them, and on PostgreSQL each member
tails the table every second, so events from other nodes arrive too. Event payloads carry ids, never
secrets.

## The queue

```mermaid
stateDiagram-v2
  [*] --> queued: enqueue
  queued --> leased: lease (node, token, 60 s)
  leased --> running: agent started
  running --> succeeded
  running --> failed: not retryable
  running --> queued: retryable or lease expired, attempts left (backoff)
  running --> parked: retryable or lease expired, attempts used up
  queued --> parked: held by a human
  queued --> cancelled
  running --> cancelled
  parked --> cancelled
  parked --> queued: resume or retry
  cancelled --> queued: resume or retry
  failed --> queued: retry
```

A `leased` job fails, expires and is cancelled the same ways as a `running` one. `failed` is final
unless someone retries the job.

Jobs are ordered by priority (higher first), then by rank, then by age. Moving a job up, down, to the
top or to the bottom changes its rank; crossing into another priority takes that priority. Leasing
is atomic (SQLite `BEGIN IMMEDIATE`; on PostgreSQL a guarded `UPDATE ... WHERE state = 'queued'`, so
a job another node claimed first is skipped), and every lease carries a random token. Every later
call (heartbeat, running, complete, fail) must present it, so a node that lost its lease, for
example after a network split, can never overwrite a job another node now holds.

Each node calls `reclaimExpired` every 15 seconds: a leased or running job whose lease ran out goes
back to the queue with the attempt counted, or to `parked` when attempts are used up.

The token stops a node that lost its lease from writing. The executor also stops it from running
the job: when it cannot renew a lease for `max(2 × heartbeat, lease TTL − cancel grace − 2 s − 1 s)`
(47 seconds with the defaults), it stops the agent, so the agent is gone before the lease runs out.
On start, it also stops anything left over from jobs this node no longer holds. Together with
reattaching live jobs after a restart (see [Jobs](#jobs)), this means no job is lost and no job runs
on two nodes at once.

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
4. starts `vespiary exec-wrapper --job <id>` as a detached process in its own process group. It
   runs as a transient systemd user unit (`vespiary-job-<id>`) when `executor.launcher` allows it,
   or as the agent user through the agent launcher ([security.md](security.md#agent-user)). A job
   leased again on the same node first waits for its previous attempt to stop. The wrapper runs the
   project's setup command in a new worktree, then the agent CLI, streams its output to
   `jobs/<id>/output.jsonl`, counts tokens, and writes `status.json` when the agent exits;
5. heartbeats the lease every 15 seconds while the process lives, then records usage, keeps the first
   lines of `result.md` as the job's summary, pushes the branch if the project says so, and completes
   or fails the job, retrying the result for up to about a minute and a half while it holds the
   lease and the queue is unreachable. The job's token is revoked.

The executor keeps its own state for each job (lease token, attempt, phase) in `executor/<id>.json`,
out of the job's folder, which the agent can write.

Jobs are not children of the daemon. When the daemon stops, they keep running; when it starts, it
finds this node's leased and running jobs, checks each pid against `/proc/<pid>/stat` (start time
included, so a reused pid does not count), and resumes watching the live ones. A job whose process
died while the daemon was down finishes from its `status.json`, or fails as retryable without one.
In a container the jobs share the container's life, so a container restart ends them and the queue
gives them back.

Worktrees share their project's repository, so one job can break the next: a test that runs
`git config` with an inherited `GIT_DIR` rewrites the shared config, and a shallow fetch makes the
shared repository shallow. The executor snapshots the shared repository's protected config keys
and shallow state before each job. After the job, it restores both, saves a copy of what the job
changed in the job's folder, and reports it with the result.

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
approval), it types a one-line nudge, never while a dialog is open. When the pane stays idle for
`restartAfterIdleSec`, it restarts the agent with its session continued, at most once per
`restartMinIntervalSec`. An idle orchestrator with nothing to do gets heartbeats on the
`heartbeatAfterMin` schedule. All of these are under `orchestrator.guard`. Messages from an
owner are typed into the pane right away, marked `[chat from <name> via <platform>]`.

To watch or answer it yourself, `vespiary orchestrator attach` (or `tmux -L vespiary attach -t
vespiary-orchestrator`; detach with Ctrl-b d). Vespiary never answers a dialog in the pane; one left
open longer than the approval timeout raises an alert.

With `orchestrator.mode: headless` there is no tmux: each wake runs one non-interactive turn of
the provider with the batched events, resuming the same session.

## Leadership and failover

One node at a time holds the leader lease and runs the orchestrator and messaging. If it dies,
another node takes over and restarts the orchestrator from the board, the queue and recent events.
[cluster.md](cluster.md#how-leadership-works) has the timings, the fencing and the modes.

## Where things live

`VESPIARY_HOME` is `$XDG_DATA_HOME/vespiary` (`~/.local/share/vespiary`) by default and
`/var/lib/vespiary` in the container:

| Path                         | What                                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| `config.yaml`                | Bootstrap config ([configuration.md](configuration.md))                                  |
| `master.key`                 | The key that encrypts secrets. Back it up.                                               |
| `vespiary.db`                | The SQLite store                                                                         |
| `node-id`                    | This node's id                                                                           |
| `run/`                       | The unix socket and the pidfile                                                          |
| `repos/<project>/`           | Clones                                                                                   |
| `worktrees/<project>/<job>/` | Job worktrees                                                                            |
| `jobs/<job>/`                | `prompt.md`, `output.jsonl`, `stderr.log`, `result.md`, `status.json`, `pid`, `scratch/` |
| `executor/<job>.json`        | The executor's state for each job                                                        |
| `orchestrator/`              | The orchestrator's working folder and instructions                                       |
| `files/`                     | Attachments received over chat                                                           |
| `accounts/<id>/`             | Login state of `--cli-login` accounts                                                    |
| `gate.json`                  | The confirmation gate's settings, read by its hook                                       |
| `logs/`                      | The confirmation gate's audit log (`gate-audit.jsonl`)                                   |
| `node-token`                 | A satellite's node token, written by `init --join`                                       |
