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

## How it works

One kind exists today: `claude`. It runs the vendor's `claude self-hosted-runner` in orchestrator
mode:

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
kind has a binary, flags and a health check. GitHub Actions runners will be a second kind.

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

| Route                                             | What                                                                                         |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `GET /runners`, `GET /runners/:pool`              | Pools with their slots, and the kinds that exist                                             |
| `POST /runners`, `PATCH /runners/:pool`           | Add or change a pool                                                                         |
| `PUT /runners/:pool/secret`                       | Replace the environment secret                                                               |
| `POST /runners/:pool/start\|stop\|restart\|drain` | `{ "slot"?: n, "force"?: true }`; a stop that ends live sessions answers 409 without `force` |
| `DELETE /runners/:pool[?deleteSecret=true]`       | Remove a stopped pool                                                                        |
| `GET /runners/:pool/logs[?slot=n&lines=n]`        | The end of a log, on the pool's node                                                         |
| `GET /runners/doctor`                             | This node's install, units, secret and health                                                |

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

## Codex

Codex's remote control is not a runner kind. It pairs one host with the devices of one ChatGPT
login: there is no pool, capacity, shared secret or health endpoint, its credential is an
interactive login sessions can read, and only a machine-wide file can pin its sandbox, which would
also bind Vespiary's own Codex jobs. It can become an experimental kind once Codex has a supported
foreground mode with a health signal.

## Not yet verified

Nothing here has run against claude.ai yet. The only live test so far, on an Ubuntu 20.04 host,
confirmed that it cannot run the units and that the vendor flags exist in 2.1.351. These are
untested on a supported host: the units under systemd 250+, the polkit rule's `unit` and `verb` details, the hook's work-order hand-off and slot
selection, session survival across an orchestrator restart, rootless Docker through the global user
unit, the reset script, and the advisory `settings.json` deny on `/run/credentials`.
