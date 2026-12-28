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

Run every node on the same version of Vespiary, except while you upgrade. Drain the cluster and
stop every member sharing PostgreSQL before starting any upgraded member. Upgrade the primary or
members first, then the satellites
([Upgrades](deployment/bare-metal.md#several-nodes)). `init --join` warns when the primary's
minor version differs from the node's.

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
sends an alert by private message, and another when it comes back. A node with neither `agents` nor
`runners`, such as a laptop that only shares files, is `asleep` instead and raises no alert.
`vespiary nodes ls`, or the dashboard's Nodes page, shows each node's health, capacity and running
jobs, and which one leads.

On the Nodes page, each node's card has its **Info** (its role, platform, version, what it does,
and every component it runs with the installed and latest versions), **Update** (the updates
available there, the same as on the [Updates](updates.md) page), **Housekeeping**, **Files**,
**Drain** and **Remove**. A satellite's are reached over its tunnel. When it is offline, or too old
for its Housekeeping, those buttons are disabled and the card says why; so is another member's
**Files**, which only its own dashboard reaches.

### Capacity

A node runs at most its own `cluster.capacity` jobs at once (`init --capacity`,
`VESPIARY_NODE_CAPACITY`), or `swarm.maxConcurrentJobs` from the settings it reads when its config
sets none, less the [runner slots](runners.md) running on it. A node without `agents` runs none.
Members share their settings; a satellite reads its own, not the primary's, and reports its limit
in its heartbeat. `vespiary nodes ls`, `vespiary executor`, `vespiary providers` and
`vespiary doctor` show the limit that applies and where it comes from, as in
`2 (cluster.capacity)`, `3 (swarm.maxConcurrentJobs)` or `0 (swarm.maxConcurrentJobs, paused)`;
the JSON has them as `jobCapacity`. On the dashboard a node's Info says it in words, such as
**2, set on this node**. Until a satellite has reported
its limit, the primary knows it only when its `cluster.capacity` is set. When an admin switches `agents` off
for a satellite, the primary shows 0 at once, before the satellite's next heartbeat says so.

To take a node out for maintenance, drain it. It finishes what it runs and leases nothing new. The
drain is stored, so it lasts through restarts of the node and of the primary until you undrain it.
Drain the node before stopping it for a planned restart. The leader suppresses new heartbeat
alerts while it is drained. The dashboard still shows when its heartbeat is stale.
One kind of job still starts on a primary that is drained or at its job limit: a [merge queue
candidate that only its signer may sign](security.md#git-accounts-and-signing) and that needs only
Git. It runs no agent and no command of the project, and none starts while an update of the node
waits or runs. A job of the merge queue that regenerates files with a command of the repository is
not one of them: while the primary is drained or its job limit is 0, the entry fails and says what
to do.

```sh
vespiary nodes live <node-id>        # ask a node how it is, over its tunnel
vespiary nodes drain <node-id>
vespiary nodes undrain <node-id>
vespiary nodes rm <node-id>          # forget a node that is gone for good
```

`nodes rm` refuses while the node still holds jobs, so drain it first. Removing a satellite also
ends its node token: it cannot join, lease jobs or open its tunnel again until you give it a new
token with `vespiary nodes add`. The machine keeps its provider sign-ins, its configuration with the
old token and its data. Delete what you no longer need, and stop Vespiary there.

### Housekeeping

Each node runs its own janitor, which cleans up idle worktrees, old logs and job files (and, on the
leader, old events, samples and audit rows) as its disk fills. A node's **Housekeeping** on the
Nodes page, or `vespiary janitor report|run --node <id or name>`, shows its last pass (when, the
disk level and use, what it freed or could free, and each action) and runs a dry run or a real one,
a full pass if you ask:

```sh
vespiary janitor report --node <node-id>
vespiary janitor run --node <node-id>            # a dry run
vespiary janitor run --node <node-id> --apply    # clean up
```

A satellite's pass runs on the satellite, asked over its tunnel, and its report stays there. A
member's last report is in the store the members share, but each member runs its own passes: run
`vespiary janitor run` on it. Running a pass is for admins, and a real one is audited as
`janitor.run` with the node as its target, a failed one too, with its error: a satellite that did
not answer in time may have cleaned up already. Reading the report is for readers.

## Capabilities

What a node does is a set of capabilities, each optional:

| Capability | What the node does                                                                                        | Platforms             |
| ---------- | --------------------------------------------------------------------------------------------------------- | --------------------- |
| `agents`   | Leases and runs agent jobs                                                                                | Linux, macOS          |
| `runners`  | Hosts Claude and GitHub Actions runners, and experimental Codex remote control ([runners.md](runners.md)) | Linux                 |
| `files`    | Shares the folders named in its own config                                                                | Linux, macOS, Windows |

On macOS, `agents` runs local-model jobs only (`ollama` and `mlx`, through OpenCode): a Mac is there
for its Apple-silicon GPU, and its executor starts jobs detached as the daemon's user, with no
[agent user](security.md#agent-user), systemd unit or cgroup accounting
([local models](providers.md#local-models-ollama-and-mlx)). The primary holds a Mac to them by the
platform its node token first joined with, never by what the node asks for later: a job there can
read that token. A later join through the token that reports another platform is refused and
recorded in the audit log as `cluster.join.refused`. To move a node to another platform, remove it
with `vespiary nodes rm`, which ends its token, and join it with a new `node` token.

A node starts with `cluster.capabilities` from its config, or, when that is unset, `agents` on
Linux and nothing on a Mac, and the store keeps the set from then on. Admins change it from any
node of the cluster:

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
# On the primary: create a token for the satellite, and the command that joins it
vespiary nodes add gpu-box --capabilities agents

# On the satellite: run that command, then add its own accounts
VESPIARY_NODE_TOKEN=vsp_... \
  vespiary init \
  --join https://vespiary.example.com \
  --token env:VESPIARY_NODE_TOKEN \
  --node-name gpu-box \
  --capabilities agents
vespiary accounts add codex --cli-login
```

On the dashboard, **Add node** on the Nodes page does the same: it creates the token (admins only,
audited as `token.create`, with an expiry if you pick one) and shows the whole command with the
token in it once, ready to copy. `nodes add` prints it once too. Both use `instance.publicUrl`,
else the first dashboard origin, else the address you reached the primary at (`--join-url` on the
CLI), and warn when that address only works from the primary itself or is plain `http://`. The token
travels in an environment variable, not as an argument, so `ps` never shows it; once a node joins
with it, nobody else can. The shell you paste the command into keeps it in its history, though,
token and all: start it with a space where the shell skips such lines (bash with `ignorespace`, zsh
with `HIST_IGNORE_SPACE`), or clear the line after. `vespiary tokens create --role node --label
gpu-box` and `init --join ... --token -` (pasting the token at the prompt, so it stays out of the
history) still work, and `--non-interactive`, `--labels`, `--capacity` and
`--service systemd-user` add to the command as before. A satellite takes no nodes of its own: add
them on its primary.

Leave **Name** blank in **Add node** or omit the name from `vespiary nodes add` to let the joining
machine [choose a name from its hostname](configuration.md#bootstrap-config). The primary has the
last word on every name: one that means another node is not given. If two nodes still share a
name, Vespiary refuses the name and tells you both ids: use the
id, and set another `cluster.nodeName` on one of them. After `vespiary nodes rm` or a rename the old
name is free, and another node can take it: look at `vespiary nodes ls` before you use it again. The
token gets a generated label. The Linux, macOS and Windows commands all use the same default.

Before you reinstall a satellite under its old name, run `vespiary nodes rm <old id>`. Otherwise it
joins as `<name>-2`, and the old name still means the node that is gone. If that happened, remove the
old node and restart the satellite.

Running agents is optional. `--capabilities` picks what the node does when it joins, any of
`agents`, `runners` and `files`, or `none`: `--capabilities runners,files` joins a node that runs
no jobs, needs no agent CLI or account, hosts GitHub Actions runners
([runners.md](runners.md#on-satellites)) and shares folders, and the primary can change the set
later. An interactive `init` asks, offering only what the node's platform can
serve, and offers agent CLIs only when the answer includes `agents`.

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
  worker reaches the primary's MCP at the address the node joined with, whatever
  `instance.publicUrl` says. Jobs use this address directly, not through the tunnel, so it must
  serve `/mcp` and `/api/v1`, and the machine's `NO_PROXY` and trusted CAs must cover it.
- **Git:** the satellite asks the primary for each job's [git account and profile](cli.md#git),
  so its jobs clone, push and commit as the primary's projects say, and `ssh` and `gpg` profiles
  sign on the primary. With a `signer` profile the satellite uses
  [its own signer](security.md#git-accounts-and-signing). Without a profile for the project, the
  satellite's own `executor` settings apply: then set `executor.gitUser.email` there too, since commits signed as the default
  `vespiary@localhost` are unverified and a remote that requires verified signatures rejects the
  push (GitHub's GH013). The job still succeeds, with `pushError` saying why, and `vespiary doctor`
  and the daemon's log warn about the default email.
- **Unpushed work:** a review or fix of a commit that is not on the Git host yet waits for the node
  that has it, and so does a job whose base moved, until it is done. After the push, any node where
  the agent is signed in takes the next one. A node you chose for a job stays, for its reviews and
  fixes too. One you chose for a review or fix is for that job only. A job that moves to another
  node keeps a model you chose for it, but not the model preferred on the old node.
- **Recovering a Git branch**. In the **Details** of a review or fix, an admin can choose
  **Push parent branch** when the parent still holds the exact unpublished commit. This
  pushes once, even for a project that keeps branches local. On the parent job an admin can use **Push again** or `vespiary jobs push <id>` through
  the primary even if it runs no agents. Keep the satellite connected. The primary reads the saved
  commit through the tunnel in chunks, up to 2 GiB packed, and gives up on a transfer after 30
  minutes. The satellite leaves out what its remote branches hold, and in a blobless clone what it
  got from the Git host, so it needs no login for this. The primary fetches the project's branches
  and tags with the login that will push, into a temporary bare repository, and takes the commit
  only if every object it needs is there and what a push of it would send passes Git's strict
  checks. It checks the repository identity on both ends, and the normal branch and protection
  checks still apply. A branch of the job, or of work it continues (`vespiary/<job>` or a later
  round of it), is fast-forwarded as by any push. Any other branch is left alone, and the commit
  goes to the job's own `vespiary/<job>`. Once it is pushed, the satellite drops the ref that kept
  it. If the satellite is offline or too old,
  reconnect or upgrade it and retry. A missing original clone or a missing saved ref needs attention
  on the named node. Where the host has since dropped history that the commit builds on, such as a
  deleted branch, a full clone sends all of it. A blobless clone cannot, and the commit is not
  recovered.
- **Job files:** `output.jsonl` and the logs stay on the satellite. The primary gets the summary,
  `result.md` (up to 64 KB, kept in the store so every node serves it), usage and samples. While
  the satellite's tunnel is up, the primary's `vespiary jobs logs`, follow included, and the
  dashboard read the files from the satellite through it.

If the primary is unreachable, running jobs keep going and the satellite keeps retrying. When it
cannot renew a job's lease for most of the lease's life, it stops the job itself, so two nodes never
run it at once. It retries delivering a result for up to about a minute and a half while it holds
the lease. If the primary stays unreachable longer, the lease runs out and the job goes back to the
queue and runs again. Lost answers do no harm: a retried lease request gets the lease already given,
and a usage report sent twice counts once.

### The tunnel

Once joined, a satellite opens one WebSocket to the primary
(`wss://<primary>/api/v1/cluster/tunnel`, `ws://` for a loopback primary) with its node token, and
keeps it open. Nothing listens on the satellite. The tunnel carries:

- **The satellite's calls:** join, heartbeats, leases, results, usage, samples and its
  [updates](updates.md#several-nodes) report, the same calls
  and checks as over HTTPS. While the tunnel is down, they go over HTTPS, so a tunnel that never
  comes up costs nothing but a warning in the log.
- **The primary's calls to the node:** its health and status (`vespiary nodes live <node-id>`,
  `GET /api/v1/nodes/:id/live`), the job files it keeps, the folders it shares
  ([File sharing](#file-sharing)), its janitor: the last pass and a new one
  ([housekeeping](#housekeeping)), local models (list, pull and remove), and its GitHub
  Actions slots: what they do, a runner start
  with its single-use registration, a stop and the runner version to fetch
  ([runners.md](runners.md#on-satellites)), and the commit of a job whose branch was not pushed
  ([Satellites](#satellites)). Every call is safe to send twice (reads, file chunks
  written at their own offset, a drop, janitor pass, observation or start the node remembers, a
  stop of a stopped unit), so a call in flight when the tunnel drops is sent again when it comes
  back, for up to its timeout.

During the tunnel handshake the satellite advertises extra calls it supports, such as
housekeeping. The primary ignores unknown names and only sends advertised extensions.
If the satellite lacks an extension, the API returns `409` for that operation. A call the
satellite does not recognize closes the tunnel.

By default the primary pings every tunnel every 15 seconds and drops one that misses a pong, and
the satellite reconnects after 45 seconds without a ping, backing off from 2 to 60 seconds
([tunnel settings](#tunnel-settings)). `vespiary nodes ls` and the Nodes page show each
satellite's tunnel as `connected` with its last round trip, `reconnecting` or `down`.

A satellite that reaches an `https://` primary only through a proxy needs
[`HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1`](git-hosts.md#private-hosts-and-tls) in the environment of
its daemon. The tunnel and the calls over HTTPS then use the proxy, with its login if the address has
one, unless `NO_PROXY` names the primary. The proxy must allow `CONNECT` to the primary and leave
the connection open. For a primary or proxy with a private CA, set `NODE_EXTRA_CA_CERTS`. The tunnel
to an `http://` primary always connects directly.

#### Tunnel status

On the primary, open **Tunnel** in the dashboard sidebar or run `vespiary nodes tunnel` (also with
`--json`). Owners can also read `GET /api/v1/cluster/tunnel`. Each member reports its own
listener, connected count, joined satellites and last 20 connection changes. The WebSocket
URL uses the same default as **Add node**. Set `instance.publicUrl` if it points to localhost
or omits a proxy prefix. Each satellite authenticates with its bound node token.

Traffic covers the current minute and the previous 59, 1,439 or 10,079 minutes for the
hour, day or week. Restarting the listener clears these counters. Calls count on completion
in either direction. Errors include failed calls and timeouts. Per-operation bytes count
associated frames at the hub, including retries. The traffic card also counts control frames.
Latency percentiles use the most recent 40 completions per row within the window, including
time spent waiting for a satellite to reconnect.

In the Satellites table, calls and bytes cover both directions since tracking
began for each satellite. **Tunnel settings** opens **Settings → Cluster → Tunnel**.
Search for “tunnel” there and use **View Tunnel** to return.

The [Nodes screenshot](dashboard.md#screenshots) predates the move. Look just below
**Nodes** in the sidebar for the listener, traffic chart and recent connections.

**Recent connections** on Tunnel and in the satellite's Tunnel dialog shows one row per node with
its latest session. Filter by node and time range, or choose **View all** to page through the
individual sessions. Hover over a relative time for the local date, time and time zone. The bars
show uptime in twelve equal intervals over the selected range. Three or more reconnects in that
range get a warning.

Run `vespiary nodes tunnel --history` for the latest 20 sessions. Add a node id to filter
or `--offset 20` for the next page. Owners can also read `GET /api/v1/cluster/tunnel/sessions`.
Each listener stores the node name, session times, duration, version, address kind, latency
range and close cause. A version change after a node
restart marks an update. After an abrupt primary exit, the next startup supplies the end time.
Tracking starts at the oldest retained connection. The janitor keeps ended sessions for
`janitor.eventRetentionDays` (30 days by default) and caps history at 5,000 sessions per node,
preserving open connections. Only new enrollments get a
first-connection label because earlier connections may have expired from the event log.

Both ends keep the following counters in memory from their daemon's start: never a payload, a
token or a frame's body. The primary keeps, for each satellite:

- its state: `connected`, `reconnecting` while calls wait for it within the grace period, or
  `down`, with since when, the address it connects from, its version and the calls it announced;
- the round trip of its pings, the last one, the average and the 95th percentile of the last 40
  (10 minutes at the default interval), and when the last pong came;
- its reconnects and its last 10 disconnects, each with when, how long it had been up and why:
  `closed`, `going-away` (the satellite shut down), `dropped` (no goodbye: a network drop or a
  crash), `missed-pong`, `replaced` (a newer tunnel took over), `revoked` (its token or the node),
  `bad-frame` or `shutdown` (the primary's own);
- the calls in flight, and the calls both ways by op or by path, each with how many got an error
  answer (a 404 or a conflict included) or timed out. An answer too large for the tunnel, which
  the satellite repeats over HTTPS, is no error;
- the frames and bytes each way.

The node card on the Nodes page shows the state and the last round trip as a badge, and the
satellite's **Tunnel** dialog shows the rest. A satellite whose tunnel dropped shows **Tunnel down**
instead of **Online**. That is only for a tunnel the primary saw since it started: a satellite with
`cluster.transport: https`, or one whose tunnel another member holds, never opens one here. It stays
**Online**, with a neutral **No tunnel** badge. From the CLI, on the primary:

```sh
vespiary nodes tunnel <node-id>          # or --json
```

On a satellite, `vespiary nodes tunnel` with no id shows its own end: the primary's URL, its state
(`waiting` until the satellite first joins the primary, then `connecting`, `connected`,
`reconnecting`, and `stopped` once it stops), the primary's last ping, the reconnect
backoff (failures in a row and when the next try is), the last connection error, and the same
disconnects, calls and traffic. The API is `GET /api/v1/nodes/:id/tunnel` on the primary and
`GET /api/v1/cluster/tunnel` on the satellite, both for owners only. `nodes_list` and `node_get`
over MCP add each satellite's state and last round trip to its line. A satellite's own dashboard
shows none of this yet: use the CLI or the API there.

#### Tunnel settings

The timings are settings, under `cluster.tunnel` ([configuration.md](configuration.md#cluster)).
The primary and its members share theirs through the store, and a satellite reads its own, so a
satellite's backoff is set on the satellite. A change applies at the next ping, call or connection:

| Setting          | Read by   | What it does                                                       |
| ---------------- | --------- | ------------------------------------------------------------------ |
| `pingSec`        | primary   | How often it pings each tunnel; one that misses a pong is dropped  |
| `callTimeoutSec` | primary   | How long a call to a satellite waits, unless the call sets its own |
| `graceSec`       | primary   | How long a call waits for a dropped tunnel to come back            |
| `silenceSec`     | satellite | How long without a ping before it reconnects                       |
| `retryMinSec`    | satellite | The first wait before reconnecting, doubled after each failure     |
| `retryMaxSec`    | satellite | The longest wait between reconnects                                |

The ping interval goes up to 20 seconds. A satellite never waits less than
three of the ping intervals the primary told it when the tunnel opened, so a lower `silenceSec`
only counts with faster pings. A shorter interval applies at the next ping; a longer one reaches
each satellite when its tunnel next reconnects, since the primary keeps pinging an open tunnel at
least as often as it told it to. The limits on what a peer may send stay fixed: the largest frame
each way, the calls in flight and the time a new tunnel has to say hello.

A reverse proxy in front of the primary must pass WebSocket upgrades on `/api/v1/cluster/tunnel`
and keep idle connections open for more than 30 seconds. With Caddy and Traefik that works as is;
with nginx, add `proxy_http_version 1.1` and the `Upgrade` and `Connection` headers to that
location.

`cluster.transport: https` (or `VESPIARY_NODE_TRANSPORT=https`) turns the tunnel off on a satellite.
It then only polls, and the primary can't call it.
[security.md](security.md#node-tunnels) explains what a tunnel can and can't do.

Each member of a PostgreSQL cluster holds the tunnels of the satellites connected to it. A call to
a satellite whose tunnel is on another member fails with `E_UNAVAILABLE` for now; point satellites
at one member's address, or ask that member.

## File sharing

A node with the `files` capability shares the folders its own config names, through the primary.
Nothing listens on the node: the primary reaches a satellite over its [tunnel](#the-tunnel), and
itself directly. The node's config is the ceiling; nothing on the primary can widen it.

```yaml
# The node's own config.yaml
files:
  roots:
    - { name: outbox, path: ~/Vespiary/Outbox, mode: outbox }
    - { name: inbox, path: ~/Vespiary/Inbox, mode: inbox }
    - { name: papers, path: ~/Documents/Papers, mode: read, maxFileBytes: 10485760 }
  confirm: { drops: true, fetches: false } # what waits for you on this machine (the defaults)
```

| Mode     | The primary may            | The orchestrator               |
| -------- | -------------------------- | ------------------------------ |
| `outbox` | list, stat, fetch          | fetches without asking         |
| `read`   | list, stat, fetch          | asks a human before each fetch |
| `inbox`  | list, stat, drop new files | asks a human before each drop  |

With the defaults, every drop also waits for the person on the node to accept it there.

Then switch it on from the primary: `vespiary nodes capabilities <node> --enable files`.

- **Paths.** Every operation names a root and a path relative to it. The node refuses `..`,
  absolute and drive paths, backslashes and control characters, and on Windows also alternate data
  streams (`a:b`), device names (`CON`, `NUL`, `COM1`...), trailing dots and spaces, and 8.3 short
  names. It then resolves symlinks and junctions and checks again that the target is inside the
  root, comparing without case on Windows and macOS. Links are listed as links and never followed
  while listing.
- **Denied paths.** Built-in deny patterns can't be removed: `.ssh`, `.gnupg`, `.aws`, `.kube`,
  `.docker`, `.env*`, `id_*`, `*.pem`, `*.key`, `*.p12`, `*.kdbx`, keychains, browser profiles,
  password managers and more (`DEFAULT_DENY` in `src/cluster/files/constants.mjs`). `files.deny`
  adds to them. A root can't be the filesystem root, the home folder or a folder containing it,
  denied itself, or hold or sit inside Vespiary's own home and config.
- **Drops** only create new files in `inbox` roots: never an overwrite, delete or rename. A clash
  becomes `name (1).ext`. Executables and scripts (`.exe`, `.ps1`, `.sh`, `.app`, `.lnk`,
  `.command`...) are refused. Drops get Mark of the Web on Windows and the quarantine flag on
  macOS, so the system warns before opening them.
- **Transfers** go in 1 MiB chunks over the tunnel, checked against a sha256 at both ends.
  Fetched files land on the primary in `$VESPIARY_HOME/files/nodes/<node>/`; drops are staged in
  `$VESPIARY_HOME/files/staging/` first, so the bytes a human approves are the bytes that go.
- **Limits** in `files.limits`: per-file size, bytes per day read and written, and an inbox quota.
- **Confirmation on the node.** `files.confirm` in the node's config says what waits for the person
  at it: `drops` (on unless you turn it off) holds every drop until they accept it, `fetches` (off
  unless you turn it on) holds every fetch from a `read` root until they allow it. Only the node
  itself answers: `vespiary nodes files held|accept|reject` run on it, `/api/v1/files/held` on its
  own API, or the Files of its own entry on its own dashboard. No tunnel call reaches them, so the
  primary can't answer for the person, as long as nothing from the primary runs on the node as the
  daemon's user ([security.md](security.md#node-file-sharing)). A held drop is checked and counted
  against the budget and the inbox quota at once, and lands, marked as downloaded, when accepted;
  a held fetch fails with `E_CONFLICT` before anyone on the primary is asked, and once allowed it
  stays allowed for 25 hours (the longest an approval waits, and an hour more) while the file does
  not change. An allowed fetch is kept in memory: a restart asks again. What nobody decides goes
  after a week, swept by the janitor if nobody lists it.
- **Drops while a node sleeps.** A drop for a satellite whose tunnel is down waits on the primary
  for up to a week and goes when the tunnel is back, checked again against the node, its policy,
  its root and whoever asked; the delivery is audited as the person or orchestrator who asked. The
  bytes wait on the member that queued the drop, and only that member sends it, once the node's
  tunnel is up on it; a member counts a satellite that still heartbeats to another member as
  awake. A drop being sent can't be cancelled (`409`). `--queue-while-asleep off` refuses such
  drops (`E_UNAVAILABLE`) instead.
- **Expiry.** The janitor deletes copies fetched into `files/nodes/` after
  `janitor.nodeFilesRetentionDays` (30 days; at most 7 under pressure and 2 at critical), files
  staged for drops that were never sent, and leftovers of the queue
  ([configuration.md](configuration.md#janitor)).
- **Audit** on both sides: the primary's audit log (`node.files.fetch`, `node.files.put`,
  `node.files.policy`, the approvals), and the node's own `$VESPIARY_HOME/logs/files-audit.jsonl`.

Admins browse, fetch and drop from each node's **Files** on the Nodes page, which also lists the
approvals its files wait on and shows a node without `files` how to start sharing, or from the CLI,
and narrow what the primary does per node:

```sh
vespiary nodes files list                         # nodes that share, and their roots
vespiary nodes files ls laptop outbox             # a folder; --depth up to 3
vespiary nodes files fetch laptop outbox scan.pdf # to ./scan.pdf, never overwriting; -o - for stdout
vespiary nodes files put laptop inbox report.pdf  # a new file in the inbox
vespiary nodes files policy laptop --outbox-fetch ask --writes deny --disabled-roots papers
vespiary nodes files queue laptop                 # drops waiting for laptop to wake up; unqueue cancels one

# On the node itself: what waits for you
vespiary nodes files held
vespiary nodes files accept drop-…                # land the drop (or allow the fetch for 25 hours)
vespiary nodes files reject drop-…
```

The orchestrator uses the MCP tools `nodes_files_list`, `node_ls`, `node_stat`, `node_fetch` and
`node_put` ([mcp.md](mcp.md)); fetches from `read` roots and every drop go through a one-shot
approval. Apart from a queued drop, a node that is asleep or offline answers `E_UNAVAILABLE`, and so
does another member, whose files are reached from that member, since members hold no tunnels to each
other. A node with `files` but neither `agents` nor `runners` shows as `asleep` when it goes quiet
and raises no alert.

## Desktop satellites

In **Nodes → Add node**, copy the [macOS](deployment/macos.md) or
[Windows](deployment/windows.md) command. Both installers use the outbound tunnel and enable
only Files. With the CLI installed, `vespiary init --join <primary URL> --code -` prompts for
the node token. An explicit `--capabilities` overrides the enrollment default. Windows supports
only Files. Macs also support local model jobs. Runners require Linux. Use only private local
shares with trusted writers and see [security](security.md) for directory traversal limits.
