# Remote runners

A **remote runner** serves sessions that start outside Vespiary, such as claude.ai sessions on a
[self-hosted environment](https://code.claude.com/docs/en/self-hosted-environments). Vespiary
installs the runners on a node, starts and stops them, watches their health, and lets their
sessions talk to the orchestrator over MCP. Runners never take jobs from the queue, and their
sessions are not jobs.

Runner sessions are **untrusted**. Anyone in the claude.ai organization can start one, and a
repository's text can steer it. Vespiary keeps each session in a user of its own, never gives it
the environment's long-lived secret, and holds every job that follows from a runner's request until
a human approves it.

The design behind this page is [design/remote-runners.md](design/remote-runners.md).

## Kinds

| Kind     | What one pool is                                                                                                | Credential                                                              | Status                                                             |
| -------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `claude` | Slots that serve claude.ai sessions queued on a self-hosted environment, one session per slot, reset after each | The environment secret, held by the orchestrator only                   | Supported                                                          |
| `codex`  | Codex servers, each signed in to one ChatGPT account and reachable only from the devices paired with it         | A ChatGPT login in each instance's CODEX_HOME, readable by its sessions | [Experimental](#codex-remote-control-experimental), off by default |

Both run on nodes with the `runners` [capability](cluster.md#capabilities), as users of their own
under systemd, and both hold every job that follows from their sessions' requests for a human.

## How it works

The `claude` kind runs the vendor's `claude self-hosted-runner` in orchestrator mode:

- On each node with runners, one **orchestrator** (`vespiary-runner-orchestrator@claude.service`)
  runs as `vespiary-runner-orch`. It is the only process that reads the environment secret. When
  claude.ai queues a session and no runner is free, it runs the spawn-runner hook.
- The hook picks a free **slot** and starts it (`vespiary-runner@<n>.service`) with a single-use
  work order. The slot runs `claude self-hosted-runner --capacity 1` as its own user,
  `vespiary-runner-<n>`, serves that one session and exits.
- Before and after each session, the slot is reset as root: its processes, containers, crontab,
  temporary files and MCP token go, and its home is rebuilt from a root-owned skeleton. One slot
  serves different people in turn, and the reset is what keeps them apart.
- The daemon on that node reconciles every `runners.pollSec` (10 s): it writes the secret and the
  flags, starts and stops units toward the pool's desired state, probes `/healthz` on loopback and
  stores what it saw. It never owns runner processes, so restarting the daemon ends no session.

Runner kinds are separate from providers. A provider has models, accounts and swarm roles; a runner
kind has a binary, flags and a health check. GitHub Actions runners will be another kind.

## Requirements

- Linux with systemd 250 or later and polkit 0.106 or later: Ubuntu 24.04, Debian 12 or newer.
  `LoadCredential=`, `%d` and `SocketBindDeny=` need that systemd, and the rule that lets the
  daemon drive exactly these units needs a polkit that reads JavaScript rules. Ubuntu 22.04
  (systemd 249, polkit 0.105) and 20.04 (systemd 245) cannot run them: on 20.04 the units fail to
  load `%d`, and polkit ignores the rule. `vespiary install runners` checks both and refuses.
- The `claude` binary, version 2.1.341 or later (`--health-host`), installed by root.
- For containers in sessions: `uidmap` and `docker-ce-rootless-extras` (rootless Docker for each
  slot user).
- About 4 GiB of memory and 2 CPUs per slot, the vendor's sizing.
- A claude.ai self-hosted environment and its environment secret.

## Set up

As root, create the slot users, units, polkit rule, hook and reset script:

```sh
sudo vespiary install runners --instances 4 --binary /usr/local/bin/claude
```

`--print` shows the plan without running it. Options: `--root` (default
`/var/lib/vespiary-runners`), `--vespiary-home` and `--user` for the daemon, `--health-port`
(default 18080; slot n uses 18080 + n), `--daemon-port` (the daemon's `listen.port`, default 7700,
which no session may bind), `--memory` and `--cpu` per slot. The install writes
`/etc/vespiary/runners.json`, the root-owned list of what the daemon may drive. Running it again
with more instances adds slots.

Then, as the daemon's admin, add a pool with the environment secret and start it:

```sh
vespiary runners add claude --node <node id> --instances 4 --secret @/root/environment-secret
vespiary runners start claude-<node name>
vespiary runners doctor
```

A pool starts `stopped`. `--label` names the runners on claude.ai (default: the pool name);
`--no-mcp` keeps sessions off Vespiary's MCP server; `--option key=value` sets a kind option:

| Option             | Default | What it does                                                                                     |
| ------------------ | ------- | ------------------------------------------------------------------------------------------------ |
| `hookConcurrency`  | `4`     | Spawn hooks the orchestrator runs at once                                                        |
| `hookTimeoutSec`   | `60`    | How long a hook may run                                                                          |
| `expectedSpawnSec` | `120`   | How long claude.ai waits for a spawned runner before asking again                                |
| `minIdle`          | `0`     | Idle slots kept warm before any session asks                                                     |
| `keepImages`       | `false` | Keep Docker images between sessions (faster, but a session can re-tag a base image for the next) |
| `logLevel`         | `info`  | `info` or `debug`                                                                                |

## Lifecycle

| Command                             | What happens                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `vespiary runners start <pool>`     | Starts the orchestrator. A `failed` one is reset first: the daemon never restarts a failed unit on its own         |
| `vespiary runners drain <pool>`     | Stops the orchestrator: no new sessions. Running sessions finish in their slots. Never ends a session              |
| `vespiary runners stop <pool>`      | Drains and stops every slot. When sessions are live it names them and asks first, since they lose uncommitted work |
| `vespiary runners restart <pool>`   | Restarts the orchestrator only; sessions keep running in their own units                                           |
| `vespiary runners drain <pool>/<n>` | Takes one slot out of rotation after its session                                                                   |
| `vespiary runners stop <pool>/<n>`  | Ends that slot's session now, after a confirmation                                                                 |
| `vespiary runners rm <pool>`        | Removes a stopped pool and revokes its slots' MCP tokens. `--delete-secret` also deletes the stored secret         |

The dashboard's **Runners** page has the same actions, with the same confirmations. Every action is
audited (`runner.pool.add|set|rm`, `runner.start|stop|restart|drain`, `runner.secret.set`).

After a reboot, the daemon starts the pools whose desired state is `running`. Slots are never
restarted: a work order works once.

`vespiary runners logs <pool>[/<n>]` shows the end of the orchestrator's or a slot's log, from
`<root>/logs` on the pool's node. `vespiary runners show <pool>` shows each slot and the last error
the runner reported; that text comes from the vendor process and is shown to admins only.

## Isolation

- **One user per slot.** The vendor's binary itself warns that sessions under one user can use each
  other's connection to GitHub. Each slot has its own uid, home, work directory, subordinate ids and
  rootless dockerd (`vespiary-dockerd.service`, a root-owned global user unit).
- **Reset between sessions** (`<root>/bin/session-reset`, as root): `docker system prune` (images
  too unless `keepImages`), the user's manager and every process stopped, crontab removed, its files
  in `/var/tmp`, `/dev/shm` and `/dev/mqueue` deleted, home and work directory rebuilt. After the
  session it also removes the slot's MCP token. With `keepImages`, the image store is kept only
  when `~/.local`, `~/.local/share` and its `docker` directory are real directories the slot user
  owns; a symlink there gets the whole home removed instead.
- **Units.** No new privileges, a private `/tmp`, no access to the daemon's home, the agent launcher
  or the signer, no link-local addresses (cloud metadata, Azure's wire server), per-slot memory and
  CPU limits on the unit and on the user's slice where rootless containers run, and no binding of
  the daemon's port or another runner's health port.
- **Files.** The orchestrator's config dir is readable by its user only, each slot's by that slot
  only. `/etc/cron.deny` and `/etc/at.deny` list every slot user.

## Secrets

The environment secret is stored encrypted like every Vespiary secret. The daemon on the pool's node
writes it to `$VESPIARY_HOME/runners/claude/environment-secret` (0600), and systemd hands it to the
orchestrator as a credential. **Sessions never get it**: their slot gets a single-use, short-lived
work order, spent once the runner registers and deleted from disk right after start. The value
never appears in API responses, the audit log or alerts.

Replace it with `vespiary runners set <pool> --secret @file`; the orchestrator picks it up at its
next start (2.1.347 and later re-read it on every poll). On claude.ai, keys issued earlier keep
working until you revoke them.

## Sessions and MCP

Unless the pool says `--no-mcp`, each slot's config dir holds a `.claude.json` with Vespiary's MCP
server and a token of role `runner`. The runner seeds it into the session. The token is minted when
the slot is idle and revoked after its session, so two sessions never share one.

The `runner` role sees only:

| Tool                          | What it does                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------- |
| `post_request`                | Ask the orchestrator something, at priority 0                                            |
| `my_requests`, `get_replies`  | Its own requests and their replies                                                       |
| `runner_status`               | Where it runs, the orchestrator's state and the status board                             |
| `runner_peers`                | Other runner sessions that are busy now                                                  |
| `runner_send`, `runner_inbox` | Messages between runner sessions, readable only by sessions started after they were sent |

Runner tokens are refused on every REST route. Unlike jobs' agents, runner sessions may talk to each
other. Jobs the orchestrator queues after reading them are held for a human, within the limits
below.

### Jobs that follow a runner's request need approval

The orchestrator reads runner requests as untrusted text. While a runner's request is open, or for
`runners.approval.windowMin` minutes (1440, a day) after one last changed, **every job the
orchestrator queues is parked** behind a `runner.job` approval. Owners and approvers decide it like any other
approval: on the Approvals page, with `vespiary approvals approve <ref>`, or by replying in chat
(WhatsApp, Telegram and the rest). Approved, the job is queued; denied, withdrawn or expired
(`runners.approval.timeoutSec`, a day), it is cancelled. The server enforces this; the
orchestrator's prompt cannot opt out of it, and the orchestrator cannot resume, retry or rerun a held
job, before or after a denial: only its approval or an admin releases it. A rerun of any other job
is held like a job the orchestrator queues. Jobs people queue themselves
are never held.

The window is a heuristic. Vespiary does not know what the orchestrator remembers: its session
resumes across restarts and it can reread a closed request, so a job it queues after the window on
a runner's words (for example "in two days, queue X") is **not** held. Raise the window (up to
10080, a week) if that matters, and treat the orchestrator's later work with the same care.

## Health and alerts

Each node's daemon probes the orchestrator's and the busy slots' `/healthz` on 127.0.0.1. A pool is
`running`, `starting`, `degraded` (up but not connected to claude.ai), `down`, `failed`,
`draining`, `drained`, `stopping`, `stopped` or `not-installed`; a slot is `idle`, `starting`,
`busy`, `stopping`, `failed` or `disabled`. The leader raises `runner.down` once a pool that should
run has been down for `runners.alerts.downAfterSec`, repeats it every `runners.alerts.repeatMin`,
and raises `runner.recovered` when it is back. Alerts name the pool and state only; the runner's
error text stays on the dashboard.

## API

All admin only:

| Route                                                          | What                                                                                        |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `GET /runners`, `GET /runners/:pool`                           | Pools with their slots, whether each is on the answering node (`local`), and the kinds      |
| `POST /runners`, `PATCH /runners/:pool[?force=true]`           | Add or change a pool; shrinking a Codex pool answers 409 without `force`                    |
| `PUT /runners/:pool/secret`                                    | Replace the environment secret                                                              |
| `POST /runners/:pool/start\|stop\|restart\|drain`              | `{ "slot"?: n, "force"?: true }`; an action that ends live work answers 409 without `force` |
| `DELETE /runners/:pool[?deleteSecret=true]`                    | Remove a stopped pool                                                                       |
| `GET /runners/:pool/logs[?slot=n&lines=n]`                     | The end of a log, on the pool's node                                                        |
| `GET /runners/doctor`                                          | This node's install, units, secret and health                                               |
| `POST /runners/:pool/pair`                                     | Codex: `{ "slot"?: n }`, a pairing code shown once (`cache-control: no-store`)              |
| `POST /runners/:pool/login`, `GET /runners/:pool/login?slot=n` | Codex: start an instance's device-code sign-in, or read where it is                         |

## Coder (Azure VM)

The `vm-azure` template has a `runner_instances` parameter (0 turns runners off) and a
`runner_version` variable. With runners on, cloud-init installs the slots on every boot from the
`claude` binary it installs. A workspace stop, restart or rebuild recreates the VM and ends every
session; drain first (`vespiary runners drain <pool>`) and turn autostop off while sessions run.
Set the secret over the CLI after the first start, never as a template parameter: Azure shows
custom data in the portal. The template does not install rootless Docker for the slots.

## Migrating from `claude-runner@` units

Hosts that run the vendor runner as hand-made `claude-runner@<port>.service` units under one
`runner` user can move without dropping sessions:

1. Install the slots (`vespiary install runners`) with a health port range that does not collide
   with the old units' ports, and add a pool with the **same** environment secret. Many runners on
   one secret is the vendor's model, and a distinct `--label` tells new from old in the claude.ai
   Runners view.
2. Start the pool. The orchestrator only spawns when no runner is free, so the old units keep taking
   sessions first.
3. Retire the old units without killing sessions: add a drop-in with `Restart=no` to each and run
   `systemctl daemon-reload`. Each exits after its current session. Never `systemctl stop` a busy
   old unit: it has no deferred shutdown.
4. When all have exited, disable them, delete the old secret file, check that `/etc/subuid` and
   `/etc/subgid` ranges of the old `runner` user do not overlap the slots', and remove the user.
5. Issue a new environment secret on claude.ai, set it with `vespiary runners set --secret`, and
   revoke the old one: any copy a session of the old fleet could read stops working.

## Codex remote control (experimental)

Codex's `remote-control` makes one machine reachable from the Codex apps (phone, desktop) of one
ChatGPT account. Vespiary can run it as the `codex` kind: install it, supervise it under systemd,
sign it in, pair devices and watch it. It is **off by default** and stays experimental.

### What it is, and what it is not

- **It is one login, not a pool.** Each instance is one Codex server with its own CODEX_HOME, signed
  in to one ChatGPT account, and only the devices paired with that instance reach it. Nothing
  spreads sessions across instances, there is no capacity, queue or shared secret, and a second
  instance needs its own sign-in and its own pairings. All instances on a node show the same host
  name in the Codex apps.
- **It is not equivalent to Claude runners.** A Claude pool serves anyone in a claude.ai
  organization from fresh, reset slots. A Codex instance serves one person from one long-lived home:
  it is never reset between sessions, so a session sees what earlier ones left there.
- **Its supervision relies on Codex internals.** The default launch uses a hidden Codex flag (see
  [Launch](#launch)), and its health comes from the process and its own output, not from an
  endpoint.

### Turn it on

As root, create the instance users, units and polkit rule (one instance per ChatGPT login):

```sh
sudo vespiary install runners --kind codex --instances 1 --binary /usr/local/bin/codex
```

It needs the same systemd and polkit as Claude runners, and Codex 0.177.4 or later installed by
root. It writes `/etc/vespiary/runners-codex.json`, the units `vespiary-codex@.service`,
`vespiary-codex-pair@.service`, `vespiary-codex-login@.service` and `vespiary-codex-reset@.service`,
and
`/etc/polkit-1/rules.d/50-vespiary-codex.rules`, with files under `/var/lib/vespiary-codex` by
default (never under `/tmp`, where Codex refuses its helper binaries). Then, as the admin:

```sh
vespiary config set runners.codex.enabled true
vespiary runners add codex --node <node id> --instances 1
vespiary runners login codex-<node name>/1     # ChatGPT device code, into that instance only
vespiary runners start codex-<node name>
vespiary runners pair codex-<node name>/1      # a short-lived code for the Codex app
```

The dashboard's Runners page has the same steps: **Sign in** and **Pair device** on each instance.
Turning `runners.codex.enabled` off stops every Codex instance at once and refuses new pools. While
an instance runs, the settings API answers 409 with `confirm: "force"`, because its running turns
end; `vespiary config set` and the dashboard's settings form say so and ask first (`--yes`, or
`?force=true` in the API). `vespiary config edit` and `import` do not ask: they fail, so stop the
pools first. A stopped pool can still be removed.

### Sign-in

`vespiary runners login <pool>/<n>` runs `codex login --device-auth` as the instance's user and
shows the link and code, as `vespiary accounts login` does for job accounts. The ChatGPT login lands
in that instance's CODEX_HOME and nowhere else: Vespiary never stores it, and job accounts never
share it (a refreshed login on one would break the other). Codex reads the login when it starts, so
an instance that was running keeps its old one: it shows "signed in, restart to use" until you
restart the pool, which asks first because it ends running turns. Vespiary never restarts it for
you. Device code sign-in has to be allowed in the ChatGPT account's security settings, or by the
workspace admin. `--status` only shows where the sign-in is, and the code's expiry counts from when
Codex printed it. Unlike a pairing code, a device code is not shown once: while the sign-in waits,
every admin who opens it (`login --status`, the dashboard, or a second `login`) sees the same link
and code, so another admin can finish it. Whoever enters the code chooses the ChatGPT account the
instance signs in to. It is gone once the sign-in ends.

### Pairing

`vespiary runners pair <pool>/<n>`, or **Pair device**, asks the running server for a manual pairing
code and shows it once, to an admin only. Codex decides how long it lasts (minutes). Vespiary keeps
no copy: the pairing oneshot writes it to a file only the daemon can read, which is deleted at once;
it is never logged, and the audit log records only `runner.pair` with "pairing started", once the
instance is known to be running and pairable (refusals are not recorded as pairings). One code is
made at a time per instance: a second request while one is being made is refused, so no two admins
see the same code. Enter it in a Codex app signed in to the same ChatGPT account and workspace.
Paired devices stay paired across restarts; revoke them from the Codex apps.

Sign-in and pairing run as the instance's user, so only the daemon on the pool's node can start
them: run the CLI, or open the dashboard, on that node, as for `runners logs`. The dashboard hides
**Sign in** and **Pair device** for pools on other nodes and says where to go, as does the Nodes
page. Runner pools, of either kind, live on nodes that share the store (standalone nodes and
members); satellites cannot host them yet, and members reach each other only through the store,
with no tunnel between them that could carry a sign-in or a pairing code. **Pair device** is also
hidden for pools with the `foreground` launch, which cannot be paired from Vespiary.

### Launch

| `--option launch=` | Command                                              | Pairing from Vespiary | Stop                                         |
| ------------------ | ---------------------------------------------------- | --------------------- | -------------------------------------------- |
| `app-server`       | `codex app-server --remote-control --listen unix://` | Yes                   | SIGINT drains running turns, up to 5 minutes |
| `foreground`       | `codex remote-control --no-daemon --json`            | No                    | SIGINT ends running turns at once            |

- `app-server`, the default, is what Codex's own daemon runs, minus its detaching, its pid file and
  its self-updater. **`--remote-control` is a hidden flag**: it is not in `--help`, and a Codex
  release may change or drop it without notice. It binds the control socket under CODEX_HOME, which
  is what `codex remote-control pair` talks to. This is why the kind is gated behind
  `runners.codex.enabled`.
- `foreground` is Codex's documented foreground mode. It keeps its socket private, so `pair` cannot
  reach it: pair from a Codex app on the host instead, or switch the launch.
- Vespiary never runs `codex remote-control start`: that daemon detaches, updates itself and fights
  systemd.

### Lifecycle and health

`start`, `drain`, `stop`, `restart`, `set` and `rm` work on Codex pools, and `start`, `drain` and
`stop` on `<pool>/<n>`. There is no orchestrator, and turns run inside the server, so unlike a
Claude drain a **Codex drain ends running turns**: drain, stop and restart all stop the server
(SIGINT, then SIGKILL after 5 minutes). With the `app-server` launch running turns get up to 5
minutes to finish; with `foreground` they end at once. Vespiary cannot tell whether a turn is
running, so `drain`, `stop`, `restart`, and `start` of a failed pool (which restarts every instance)
ask first whenever an instance runs: the API answers 409 with `confirm: "force"`, and the CLI and
the dashboard name the instances and ask. A failed instance is not restarted by the daemon until you
start the pool again.

Removing a pool (`rm`) or shrinking it (`set --instances`) **resets** the instances it no longer
uses: the node stops them (their server, sign-in and any pairing in progress), then
`vespiary-codex-reset@<n>.service` runs `codex logout` and empties the instance's CODEX_HOME and
work directory as its user. The daemon starts the reset without waiting and checks it on the next
tick, so a slow logout never holds up other pools; a failed reset is retried. The ChatGPT login, the remote-control
enrollment, threads and files go, so devices paired with it lose their way in. Shrinking asks first
(`?force=true` in the API); `rm` asks as always. The Codex apps may still list those devices:
revoke them there too. Each instance remembers which pool its home belongs to, so a pool added
again on the node never inherits the previous pool's login: its instances show "resetting" until
the reset has run.

Codex has no health endpoint. An instance is `running` while its unit is active, it was signed in
through Vespiary, and its log since the last start shows no login error (with the `foreground`
launch, also once Codex printed its `--json` status; one still connecting shows
`connected: false`). It is `degraded` when the server runs but no paired device can reach it: never
signed in through Vespiary (a login made by hand on the host counts as none, until a
`runners login`), or its log reads like a missing, expired or revoked ChatGPT login, as Codex's
"remote control requires ChatGPT authentication". Otherwise it is `starting`, `down`, `failed`,
`stopping`, `stopped` or `disabled` (the setting is off, or the instance is drained). The last
error-looking line of its log, or why it is degraded, is shown to admins.

What Vespiary still cannot see: whether the app-server is connected to ChatGPT (it prints no
status, and its control socket speaks an experimental protocol), a login revoked in a way Codex
does not log, a workspace that turned remote control off, and whether any device is paired. All of
it comes from a process its sessions share a user with, so it is a hint, not a guarantee. The leader
raises `runner.down` **once** when a Codex pool has been `down`, `failed` or `degraded` for
`runners.alerts.downAfterSec`, and `runner.recovered` when it is back; it does not repeat.

`set --option launch=...` and `set --mcp` write the new flags and `config.toml` at once, but a
running instance reads them only when it starts; the CLI says so and names `runners restart`, which
asks first. Vespiary never restarts an instance for them by itself.

### Sessions, MCP and approvals

Unless the pool says `--no-mcp`, each instance gets a `runner` token: the daemon writes a
`config.toml` that adds Vespiary's MCP server (copied into CODEX_HOME on every start, so a session's
changes to it do not survive a restart) and the token in an environment file. The token lives as
long as the instance keeps MCP and is revoked when the pool loses MCP or is removed. The environment
file is readable by systemd only (mode 0600, the daemon's), not by the instance's user. Sessions get the
same `runner` role as Claude's: their requests are untrusted, and **every job that follows from one
is held for a human** (the Approvals page, `vespiary approvals approve`, or chat).

### Security

- **Sessions can read the ChatGPT login.** Codex's sandbox mounts the root read-only, so a command a
  session runs can read `auth.json` in its CODEX_HOME and act as that ChatGPT account. Use an account
  you would hand to whoever can steer those sessions, including the text of any repository they
  open.
- **Sessions can read the MCP token**, from the server's environment. It is a `runner` token: it can
  post requests and talk to other runner sessions, nothing more. Codex keeps it out of the shells
  sessions run (`ignore_default_excludes = false`), which raises the bar but is no boundary.
- **Remote clients choose the sandbox.** The Codex app picks each thread's sandbox mode, approval
  policy and config. Only `/etc/codex/requirements.toml` (`allowed_sandbox_modes`,
  `allowed_approval_policies`, an `mcp_servers` allowlist) can pin them, and that file binds every
  Codex on the machine, Vespiary's job agents included. Vespiary does not write it.
- **No reset between sessions.** Unlike a Claude slot, an instance keeps its home, threads and files
  from one session to the next. It is reset only when its pool stops using it (removed or shrunk).
- **Its own users and units.** Each instance runs as `vespiary-codex-<n>` with a private home, no new
  privileges, a private `/tmp`, no access to the daemon's home or sockets, no link-local addresses
  and no binding of the daemon's port. User namespaces stay allowed, since Codex's bubblewrap
  sandbox needs them; on Ubuntu 24.04 unprivileged user namespaces may need an AppArmor profile for
  `bwrap`.

See also [security.md](security.md).

## Not yet verified

Nothing here has run against claude.ai yet. The only live test so far, on an Ubuntu 20.04 host,
confirmed that it cannot run the units and that the vendor flags exist in 2.1.351. These are
untested on a supported host: the units under systemd 250+, the polkit rule's `unit` and `verb` details, the hook's work-order hand-off and slot
selection, session survival across an orchestrator restart, rootless Docker through the global user
unit, the reset script, and the advisory `settings.json` deny on `/run/credentials`.
