# Cluster

One machine is enough for most people. Add more when you want more machines running jobs, or want
the orchestrator to keep going when a machine dies. Each node sets its mode with `cluster.mode`.

| Mode         | Store                          | Runs                                        |
| ------------ | ------------------------------ | ------------------------------------------- |
| `standalone` | Its own SQLite (or PostgreSQL) | Everything. The default.                    |
| `member`     | A shared PostgreSQL            | Everything; one member leads at a time      |
| `satellite`  | None of its own for jobs       | Jobs only, leased from a primary over HTTPS |

A satellite needs no open port, VPN or tailnet: it keeps [one outbound tunnel](#the-tunnel) to the
primary's HTTPS address, so it works from behind NAT.

## Which one to pick

- **More capacity:** keep your main machine `standalone` as the primary, and add helpers as
  `satellite`s: a desktop that runs jobs when it is on, a GPU box, a cloud VM for a big batch.
  Satellites need only the primary's URL and a token, can come and go, and never see your secrets.
- **No single point of failure:** run two or three `member`s on a highly available PostgreSQL, such
  as [CloudNativePG](https://cloudnative-pg.io) on Kubernetes or a managed one. Any member can take
  over the orchestrator and the chat bots within 25 seconds of the leader dying. The database is
  then the part that must not fail.

For a first cluster, keep a standalone primary and add satellites. The primary keeps everything in
one SQLite file you can back up, and losing a satellite loses only its running jobs, which go back
to the queue. You can mix both: members for failover, and satellites joined to the members' public
URL for capacity.

Keep every node on the same minor version of Vespiary. `init --join` warns when the primary's
differs. Upgrade the primary (and members) before the satellites: a newer satellite may send fields
an older primary refuses, such as the per-provider limits of local model providers, and then
leases nothing until the primary catches up.

## How leadership works

Standalone nodes and members elect a leader with a lease named `leader` in the store. A standalone
node always wins its own election, and satellites never lead.

- The lease lasts 20 seconds, and the leader renews it every 5.
- A leader that cannot renew for 10 seconds steps down. Its leader-only modules get 8 seconds to
  stop, so they are gone before the lease expires.
- Another node takes the lease once it expires, so a failover takes 15 to 25 seconds.
- A clean stop releases the lease, so a planned restart hands over at once.
- Each new lease gets a higher epoch. Before anything that must not happen twice, such as sending
  chat messages, typing into the orchestrator or starting its session or a headless turn, the
  leader checks that its epoch is still current, and stops if not.

On PostgreSQL, members read lease times from the database's clock and warn when their own clock is
more than 2 seconds off. Run NTP on every member anyway.

Only the leader runs the orchestrator and the chat bots. Every node runs the rest, so you can use
the dashboard and the CLI on any member. A satellite's own dashboard and CLI see only its local
accounts: use the primary for everything else.

### What a failover keeps

The queue, jobs, requests, approvals, settings, chat sessions (WhatsApp included) and events live in
PostgreSQL, so they all survive. Jobs that were running on the dead node go back to the queue after
60 seconds without a heartbeat. Chat messages queued while no node led are sent by the new leader.

The new leader starts the orchestrator fresh, with a resume prompt built from the board, open
requests, the queue and recent events. The old transcript stays on the machine that ran it, so the
new orchestrator continues the work, not the conversation.

## Node health

Every node heartbeats every 15 seconds. A node silent for 60 seconds is `stale`, and the leader
posts an alert to the chat groups, and another when it comes back. A node with neither `agents` nor
`runners`, such as a laptop that only shares files, is `asleep` instead and raises no alert. `vespiary nodes ls`, or the
dashboard's Nodes page, shows each node's health, capacity and running jobs, and which one leads.

To take a node out for maintenance, drain it. It finishes what it runs and leases nothing new.

```sh
vespiary nodes live <node-id>        # ask a node how it is, over its tunnel
vespiary nodes drain <node-id>
vespiary nodes undrain <node-id>
vespiary nodes rm <node-id>          # forget a node that is gone for good
```

`nodes rm` refuses while the node still holds jobs. To retire a satellite, also revoke its token
(`vespiary tokens ls`, then `vespiary tokens revoke <id>`), or it joins again the next time it
starts.

## Capabilities

What a node does is a set of capabilities, each optional:

| Capability | What the node does                                | Platforms             |
| ---------- | ------------------------------------------------- | --------------------- |
| `agents`   | Leases and runs agent jobs                        | Linux                 |
| `runners`  | Hosts remote runner instances (coming next)       | Linux                 |
| `files`    | Shares folders its own config names (coming next) | Linux, macOS, Windows |

A node starts with `cluster.capabilities` from its config, or `agents` when that is unset, and
the store keeps the set from then on. Admins change it from any node of the cluster:

```sh
vespiary nodes capabilities <node-id>                    # show them
vespiary nodes capabilities <node-id> --disable agents   # stop running jobs there
vespiary nodes capabilities <node-id> --enable agents,files
```

A node without `agents` leases no jobs and reports capacity 0, by design: doctor and the providers
page don't ask it for agent logins, and the dashboard shows it as "no jobs", not broken. Running
jobs finish. Unlike draining, which is for maintenance, this is what the node is for. A capability
the node's platform can't serve is refused. Each change is audited and emits `node.capabilities`,
and a satellite picks it up on its next heartbeat. The
[unified nodes design](design/unified-nodes.md) has what comes next.

## Members

Every member needs the same PostgreSQL URL, the same master key, `cluster.mode: member` and its
own `cluster.nodeName`:

```sh
openssl rand -base64 32 > /etc/vespiary/master.key   # once; copy the same file to every member
export VESPIARY_STORE_URL=postgres://vespiary:...@db.example.com/vespiary
export VESPIARY_MASTER_KEY_FILE=/etc/vespiary/master.key   # or VESPIARY_MASTER_KEY
export VESPIARY_CLUSTER_MODE=member
vespiary init --non-interactive --node-name node-a
vespiary daemon
```

Generate the master key before the first `init`, which otherwise creates a new one. A member with a
different key cannot read the secrets the others stored.

Give the dashboard one address that reaches any member, such as a load balancer or a Kubernetes
Service, and list it in `dashboard.origins`.

Agent CLI logins live in each node's `$VESPIARY_HOME/accounts/`, so log in on every member. API key
and OAuth token accounts are in the store and work everywhere.

To try it on one machine, `deploy/compose/compose.cluster.yaml` runs two members and PostgreSQL.
The Helm chart runs members as a StatefulSet ([deployment/kubernetes.md](deployment/kubernetes.md)).

## Satellites

A satellite leases jobs from a primary with a `node` token, runs them with its own agent
CLIs and accounts, and reports progress, usage and results back. It has no access to the primary's
store, secrets, chat or settings.

```sh
# On the primary: create a token for the satellite
vespiary tokens create --role node --label gpu-box

# On the satellite: join with that token, then add its own accounts
vespiary init --non-interactive --join https://vespiary.example.com --token - \
  --node-name gpu-box --labels gpu --capacity 2 --service systemd-user
vespiary accounts add codex --cli-login
```

Running agents is optional. `--capabilities none` (or `files`, once file sharing lands) joins a
node that runs no jobs, needs no agent CLI or account, and can get `agents` later from the
primary. An interactive `init` asks, and offers agent CLIs only when the answer includes
`agents`.

The first node that joins with a token binds it to its node id, and nobody else can use it after
that. To bind it up front, create it with `--scope node:<id>`.

`--service systemd-user` installs and starts the daemon, which `accounts add` needs. Without
systemd, run `vespiary daemon` and add accounts from a second terminal. `init --join` also stores
`--account` and an init file's `seed.accounts` on the satellite. It ignores projects, people and
channels, which live on the primary.

`init --join` checks that the URL answers, that the token is a `node` token, and that the target is
not itself a satellite. It accepts plain `http://` only for loopback. `--insecure` allows it
elsewhere, for a private network you trust. The primary needs no VPN or tailnet to reach the
satellite: the satellite only connects out, to the URL it joined.

A job with labels runs only on a node that has all of them. A job without labels runs anywhere.
A job also needs its project's labels. The `gpu` label is special: `--gpu` adds it, and a node runs
at most `cluster.gpuCapacity` (default 1) jobs with it at once
([deployment/bare-metal.md](deployment/bare-metal.md#gpu-containers)).

```sh
vespiary queue add -p web --gpu "Train the model"         # any node labelled gpu
vespiary queue add -p web --node <id> "Train the model"   # this node only
```

What stays where:

- **Repositories:** the project comes with the lease, and the satellite clones it itself, so it
  needs read access to the repository, and write access to push. `path` projects must exist at the
  same path on the satellite.
- **MCP:** each job gets an `agent` token from the primary, which revokes it when the job ends. The
  worker reaches the primary's MCP at `instance.publicUrl`, or at the join URL when that is unset,
  so that address must be reachable from the satellite.
- **Settings:** the satellite keeps its own `executor` settings, so commit signing and the commit
  author (`executor.gitUser`) are set on each satellite. With signing on, set
  `executor.gitUser.email` there too: commits signed as the default `vespiary@localhost` are
  unverified, and a remote that requires verified signatures rejects the push (GitHub's GH013). The
  job still succeeds, with `pushError` saying why, and `vespiary doctor` and the daemon's log warn
  about the default email.
- **Job files:** `output.jsonl` and the logs stay on the satellite. The primary gets the summary,
  `result.md` (up to 64 KB, kept in the store so every node serves it), usage and samples. While
  the satellite's tunnel is up, the primary's `vespiary jobs output` and `log`, follow included, and
  the dashboard read the files from the satellite through it.

If the primary is unreachable, running jobs keep going and the satellite keeps retrying. When it
cannot renew a job's lease for most of the lease's life, it stops the job itself, so two nodes never
run it at once. It retries delivering a result for up to about a minute and a half while it holds
the lease. If the primary stays unreachable longer, the lease runs out and the job goes back to the
queue and runs again. Lost answers do no harm: a retried lease request gets the lease already given,
and a usage report sent twice counts once.

### The tunnel

Once joined, a satellite opens one WebSocket to the primary (`wss://<primary>/api/v1/cluster/tunnel`,
`ws://` for a loopback primary) with its node token, and keeps it open. Nothing listens on the
satellite. The tunnel carries:

- **The satellite's calls:** join, heartbeats, leases, results, usage and samples, the same calls
  and checks as over HTTPS. While the tunnel is down, they go over HTTPS, so a tunnel that never
  comes up costs nothing but a warning in the log.
- **The primary's calls to the node:** its health and status (`vespiary nodes live <node-id>`,
  `GET /api/v1/nodes/:id/live`) and the job files it keeps. Runners and file sharing will use it
  too. These are reads, so a call in flight when the tunnel drops is sent again when it comes back,
  for up to its timeout.

The primary pings every tunnel every 15 seconds and drops one that misses a pong. The satellite
reconnects after 45 seconds without a ping, backing off from 2 to 60 seconds. `vespiary nodes ls`
and the Nodes page show each satellite's tunnel as up or down.

A reverse proxy in front of the primary must pass WebSocket upgrades on `/api/v1/cluster/tunnel`
and keep idle connections open for more than 30 seconds. With Caddy and Traefik that works as is;
with nginx, add `proxy_http_version 1.1` and the `Upgrade` and `Connection` headers to that
location. An older primary without the tunnel answers the upgrade with 404, and the satellite keeps
using HTTPS.

`cluster.transport: https` (or `VESPIARY_NODE_TRANSPORT=https`) turns the tunnel off on a satellite.
It then only polls, as before, and the primary can't call it. [security.md](security.md#node-tunnels)
explains what a tunnel can and can't do.

Each member of a PostgreSQL cluster holds the tunnels of the satellites connected to it. A call to
a satellite whose tunnel is on another member fails with `E_UNAVAILABLE` for now; point satellites
at one member's address, or ask that member.
