# Cluster

One node is enough for most people: one machine runs the daemon, the orchestrator, the chat bots and
the swarm. A cluster helps when you want more machines running jobs, or when the orchestrator must
keep going if a machine dies. Vespiary has three modes, set per node with `cluster.mode`.

| Mode         | Store                          | Runs                                        | For                                                                   |
| ------------ | ------------------------------ | ------------------------------------------- | --------------------------------------------------------------------- |
| `standalone` | Its own SQLite (or PostgreSQL) | Everything                                  | One machine. The default.                                             |
| `member`     | A shared PostgreSQL            | Everything; one member leads at a time      | Failover: any member can take over the orchestrator and the chat bots |
| `satellite`  | None of its own for jobs       | Jobs only, leased from a primary over HTTPS | Extra capacity on machines that should not hold the data              |

## Which one to pick

- **One machine:** `standalone`. Nothing to set up.
- **One main machine plus helpers** (a desktop that runs jobs when it is on, a GPU box, a cloud VM
  you start for a big batch): the main machine stays `standalone` and is the primary, the helpers
  are `satellite`s. Satellites need nothing but the primary's URL and a token, can come and go, and
  never see your secrets: each one keeps its own provider accounts.
- **No single point of failure:** two or three `member`s sharing a PostgreSQL that is itself highly
  available, for example [CloudNativePG](https://cloudnative-pg.io) on Kubernetes or a managed
  PostgreSQL. If the leader dies, another member takes over within 25 seconds and restarts the
  orchestrator. The database is then the part that must not fail.

You can mix them: members for failover, and satellites joined to the members' public URL for
capacity.

For a first cluster, use a standalone primary with satellites. It is the smallest change from one
node. The primary keeps everything in one SQLite file you can back up, and if you lose a satellite
you lose only the jobs it was running, which go back to the queue.

Keep every node on the same minor version of Vespiary; `init --join` warns when the primary's
differs.

## How leadership works

Standalone and member nodes run a leader election, a lease named `leader` in the store, taken and
renewed by compare-and-set:

- the lease lasts 20 seconds and the leader renews it every 5;
- a leader that cannot renew for 10 seconds (half the lease, on its monotonic clock) steps down.
  Its leader-only modules get 8 seconds to stop, so they are gone before the lease expires and
  another node can take it;
- on PostgreSQL, members read lease times from the database's clock and warn when their own clock is
  more than 2 seconds off. Run NTP on every member anyway;
- another node takes the lease once it has expired, so a failover takes 15 to 25 seconds;
- each new lease gets a higher epoch, a fencing token: before something that must not happen twice
  (sending chat messages, typing into the orchestrator, starting its session or a headless turn),
  the leader re-checks that its epoch is still current and stops if not;
- a clean stop releases the lease, so a planned restart hands over at once.

A standalone node runs the same election against its own store and always wins it. Satellites never
lead.

Only the leader runs the orchestrator and the chat bots. Every node runs the executor (and leases
jobs), the janitor for its own disk, the API, the MCP server and the dashboard, so any member can
serve the dashboard and the CLI. A satellite's own dashboard and CLI see only its local accounts; use
the primary for everything else.

### What a failover keeps

The queue, jobs, requests, approvals, settings, chat sessions (WhatsApp included) and events live in
PostgreSQL, so they all survive. Jobs that were running on the dead node expire after 60 seconds
without a heartbeat and go back to the queue. The new leader starts the orchestrator fresh, with a
resume prompt built from the board, open requests, the queue and recent events. The orchestrator's
own transcript stays on the machine that ran it, so the new one continues the work, not the
conversation.

Chat messages queued while no node led (for example `notify_humans` calls during the failover) are
delivered by the new leader.

## Node health

Every node heartbeats every 15 seconds. A node silent for 60 seconds is `stale`, and the leader
posts an alert to the chat groups; another when it comes back. `vespiary nodes ls` (or the
dashboard's Nodes page) shows each node's health, capacity, running jobs and the leader.

To take a node out for maintenance, drain it: it finishes what it runs and leases nothing new.

```sh
vespiary nodes drain <node-id>
vespiary nodes undrain <node-id>
vespiary nodes rm <node-id>          # forget a node that is gone for good
```

`nodes rm` refuses while the node still holds jobs. To retire a satellite, also revoke its token
(`vespiary tokens ls`, then `vespiary tokens revoke <id>`), or it joins again the next time it
starts.

## Members

Every member needs:

- the same PostgreSQL URL (`VESPIARY_STORE_URL=postgres://...`),
- the same master key (`VESPIARY_MASTER_KEY` or `VESPIARY_MASTER_KEY_FILE`), or the secrets one
  member stored are unreadable on the others. Generate it once with `openssl rand -base64 32` and
  copy it to each member: `init` creates a new one when the file is missing,
- `cluster.mode: member` (`VESPIARY_CLUSTER_MODE=member`),
- a distinct `cluster.nodeName`.

```sh
openssl rand -base64 32 > /etc/vespiary/master.key   # once; copy the same file to every member
export VESPIARY_STORE_URL=postgres://vespiary:...@db.example.com/vespiary
export VESPIARY_MASTER_KEY_FILE=/etc/vespiary/master.key
export VESPIARY_CLUSTER_MODE=member
vespiary init --non-interactive --node-name node-a
vespiary daemon
```

Give the dashboard one address that reaches any member (a load balancer, a Kubernetes Service), and
list it in `dashboard.origins`. Each member needs its own agent CLI logins, since login accounts live
in each node's `$VESPIARY_HOME/accounts/`; API key and OAuth token accounts are in the store and work
everywhere.

`deploy/compose/compose.cluster.yaml` runs two members and PostgreSQL on one machine to try it, and
the Helm chart runs members as a StatefulSet ([deployment/kubernetes.md](deployment/kubernetes.md)).

## Satellites

A satellite leases jobs from a primary over HTTPS with a `node` token, runs them with its own agent
CLIs and accounts, and reports progress, usage and the result back. It has no access to the
primary's store, secrets, chat or settings.

On the primary, create a token for the satellite:

```sh
vespiary tokens create --role node --label gpu-box
```

The first node that joins with a token binds it to that node's id; nobody else can use it after.
`--scope node:<id>` binds it to a node id up front.

On the satellite:

```sh
vespiary init --non-interactive --join https://vespiary.example.com --token - \
  --node-name gpu-box --labels gpu --capacity 2 --service systemd-user
vespiary accounts add codex --cli-login        # accounts are per satellite
```

`--service systemd-user` installs and starts the daemon, which `accounts add` talks to. Without
systemd, run `vespiary daemon` and add accounts from a second terminal. `init --join` also takes
`--account` (and an init file's `seed.accounts`) and stores them on the satellite, whose executor
picks accounts from its own store; projects, people and channels given to a satellite are ignored,
since they live on the primary.

`init --join` checks that the URL answers, that the token is a `node` token, and that the target is
not itself a satellite. Plain `http://` is accepted only for loopback; `--insecure` allows it
elsewhere, for a private network you trust (a WireGuard or Tailscale address, say).

A job with labels runs only on a node that has all of them; a job without labels runs anywhere.
Queue a job for a label with `vespiary queue add -p web --label gpu "Train the model"`, or for one
node with `--node <id>` instead of `--label`.

What stays where:

- The job's project comes from the primary with the lease, and the satellite clones it itself, so it
  needs read (and, for pushing, write) access to the repository. `path` projects must exist at the
  same path on the satellite.
- Each job gets an `agent` token minted by the primary, so the worker's MCP calls (progress,
  questions, approvals) reach the primary. The primary revokes it when the job ends. The worker
  reaches the primary's MCP at `instance.publicUrl`, or at the URL the satellite joined with when
  that is unset, so that address must be reachable from the satellite.
- Job files (`output.jsonl`, logs) stay on the satellite; the primary gets the result summary,
  `result.md` (up to 64 KB, kept in the store so every node serves it), usage and samples. Usage
  records carry a key, so a report sent again after a lost answer counts once.
- If the primary is unreachable, running jobs keep going and the satellite keeps retrying. If it
  cannot renew a job's lease for most of the lease's life, the satellite stops the job itself, before
  the primary gives it back to the queue, so two nodes never run it at once. Delivering a result is
  retried for up to about a minute and a half while the satellite still holds the lease. If the
  primary stays unreachable longer, the lease runs out and the job goes back to the queue and runs
  again.
- A lease request whose answer was lost is retried with the same `requestId`, and the primary
  answers it with the lease it already gave, so a dropped response does not strand a job.
