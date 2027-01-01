# Cluster

One machine is enough for most people. Add more when you want more machines running jobs, or want
the orchestrator to keep going when a machine dies. Each node sets its mode with `cluster.mode`.

| Mode         | Store                          | Runs                                        |
| ------------ | ------------------------------ | ------------------------------------------- |
| `standalone` | Its own SQLite (or PostgreSQL) | Everything. The default.                    |
| `member`     | A shared PostgreSQL            | Everything; one member leads at a time      |
| `satellite`  | None of its own for jobs       | Jobs only, leased from a primary over HTTPS |

A satellite needs no open port, VPN or tailnet: it keeps [one outbound tunnel](#the-tunnel) to the
primary's HTTPS address, so it works from behind NAT. When the primary is the one behind NAT, it can
[connect to its satellites over SSH](#a-primary-that-its-nodes-cannot-open) instead.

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
- A leader that cannot renew for 10 seconds steps down, except on SQLite, where no other node can
  take the lead and a late renewal still counts. Its leader-only modules get 8 seconds to
  stop, so they are gone before the lease expires.
- Another node takes the lease once it expires, so a failover takes 15 to 25 seconds.
- A clean stop releases the lease, so a planned restart hands over at once.
- Each new lease gets a higher epoch. Before anything that must not happen twice, such as sending
  chat messages, typing into the orchestrator or starting its session or a headless turn, the
  leader checks that its epoch is still current, and stops if not.

On PostgreSQL, members read lease times from the database's clock and warn when their own clock is
more than 2 seconds off. Run NTP on every member anyway.

Only the leader runs the orchestrator and the chat bots, and holds the
[SSH connections to nodes](#a-primary-that-its-nodes-cannot-open). Every node runs the rest, so you can
use the dashboard and the CLI on any member. A satellite's own dashboard and CLI see only its local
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

A node runs at most as many jobs at once as
[the gear on its card](capacity.md#set-a-nodes-limits) sets, else its own `cluster.capacity`
(`init --capacity`, `VESPIARY_NODE_CAPACITY`), or `swarm.maxConcurrentJobs` from the settings it reads when its config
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
vespiary nodes rm <node-id>          # remove a node that is gone for good
```

`nodes rm` refuses while the node still holds jobs, so drain it first. Removing a satellite also
ends its node token: it cannot join, lease jobs or open its tunnel again until you give it a new
token with `vespiary nodes add`. The machine keeps its provider sign-ins, its configuration with the
old token and its data. Delete what you no longer need, and stop Vespiary there: it keeps trying to
connect, and its failed attempts count against a [limit](security.md#node-tunnels) it shares with
other nodes behind the same address. A member has no node token. It uses the shared store, so it
registers itself again the next time it starts.

### Housekeeping

Each node runs its own janitor, which cleans up idle worktrees, old logs and job files (and, on the
leader, old events, samples and audit rows) as its disk fills. Under pressure it also removes
dependency and build folders from worktrees that stay, and a node with almost no room starts no jobs
([disk space](configuration.md#disk-space)). A node's **Housekeeping** on the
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
export VESPIARY_STORE_URL='postgres://vespiary:...@db.example.com/vespiary?sslmode=verify-full'
export VESPIARY_MASTER_KEY_FILE=/etc/vespiary/master.key   # or VESPIARY_MASTER_KEY
export VESPIARY_CLUSTER_MODE=member
vespiary init --non-interactive --node-name node-a
vespiary daemon
```

Vespiary adds the extension `pg_trgm`, which searches of jobs and logs use, to the schema `public`
of its database when it starts. If its role may not do that, or the server does not have the
extension, searches read all text and `vespiary doctor` says so. An administrator can then run
`CREATE EXTENSION pg_trgm;` in that database. The role also needs `USAGE` on the schema of the
extension. The next start builds the indexes. Stop every member before it, as for an upgrade: until
the indexes are there, no member can write jobs or events, so the leader would lose its lease.

`sslmode=verify-full` encrypts the connection and checks the database's certificate
([other cases](configuration.md#bootstrap-config)).

Generate the master key before the first `init`, which otherwise creates a new one. A member with a
different key cannot read the secrets the others stored, and writes private chats unencrypted
([the master key](configuration.md#the-master-key)).

Give the dashboard one address that reaches any member, such as a load balancer or a Kubernetes
Service, and list it in `dashboard.origins`.

Agent CLI logins live in each node's `$VESPIARY_HOME/accounts/`, so log in on every member. API key
and OAuth token accounts are in the store and work everywhere.

To try it on one machine, `deploy/compose/compose.cluster.yaml` runs two members and PostgreSQL.
The Helm chart runs members as a StatefulSet ([deployment/kubernetes.md](deployment/kubernetes.md)).

## Satellites

A satellite leases jobs from a primary with a `node` token, runs them with its own agent
CLIs and accounts, and reports progress, usage and results back. It has no access to the primary's
store, secrets or chat, and of its settings it gets only the [rules for jobs](#rules-from-the-primary).

```sh
# On the primary: print the command that joins one machine
vespiary nodes add gpu-box --capabilities agents

# On the satellite: run that command
VESPIARY_JOIN_CODE=vsp_... \
  vespiary init \
  --join https://vespiary.example.com \
  --token env:VESPIARY_JOIN_CODE \
  --node-name gpu-box \
  --capabilities agents

# On the primary: sign your account in there, with a login of its own
vespiary accounts login codex/default --node gpu-box
```

On the dashboard, **Add node** on the Nodes page does the same (admins only, audited as
`token.create`) and shows the whole command once, ready to copy. `nodes add` prints it once too. Both
use `instance.publicUrl`, else the first dashboard origin, else the address you reached the primary
at (`--join-url` on the CLI), and warn when that address only works from the primary itself or is
plain `http://`. `--non-interactive`, `--labels`, `--capacity` and `--service systemd-user` add to
the command as before. A satellite takes no nodes of its own: add them on its primary.

For a new virtual machine, `vespiary nodes add <name> --script` prints a script that also installs
Vespiary there and starts it as a system service ([cloud machines](deployment/cloud.md)). A
[Coder workspace](deployment/coder.md#join-a-vespiary-you-already-run) takes the address and the code
as parameters.

If you can open the machine with `ssh`, `vespiary nodes add gpu-box --ssh me@gpu-box` does all of
this but the sign-in for you ([below](#adding-a-machine-over-ssh)).

**The command joins one machine and stops after 24 hours.** What it carries is a code. `init --join`
swaps it for the node's own token, which is only in that machine's `node-token` file. The node joins
when its daemon first starts, and that ends the code: what is left of the command in a shell history
or a script opens nothing.

- If `init` fails, or stops before the daemon first starts, run the same command again. Each run gets
  the machine a new token and ends the one before. If a daemon already runs there, restart it so it
  uses the new one.
- Start the daemon within the 24 hours too. After that, the machine needs a new command.
- If two machines use the same command before either joined, only the last one that ran `init` gets
  in. The other one is refused and needs a command of its own.
- To take a command back before it is used, revoke its token. That also stops a machine that ran
  `init` with it but has not joined yet.
- `--ttl`, or **Token expires** on the dashboard, is how long the node works, counted from its join.
  If you add the machine with an API token (`--url`), it ends when that token does at the latest.
- A machine with Vespiary 0.3 or older does not swap the code. It joins with the code itself, which
  then stays that node's token: delete it from the shell history there.

A token you make yourself works as before: `vespiary tokens create --role node --label gpu-box`, then
`init --join ... --token -`, and paste the token at the prompt. It is not swapped, does not stop after
24 hours, and stays the node's token. Use one where the machine is set up again and again with the
same value, such as the [Helm chart](deployment/kubernetes.md)'s Secret.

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

You can do this from the lead node's dashboard too: **Integrations**, then **Agents**, has a row for
each satellite, which opens to its agent CLIs with a **Sign in** for each. The satellite's login is separate from the
primary's, for the same account
([providers.md](providers.md#signing-in-on-a-satellite)). Disabling or removing the account on the
primary reaches the satellite too. A satellite can also have accounts the primary doesn't know: run
`vespiary accounts add codex --cli-login --login` on it.

Running agents is optional. `--capabilities` picks what the node does when it joins, any of
`agents`, `runners` and `files`, or `none`: `--capabilities runners,files` joins a node that runs
no jobs, needs no agent CLI or account, hosts GitHub Actions runners
([runners.md](runners.md#on-satellites)) and shares folders, and the primary can change the set
later. An interactive `init` asks, offering only what the node's platform can
serve, and offers agent CLIs only when the answer includes `agents`.

The first node that joins with a token binds it to its node id, and nobody else can use it after
that. To bind it up front, create it with `--scope node:<id>`.

`--service systemd-user` installs and starts the satellite's daemon, which the sign-in needs. Without
systemd, run `vespiary daemon` there first. `init --join` also stores `--account` and an init file's
`seed.accounts` on the satellite. It ignores projects, people and channels, which live on the
primary.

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
- **Recovering a Git branch**. An admin can use **Push again** or `vespiary jobs push <id>` through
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

A satellite sends its resource samples and the usage of running jobs together, every 10 seconds or
once 200 records wait, and the primary saves each such batch in one commit. So charts and totals of
a satellite's jobs can be up to 10 seconds behind, or longer while the primary is unreachable. What
waits is kept in memory, at most 5,000 samples: a restart of the satellite's daemon loses it, and
the next reading of a job holds all of its usage again. The final usage of a job is not held back:
it goes before the job's result, and is kept on disk until the primary has it. Records of a job the
satellite no longer holds are left out, and so are samples that waited more than an hour. A lead
that runs jobs itself, and each member of a shared database, collects its own jobs' records the same
way, so that 100 running jobs do not keep whoever saves something waiting for 100 commits. It saves
a batch 40 records at a time. Nodes and a primary of different versions work together: without
batches on the other side, each record is sent by itself, as before. A satellite records samples of
itself and of the jobs it holds, nothing else.

If the primary answers but refuses the node token, because it expired, was revoked or the node was
removed, the satellite does not wait: it stops its jobs at the next heartbeat, and after a restart
also what still runs from before. So drain a satellite before you revoke its token or let it expire.
It leases nothing more, and `vespiary doctor` on it says to restart the daemon if `init` ran since it
started, else that it must join again with a new token.

### Rules from the primary

What a job may do comes from the primary. A satellite's jobs follow these settings of the primary,
together with the satellite's own:

| Setting                                                           | On a satellite                                                                           |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `security.gate`                                                   | The gate is on if either has it on, with the `extraAsk` and `extraDeny` patterns of both |
| `mergeQueue.checks`, `gitPolicy.prePush`, `gitPolicy.repoPrePush` | Those of both. A project that sets its own replaces them, as on any node                 |
| `gitPolicy.hookNetwork`, `gitPolicy.hookHosts`                    | What both allow. Of two lists, the hosts on both                                         |
| `swarm.jobTimeoutMin`, `messaging.approvals.timeoutSec`           | The shorter time. A satellite left at the default takes a longer one too                 |

So the primary adds to what you set on a satellite and loosens none of it. Only the default times, 240
minutes and 600 seconds, count as not set, also if you chose them.

What [hooks may reach](git.md#network-for-hooks) is network access, so a satellite gives them none
until its own setting allows it, whatever the primary says. A satellite of an older version gives them
none unless a command says `network: true`.

The rules come with each job, so a change holds from the next one. The gate and the times also come
with the answer to each heartbeat: a new pattern reaches the running jobs that have the gate within 15
seconds. A satellite leases nothing until it has the current rules, also after a restart or an outage.
If it cannot apply them, it takes no jobs, and its card on the Nodes page says why, on the primary and
on the satellite itself.

On the satellite, `vespiary config get` prints the satellite's own gate settings and times, and adds
the primary's as a warning on stderr. With `--json` they are `fromPrimary`. The **Rules** row of the
satellite's card sums them up. The primary's checks and hooks show only on the primary.

What describes the machine stays the satellite's own: the sandbox, network access, permission mode,
commit identity, commands, enabled providers and resource limits. A provider you switch off on the
primary still runs on a satellite that has it on.

Git hooks need a separate [agent user](security.md#agent-user). A node without one never gets a
writing job that would run the hooks of the primary or of its project. The job waits for a node that
has one, and the queue says so when there is none. The primary does not know the hooks you set on a
satellite itself: without an agent user, set none there, or its writing jobs fail.

A satellite older than 0.2 gets the primary's checks and hooks too, but in place of its own, and it
fails a job with hooks if it has no agent user. It keeps its own gate rules and times. Its card says
so: update it. With a primary older than 0.2, a satellite's own settings apply.

### What a satellite can do

A satellite acts only on what the primary gave it:

- **Branches.** The primary records a branch the job was given, or a name Vespiary makes for that
  job (`vespiary/<id>`, `vespiary-<id>`, `vespiary/<id>-r1`). It ignores any other name a node
  reports. Which branch finished work is for follows from the base it was queued with.
- **Reviews.** A satellite leaves a review of its own work to another node, also of work that one
  continues, repeats or asked for. It takes the review itself when no other node could take it, or
  none did within 5 minutes. Such a review counts for no
  [standing or automatic approval](merge-queue.md#standing-approvals), so a person decides the
  landing. With one satellite and no other node that runs jobs, that is every landing. A landing
  whose conflict repair a satellite integrated, wrote or reviewed waits for a person too.
- **Where a review starts.** At a commit that the target branch or an earlier approval has.
  Otherwise it starts where the work left the target, so everything new is read. If the host no
  longer has the target, the [review stops](security.md#agent-user).
- **Pushing.** Only a job that writes gets a push grant.
- **Tokens.** The agent token of a job ends with its lease: when the job finishes, fails, is
  cancelled or goes to another node.
- **Providers.** A Mac takes [local-model jobs](providers.md) only, whatever it reports about its
  accounts. A Claude or Codex job does not move to a local fallback because a Mac says so.

After an update of the primary, update the satellites that review. An older one starts a review
where the node that did the work said it started.

### What a node keeps of its primary

A satellite's dashboard has a **Primary** page, for owners, and `vespiary nodes primary` shows the
same. It lists what the primary last sent about the projects and jobs that concern this node, so you
can still look while the primary is away. It is read only: nothing there can be cancelled, retried,
approved or opened, and the node's own queue and jobs never see it. Nothing has to be set up.

The node asks once a minute. The primary answers with the whole list when it changed, and the node
keeps it as one entry in its database, so what the primary no longer has goes with the next answer.

It holds:

| Which                                                  | What of it                                               |
| ------------------------------------------------------ | -------------------------------------------------------- |
| Projects the node holds a job of, or ran one in 7 days | Id and name                                              |
| Jobs the node holds, and its newest 50 of those 7 days | Id, project, title, kind, state, priority and times      |
| Queued jobs of those projects that the node could take | Id, project, kind, state and priority, without the title |

Titles have secrets masked and are cut at 200 characters. No prompt, result, log, branch,
repository, setting, cost, person, approval, request, alert or other node is in it. File projects are
left out, and a node without the `agents` [capability](#capabilities) gets nothing. A copy holds at
most 50 projects, 200 open jobs and 256 KB, and the page says when something was left out.

Whoever owns the machine can read the copy, with no rights on the primary checked. Queued jobs go
only to a node with an [agent user](security.md#agent-user), since without one every job on the node
can read its database. That a node has one is **the node's own word**, so this protects an honest
node only: a changed one can claim it, and then learns the ids of queued jobs, not their titles.

After 3 minutes without an answer the page says since when the primary is silent. After 24 hours, and
as soon as the primary refuses the node's token or no longer knows the node, the node deletes the
copy. A node that is offline or was changed keeps what it has until then: nobody can take that back.

Update the primary first: an older primary is not asked, and an older satellite does not ask.

### Adding a machine over SSH

One command makes a node of a Linux machine that you can open with `ssh`, or updates one that is a
node already:

```sh
vespiary nodes add gpu-box --ssh me@gpu-box
```

It runs your own `ssh`, with your keys and your SSH config, so run it in your terminal as yourself.
If the daemon runs as another user, as the [system service](deployment/bare-metal.md#the-service)
does, create a token once as that user, with `vespiary tokens create --for <your name> --allow owner`,
and give it to your CLI in `VESPIARY_URL` and `VESPIARY_TOKEN`
([local and remote](cli.md#local-and-remote)).

The machine needs systemd, Node.js 26.13 or later, npm and git. You need no root there. It opens the
primary at `instance.publicUrl`, or at the address you give with `--join-url`. If there is no address
that it can open, the primary [connects to the machine](#a-primary-that-its-nodes-cannot-open)
instead, and you have nothing to choose. The command

1. checks that your CLI has the same code as the primary, what the machine has, and how the machine
   and the primary reach each other. If something is missing, it says what, and leaves the machine as
   it was;
2. lets your services on the machine run while you are signed out (`loginctl enable-linger`), which
   also starts the node after a reboot;
3. sends its own package over the connection and installs it in `~/.local`. The packages it depends
   on come from the npm registry;
4. joins the machine and starts the user service `vespiary.service`. The code goes over the
   connection too, so it is in no command line;
5. closes the connection, waits until the node is online with the same code as the primary, and
   prints the command that signs its agents in.

Run the same command again after you updated the primary, or to repair the node. It keeps its id and
its token, and running jobs go on while its daemon restarts. Another name renames the node, and
another `--join-url` changes the address it uses. A node whose token has ended gets a new one: give
the address it uses with `--join-url`, unless that is `instance.publicUrl`, because a new code goes
to no other address. `--capabilities` and `--ttl` only count when a machine joins. If joining fails
or you press Ctrl-C, the command revokes the code. What it installed stays, and the next run goes on
from there.

It leaves these alone: a machine where Vespiary is a system service, a node of another primary, a
node here whose token is not in its `node-token` file or that uses plain `http://`, and a Vespiary of
its own that has joined none. A machine of the
[setup script](deployment/cloud.md#a-primary-without-an-address) it only joins, or connects again:
update that one with [Cluster update](updates.md#cluster-update). To add a macOS or Windows machine, or
one to a primary on plain `http://`, use the command that `nodes add` prints without `--ssh`.

Jobs on such a node run as you, as its daemon does, so they can read the node's token, its sign-ins
and your files there ([security.md](security.md#agent-user)). Use an account on the machine that has
nothing else in it. This machine gets the Git login of each project it works on. Until nodes work
without one, use a GitHub App for projects that run on other machines. On Ubuntu 24.04 and later,
Codex also needs
[a profile that only root can install](deployment/bare-metal.md#codexs-sandbox-on-ubuntu).

### A primary that its nodes cannot open

A primary at home behind a router has no address that a cloud machine can open. If the primary can
open the machine with SSH, that is enough:

```sh
vespiary nodes add cloud-1 --ssh ubuntu@203.0.113.7
```

It is the same command as for any other machine. When the machine cannot open the primary, or the
primary has only a `localhost` or plain `http://` address, the primary's daemon connects to the
machine over SSH and keeps that connection open. The node then finds the primary at its own end of
it, `http://127.0.0.1:17700`, and works like any other: its tunnel, its jobs and their MCP calls all
go that way.

- **An address always wins.** With a domain, Tailscale, WireGuard or Cloudflare Tunnel, set
  `instance.publicUrl` or give `--join-url`, and there is no SSH connection. If you give `--join-url`
  and the machine cannot open that, the command stops and says so.
- **It comes back by itself** when the primary or the machine restarts, or the line breaks. The
  primary notices a dead line after 15 seconds and tries again for as long as the node is there, at
  least every 20 seconds plus the 10 that a try may take. The node follows within 15 seconds. Jobs go
  on during a short break. A node renews each job's five-minute lease every 15 seconds and starts
  stopping the job after 4 minutes 47 seconds without a renewal. Until both sides are updated,
  the node still stops after 47 seconds.
- **It tries rarely when only you can mend it.** After four tries in a row that the machine refused, or
  that found another SSH key there, the primary waits ten minutes before each next one, so that the
  machine does not ban its address. Running the command again tries at once.
- **It ends with the node.** `vespiary nodes rm` closes it and deletes its key. So does a code that
  nobody used for 24 hours.
- **The primary needs the `ssh` command** and a direct way to the machine. It cannot follow a
  `ProxyJump` or `ProxyCommand` of your SSH config, which Coder uses for one: such a machine needs an
  address of the primary. A primary on Windows cannot do this.
- **In a PostgreSQL cluster** the leader holds the connections, and a new leader opens them again.

The key is Vespiary's own, one for each machine, and can do nothing but this
([security.md](security.md#ssh-connections-to-nodes)). The command puts it into `authorized_keys` of
the user the node runs as.

While the connection is down, the node's card and `vespiary nodes ls` say **SSH connection down**. The
**Tunnel** dialog, `vespiary nodes tunnel <node-id>` and the alert about a silent node say why:

| It says                                         | What to do                                                                                                                                                                                   |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The machine does not answer the primary         | Is it on, and can the primary's own computer open this address? If the address changed, run the command again with the new one                                                               |
| The machine's SSH key changed                   | If you set the machine up anew, run the command again, which makes a new node, and remove this one with `vespiary nodes rm`. If not, something else answers at its address. Nothing was sent |
| The machine refused Vespiary's key              | Run the command again: it puts the line back. If that does not help, `sshd` there does not let that user sign in with a key                                                                  |
| The machine did not give the primary port 17700 | Something else there uses it: stop that. Or its `sshd` allows no port forwarding: look for `AllowTcpForwarding` and `DisableForwarding` in its configuration                                 |
| This primary has no ssh command                 | Install the OpenSSH client on the primary                                                                                                                                                    |

If the connection is up and the node is still not there, look at the node's own log.

Running the command again also moves a node that `--ssh` set up to an address: give it with
`--join-url`, and the connection ends. A machine of the setup script needs a new join for that: remove
its node with `vespiary nodes rm` first.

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
  ([runners.md](runners.md#on-satellites)), the
  [sign-ins](providers.md#signing-in-on-a-satellite) of the primary's accounts on the node, and the
  commit of a job whose branch was not pushed ([Satellites](#satellites)). Every
  call is safe to send twice (reads, file chunks written at their own offset, a drop, janitor pass,
  observation, start or sign-in the node remembers, a stop of a stopped unit), so a call in flight
  when the tunnel drops is sent again when it comes back, for up to its timeout.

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

| Setting          | Read by   | What it does                                                                              |
| ---------------- | --------- | ----------------------------------------------------------------------------------------- |
| `pingSec`        | primary   | How often it pings each tunnel; one that misses a pong is dropped                         |
| `callTimeoutSec` | primary   | How long a call to a satellite waits, unless the call sets its own                        |
| `graceSec`       | primary   | How long a call waits for a dropped tunnel to come back                                   |
| `silenceSec`     | satellite | How long without a ping before it reconnects                                              |
| `retryMinSec`    | satellite | The first wait before reconnecting, doubled after each failure                            |
| `retryMaxSec`    | satellite | The longest wait between reconnects, 15 seconds at most over the primary's SSH connection |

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
  denied itself, or hold or sit inside Vespiary's own home and config, or the session folders of
  Claude Code and Codex (`~/.claude/projects`, `~/.codex/sessions`), which can hold
  [private chats](security.md#private-chats).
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
  awake. If the person who asked is removed, or the API token used is revoked, that member deletes
  the drop within a minute; so it does when somebody is removed whose file from the dashboard chat
  the orchestrator queued. A drop being sent can't be cancelled (`409`). `--queue-while-asleep off`
  refuses such drops (`E_UNAVAILABLE`) instead.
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
