# Remote runners

A **remote runner** serves work that starts outside Vespiary. The three kinds run claude.ai
sessions in a [self-hosted environment](https://code.claude.com/docs/en/self-hosted-environments),
[Codex remote control](#codex-remote-control-experimental) or [GitHub Actions](#github-actions-runners)
workflow jobs. Vespiary starts and stops runners and watches their health. Runners never take
jobs from the queue.

Runner sessions are **untrusted**. Anyone in the claude.ai organization can start one, and a
repository's text can steer it. Vespiary holds every job that follows from a Claude or Codex session's
request until a human approves it. A Claude session also runs as a user of its own and never gets the
environment's long-lived secret.

The design behind this page is [design/remote-runners.md](design/remote-runners.md).

## Kinds

| Kind     | What one pool is                                                                                                | Credential                                                                | Isolation                                                                       | Status                                                             |
| -------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `claude` | Slots that serve the claude.ai sessions people queue on a self-hosted environment, one session per slot         | The environment secret, held by the vendor orchestrator only              | One user per slot, reset by root after each session; MCP with the `runner` role | Supported, not yet live-tested                                     |
| `codex`  | Codex servers, each signed in to one ChatGPT account and reachable only from the devices paired with it         | A ChatGPT login in each instance's `CODEX_HOME`, readable by its sessions | One user per instance, never reset between sessions; MCP with the `runner` role | [Experimental](#codex-remote-control-experimental), off by default |
| `github` | Slots that each take one GitHub Actions job of a repository or organization through a just-in-time registration | A GitHub App or fine-grained token, held by the daemon only               | One user per slot, cleaned by root after every job; no MCP                      | [Experimental](#github-actions-runners), untested on GitHub        |

All run on nodes with the `runners` [capability](cluster.md#capabilities), as users of their own
under systemd. Claude and Codex hold every job that follows from their sessions' requests for a
human; GitHub runners get no MCP token, so nothing they do starts work in Vespiary.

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
  serves different people in turn, who [have to trust each other](#isolation).
- The daemon on that node reconciles every `runners.pollSec` (10 s): it writes the secret and the
  flags, starts and stops units toward the pool's desired state, probes `/healthz` on loopback and
  stores what it saw. It never owns runner processes, so restarting the daemon ends no session.
- Root, not systemd, reads what the daemon and the orchestrator write for the units, and hands the
  unit's user a copy ([how](design/remote-runners.md#how-the-pieces-fit)). Nothing the daemon writes
  is an `EnvironmentFile=` or a `LoadCredential=` source, which systemd would read as root.

Runner kinds are separate from providers. A provider has models, accounts and swarm roles; a runner
kind has a binary, flags and a health check.

## Requirements

- Linux with systemd 250 or later and polkit 0.106 or later: Ubuntu 24.04, Debian 12 or newer. The
  rule that lets the daemon drive exactly these units needs a polkit that reads JavaScript rules. On
  Ubuntu 22.04 (systemd 249, polkit 0.105) and 20.04 (systemd 245) polkit ignores the rule.
  `vespiary install runners` checks both and refuses.
- For the rules that keep a slot from the daemon's port and from the health ports of the others
  (`SocketBindDeny=`): a systemd built with BPF, and cgroup v2. Without them the units run all the
  same, but these rules do nothing and systemd doesn't say so. `vespiary install runners` and
  `vespiary runners doctor` warn then, and don't refuse. `systemctl --version` shows
  `+BPF_FRAMEWORK` or `-BPF_FRAMEWORK`:

  | System       | systemd | These rules |
  | ------------ | ------- | ----------- |
  | Ubuntu 24.04 | 255     | do nothing  |
  | Ubuntu 26.04 | 259     | apply       |
  | Debian 12    |         | not checked |
  | Debian 13    | 257     | apply       |
  | Fedora 45    | 262     | apply       |
  | Arch         | 262     | apply       |

  This is read from how each systemd was built. Nobody has tried a port in a running unit on these
  systems yet. Where the rules do nothing, use no `http://localhost:7700` on that machine, neither in
  a browser nor in a program, and keep people who don't trust each other off its slots.

- The `claude` binary, version 2.1.341 or later (`--health-host`), installed by root.
- For containers in sessions: `uidmap` and `docker-ce-rootless-extras` (rootless Docker for each
  slot user).
- About 4 GiB of memory and 2 CPUs per slot, the vendor's sizing.
- A claude.ai self-hosted environment and its environment secret.

## Set up

As root, create the slot users, units, polkit rule, hook, reset script and the scripts that hand the
units their credentials:

```sh
sudo vespiary install runners --instances 4 --binary /usr/local/bin/claude
```

`--print` shows the plan without running it. Options: `--root` (default
`/var/lib/vespiary-runners`), `--vespiary-home` and `--user` for the daemon, `--health-port`
(default 18080; slot n uses 18080 + n), `--daemon-port` (the daemon's `listen.port`, default 7700,
which no session may bind), `--memory` and `--cpu` per slot. The install writes
`/etc/vespiary/runners.json`, the root-owned list of what the daemon may drive. Running it again
with more instances adds slots. Root creates and writes only in directories that nobody else can
change, so an install under a `--root` that others can write above is refused; it leaves
`$VESPIARY_HOME` to the daemon.

Then, as the daemon's admin, add a pool with the environment secret and start it:

```sh
sudo cat /root/environment-secret |
  sudo -iu vespiary vespiary runners add claude --node <node id> --instances 4 --secret -
vespiary runners start claude-<node name>
vespiary runners doctor
```

`runners doctor` grades what is missing by the pools on the node: a note when no pool targets it,
a warning while its pools are stopped, and a failure once one should run and cannot start. An
outdated or unsafe install, such as a unit from before root handed out its credentials, is at least
a warning whatever the pools.

A pool starts `stopped`. `--label` names the runners on claude.ai (default: the pool name), one
word of letters, digits and `._/:@%+=,-`; `--no-mcp` keeps sessions off Vespiary's MCP server;
`--option key=value` sets a kind option, and `--option key=` puts one back to its default:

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

The dashboard's **Runners** section, under Integrations, has the same actions, with the same
confirmations, and adds and configures pools of every kind (**Add pool**, **Configure**) as
`runners add` and `runners set` do. Every action is audited (`runner.pool.add|set|rm`,
`runner.start|stop|restart|drain`, `runner.secret.set`).

After a reboot, the daemon starts the pools whose desired state is `running`. Slots are never
restarted: a work order works once.

`vespiary runners logs <pool>[/<n>]` shows the end of the orchestrator's or a slot's log, from
`<root>/logs` on the pool's node. `vespiary runners show <pool>` shows each slot and the last error
the runner reported; that text comes from the vendor process and is shown to admins only.

## Isolation

**Share a runner host only among people who trust each other.** What follows is there to keep every
session away from root and from the daemon.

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
  or the signer, no [cloud metadata](security.md#cloud-metadata) or other link-local address,
  per-slot memory and CPU limits on the unit and on the user's slice where rootless containers run.
  [Where systemd applies the rule](#requirements), no binding of the daemon's port or another
  runner's health port.
- **Files.** The orchestrator's config dir is readable by its user only, each slot's by that slot
  only. `/etc/cron.deny` and `/etc/at.deny` list every slot user.
- **Root.** Root works in a slot's home and work directory only as the slot's user, or deletes them
  whole, so a link a session leaves there leads it nowhere. With `keepImages`, a file beside the image
  store that the slot user cannot delete takes the images along.

## Secrets

The environment secret is stored encrypted like every Vespiary secret. The daemon on the pool's node
writes it to `$VESPIARY_HOME/runners/claude/environment-secret` (0600). At each orchestrator start,
root checks that file is the daemon's regular, single-link 0600 file, reads it as the daemon (never
following a link), and copies it to `/run/vespiary-runners/claude.secret` (0400, the orchestrator
user's), removed when the orchestrator stops. **Sessions never get it**: their slot gets a
single-use, short-lived work order, which root moves out of the orchestrator's directory before the
slot starts and hands the slot user as `/run/vespiary-runners/slot-<n>.order`, deleted by the reset
after the session. The value never appears in API responses, the audit log or alerts.

Replace the secret with `vespiary runners set <pool> --secret @file`. The orchestrator reads root's copy,
which root refreshes only when the orchestrator starts, so the new secret takes effect once you
restart it: `vespiary runners restart <pool>` (sessions keep running), as `runners set` and the
dashboard remind you. On claude.ai, keys issued earlier keep working until you revoke them.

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
orchestrator queues is parked** behind a `runner.job` approval. Owners and approvers decide it like
any other approval: on the Approvals page or with `vespiary approvals approve <ref>`. Chat (WhatsApp,
Telegram and the rest) can approve or deny it, although its message does not hold the prompt: read
that with `vespiary queue show` or on the dashboard first. Approved, the job is queued; denied,
withdrawn or expired (`runners.approval.timeoutSec`, a day), it is cancelled. The server enforces
this; the orchestrator's prompt cannot opt out of it, and the orchestrator cannot resume, retry or
rerun a held job, before or after a denial: only its approval or an admin releases it. The job shows
[what it waits for](architecture.md#waiting-for-somebodys-answer). A rerun of
any other job is held like a job the orchestrator queues. Jobs a person's MCP client queues or
reruns are held the same way, whatever its role, since it is a model reading the same requests
([mcp.md](mcp.md#roles)), and no MCP client can release a held job. Jobs people queue themselves, on
the dashboard, with the CLI or over the REST API, are never held.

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

| Route                                                          | What                                                                                                                                     |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /runners`, `GET /runners/:pool`                           | Pools with their slots, warnings, whether each is on the answering node (`local`), and the kinds; one GitHub pool also has its last jobs |
| `POST /runners`, `PATCH /runners/:pool[?force=true]`           | Add or change a pool; an option set to `null` takes its default; shrinking a Codex pool answers 409 without `force`                      |
| `PUT /runners/:pool/secret`                                    | Replace the pool's secret                                                                                                                |
| `POST /runners/:pool/start\|stop\|restart\|drain`              | `{ "slot"?: n, "force"?: true }`; an action that ends live work answers 409 without `force`                                              |
| `DELETE /runners/:pool[?deleteSecret=true]`                    | Remove a stopped pool (a GitHub pool once none of its registrations is left)                                                             |
| `GET /runners/:pool/logs[?slot=n&lines=n]`                     | The end of a log, on the pool's node; a GitHub pool needs `slot`                                                                         |
| `GET /runners/doctor`                                          | This node's install, units, secret and health                                                                                            |
| `POST /runners/:pool/pair`                                     | Codex: `{ "slot"?: n }`, a pairing code shown once (`cache-control: no-store`)                                                           |
| `POST /runners/:pool/login`, `GET /runners/:pool/login?slot=n` | Codex: start an instance's device-code sign-in, or read where it is                                                                      |

Each kind in `kinds` says how its pools behave, so clients need no branch on its id: what a slot is
called (`unit`) and runs (`work`), which slot states hold live work (`liveStates`), which actions
end it (`endingActions`) and in what words (`ending`, with `{n}` for the count), what removing or
shrinking a pool does (`removal`, `shrinkResets`), what its secret is (`secret`, or null), whether
its sessions may get MCP (`mcp`) and whether the settings keep it off (`enabled`). A pool of a kind
the answering Vespiary does not know, from a newer member of the cluster, is still listed, without
warnings; actions on it answer 400, and it can be removed once stopped.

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

## GitHub Actions runners

A node can host
[self-hosted GitHub Actions runners](https://docs.github.com/en/actions/hosting-your-own-runners)
for an organization or one repository, alone or next to agents, Claude runners and file sharing.
It needs the `runners` capability; a node with only `runners` runs only CI. The design is
[design/github-actions-runners.md](design/github-actions-runners.md).

**Untested against GitHub.** Everything below ran against a fake GitHub API and a fake runner
binary only. No organization, repository, App or token was used, and no workflow job has run on
these units yet.

### How it works

- **Just-in-time runners.** For every free slot the daemon asks GitHub for a JIT config
  (`generate-jitconfig`): one registration that takes **one job**. The runner takes it and exits,
  root cleans the slot, and the daemon registers a fresh one. The daemon is the orchestrator: there
  is no vendor process, and slots are never restarted (`Restart=no`).
- **A fixed warm pool** of `--count` runners per node. Autoscaling with GitHub's runner scale set
  API is designed, not built.
- **One user per slot** (`vespiary-ci-<n>`, uids from 62001), in no group of the daemon's, the job
  agents', Docker's or the Claude slots', with its own subordinate ids and, with `--docker
  rootless`, its own rootless dockerd (`vespiary-ci-dockerd.service`, started only for the
  `vespiary-ci-docker` group). Never the `docker` group.
- **The JIT config never reaches argv.** The daemon writes it to
  `$VESPIARY_HOME/runners/github/slot-<n>.env` (0600, the daemon's). Root's `slot-credential`
  (`ExecStartPre=+`) renames it into a root-only spool, where the daemon can no longer swap it,
  accepts it only as a regular file with one link, owned by the daemon, mode 0600 and at most 64 KiB
  (a link is moved as a link and refused, never followed), and copies at most that much of it to
  `/run/vespiary-ci/<n>.start`, 0400 and the slot user's, in a directory only root writes.
  `slot-run` passes it to the runner as `ACTIONS_RUNNER_INPUT_JITCONFIG`; the runner reads the
  variable and clears it, so job steps do not inherit it. They can still read their own runner's
  registration, which is single-use and already bound to their job; the cleanup deletes it. A
  persistent runner's registration token, which could register more runners for about an hour, goes
  to `/run/vespiary-ci/<n>.register` instead: `slot-prepare` hands it to `config.sh`, and root
  deletes the file before the listener starts, so no job step can read it. The daemon's file is
  never an `EnvironmentFile=` or a `LoadCredential=` source, which systemd would read as root,
  following links, so nothing the daemon writes reaches root's commands.
- **Cleanup after every job** (`ExecStopPost=+`, as root): the slot's containers, volumes, networks
  and images (its own dockerd only), every process of the slot user, its crontab, its files in
  `/tmp`, `/var/tmp`, `/dev/shm` and `/dev/mqueue`, its job hook files, the runner copy, work folder
  and tool cache, and its home, reset from a root-owned skeleton. With rootless Docker it then
  starts the slot user's manager again, so the next job has a dockerd. Root deletes the slot's home
  and work directory whole and fills the new home as the slot user, so a planted link cannot point it
  anywhere else. Between cleanups the daemon reads a slot's job hook files and deletes only files and
  links there. **A failed or missing cleanup report takes the slot out of service.** If the pool
  and slot should run, Vespiary retries after 30 seconds, then doubles the wait up to 15 minutes.
  Each retry uses the installed slot unit. An empty start file deliberately fails the credential
  check before the listener starts, so systemd runs the cleanup hook. A failed start with
  `start file refused: empty` in the slot log is expected during a retry. A daemon restart can
  resume a retry that left its empty start file behind. Only a successful report root publishes
  after the retry was dispatched releases the slot. Normal registration and capacity checks
  still apply.
- **No metadata services.** The unit and the slot user's slice deny `169.254.0.0/16` (the AWS, GCP
  and Azure metadata service at 169.254.169.254), `168.63.129.16` (Azure's wire server), IPv6
  link-local and the [other clouds' addresses](security.md#cloud-metadata). Jobs cannot bind the
  daemon's port and cannot read `$VESPIARY_HOME`, the agent launcher or the signer.
- **Jobs survive daemon restarts.** Runner units are systemd's. A restarted daemon reads the units,
  its stored runner names and GitHub's runner list, and adopts what runs. While the daemon is down
  no slot is replaced, so the warm pool shrinks; running jobs are unaffected.
- **Capacity is shared.** On a node with `agents`, swarm jobs, Claude sessions and GitHub runners
  (idle ones included) share `cluster.capacity` (or `swarm.maxConcurrentJobs`, or the limit a
  satellite reports): the executor leases fewer jobs while runners run, and the daemon keeps fewer
  runners warm while jobs run. On a node without `agents`, the pool's count is the only limit.
- **No MCP.** GitHub runners get no Vespiary token and cannot ask the orchestrator for anything, so
  nothing they do starts work in Vespiary. If that ever changes, their requests need approval like
  Claude runner sessions'.

### Set up

1. Create a **GitHub App** (preferred) owned by the organization, with **Self-hosted runners: Read
   and write** (organization permission) for an organization scope, or **Administration: Read and
   write** (repository permission) for a repository scope, plus **Metadata: Read**. Install it on
   the organization or the repository. A **fine-grained personal access token** with the same
   permissions works too. Classic tokens (`ghp_`) are refused unless the pool sets
   `allowClassicToken`, since they reach every repository of their user.
2. For an organization, create a **runner group** for Vespiary in the organization's Actions
   settings, limited to the repositories that may use it, with public repositories not allowed.
3. Install the slots as root:

   ```sh
   sudo vespiary install runners --kind github --max-slots 2 --docker rootless
   ```

   `--max-slots` creates the slot users and units (at most 64); `--docker none` (the default) or
   `rootless`; `--arch x64|arm64` (default: this machine); `--memory` and `--cpu` per slot (4G and
   200%). It adds to an existing Claude install and keeps it, and the other way round. `--print`
   shows the plan.

4. Add the pool and start it:

   ```sh
   sudo cat /root/vespiary-ci.private-key.pem |
     sudo -iu vespiary vespiary runners add github --node <node id> --scope org:acme \
       --group vespiary --labels gpu --count 2 --app-id 123456 --app-key -
   vespiary runners start github-<node name>
   vespiary runners doctor
   ```

   For one repository: `--scope repo:acme/api`. For a fine-grained token:
   `--github-token env:GITHUB_RUNNER_TOKEN` (or `-`, or `@file`). `--installation-id` skips looking
   the App's installation up.

   **With a git account.** If the App or token is already a [git account](cli.md#git), name it
   instead of storing it twice: `--account <label>` (`runners set <pool> --account none` goes back
   to the pool's own credential). The account must be a github.com GitHub App or token account; it
   needs the runner permission above next to whatever its jobs use, and `vespiary runners doctor`
   and the first registration name the permission when it is missing. The pool stores the
   account's id, uses a new secret as soon as the account has one, and the account cannot be
   removed while a pool uses it. On the dashboard, **Add pool** and **Configure** under
   Integrations → Runners pick the account from those under Integrations → Git, and **Test** on the
   pool's page checks its credential and permissions.

The daemon downloads `actions-runner-linux-<arch>-<version>.tar.gz`, the newest GitHub offers the
scope, refuses it unless its SHA-256 matches the one GitHub's `downloads` endpoint lists, and keeps
it in `<root>/ci/cache`, which slot users can read and not change. Each start copies it into the
slot, so a runner that updates itself changes only its own copy.

### Options

Each is a flag of `runners add` and `runners set`, or `--option key=value`:

| Flag                | Option              | Default   | What it does                                                                                          |
| ------------------- | ------------------- | --------- | ----------------------------------------------------------------------------------------------------- |
| `--scope`           | `scope`             | required  | `org:<org>` or `repo:<owner>/<repo>`                                                                  |
| `--group`           | `group`             | `Default` | The organization runner group, by name; repository runners use the default group                      |
| `--labels`          | `labels`            | none      | Extra labels, besides `self-hosted`, `linux`, `X64` or `ARM64`, `vespiary` and `vespiary-node-<node>` |
| `--count`           | (the pool's size)   | required  | Warm runners on the node, at most the installed slots                                                 |
| `--work-folder`     | `workFolder`        | `_work`   | The work folder, inside the runner's own directory                                                    |
| `--memory`, `--cpu` | `memory`, `cpu`     | install's | Per-runner limits on the unit and its user's slice, set with `set-property --runtime` at each start   |
| `--disk-floor`      | `diskFloorGb`       | `10`      | No new runner while the runners' filesystem has less free space, in GiB; alerts                       |
| `--job-timeout`     | `jobTimeoutMin`     | `360`     | Vespiary cancels a job that runs longer and records it as cancelled by timeout                        |
| `--persistent`      | `persistent`        | off       | See below. **Loosens isolation**                                                                      |
| `--allow-public`    | `allowPublic`       | off       | Lets public repositories use the runners. **Loosens isolation**                                       |
| `--allow-internal`  | `allowInternal`     | off       | Lets internal repositories use the runners. **Loosens isolation**                                     |
|                     | `allowClassicToken` | off       | Accepts a classic token                                                                               |
| `--account`         | `account`           | none      | A git account (GitHub App or token) to register with, instead of the pool's own credential            |

`--scope` and `--group` change only on a stopped pool with no registration left on GitHub:
runners registered under the old scope would keep serving it, out of sight of the new scope's
runner list and visibility check.

**Persistent runners** (`--persistent`) register once with `config.sh` and keep their
registration, files and caches between jobs: there is **no cleanup between jobs**, so one job can
leave code, credentials or poisoned caches for the next. Their registration token goes to
`config.sh` only; the listener starts without it. Use them only for one trusted repository. The
CLI, the API and the dashboard repeat the warning.

### Public and internal repositories

Anyone who can open a pull request on a public repository can run code on its self-hosted runners.
Vespiary registers runners only when:

- for a repository scope, the repository is private (internal needs `allowInternal`);
- for an organization scope, the runner group does not allow public repositories.

It checks this before the first registration and every five minutes. When the check fails, the
pool is `blocked`: no new runner registers, every idle runner is deregistered and drained, and an
alert is raised. `allowPublic` overrides, with a warning everywhere. `doctor` also warns when the
scope runs workflows from fork pull requests on private repositories. For an organization scope,
Vespiary cannot see each repository's visibility: the runner group is the boundary, so keep it
limited to the repositories you mean.

### Using the runners

Workflows pick them by label or group:

```yaml
jobs:
  build:
    runs-on: [self-hosted, vespiary] # any Vespiary runner of the scope
    # runs-on: [self-hosted, vespiary, gpu]           # one with your own label
    # runs-on: [self-hosted, vespiary-node-gpu-box]   # one node
    # runs-on: { group: vespiary }                    # an organization runner group
```

Vespiary never edits workflows. These machines are **not GitHub's hosted images**: they have
`bash`, `git`, `curl` and what you installed, nothing else. Install toolchains on the node, use
`actions/setup-node`, `actions/setup-python` and the like (they download into the slot's tool
cache, which is wiped after each job), or run steps in containers with `--docker rootless`.

**Caching:** nothing survives a job, by design. Use `actions/cache` (GitHub's cache service) for
dependencies and build outputs, and a registry or pull-through mirror for images. Do not count on a
warm `~/.npm` or Docker layer cache between jobs.

**Docker:** with `--docker rootless`, `docker` in steps reaches the slot's own rootless dockerd.
The runner bind-mounts `/var/run/docker.sock` into `container:` jobs and Docker actions whatever
`DOCKER_HOST` says, so those may not work under rootless Docker, and on a node that also runs
rootful Docker the slot user must not be able to open that socket (it is not in the `docker`
group). Neither is tested.

### Lifecycle

| Command                             | What happens                                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `vespiary runners start <pool>`     | Registers a runner in every enabled slot                                                                          |
| `vespiary runners drain <pool>`     | No new registrations. Each idle runner's registration is deleted first, then it stops; busy ones finish their job |
| `vespiary runners stop <pool>`      | Deletes the registrations and stops every runner now, cancelling running jobs (asks first)                        |
| `vespiary runners restart <pool>`   | Clears back-offs and requests cleanup again for enabled slots with faults. Running jobs continue                  |
| `vespiary runners drain <pool>/<n>` | The same for one slot                                                                                             |
| `vespiary runners set <pool> …`     | Changes options, count or credential; the next registration uses them                                             |
| `vespiary runners rm <pool>`        | Removes a stopped pool once none of its registrations is left on GitHub                                           |
| `vespiary runners logs <pool>/<n>`  | The end of a slot's runner log                                                                                    |
| `vespiary runners show <pool>`      | Each runner's state, repository, workflow, job link, duration and memory, and the last jobs                       |

**Drain never cancels a job.** SIGTERM and SIGINT both cancel a running job, so a runner is
stopped only once its registration is deleted (GitHub can no longer give it a job) and it shows no
job for 15 seconds (no job hook, no `Runner.Worker` process, GitHub not reporting it busy), or when
it exits by itself. GitHub answering the delete with 422 counts as busy. Lowering `--count` drains
the slots above it the same way. While its node is draining (`vespiary nodes drain`), a pool starts
no new runner; the ones running keep serving.

**Back-off.** A rate limit waits for `retry-after`, then `x-ratelimit-reset`, else at least a
minute; other GitHub errors back the pool off from 30 seconds, doubling while they last, up to 15
minutes; only a call that succeeds starts over. A runner that exits
with an error, or within a minute of starting, backs its slot off the same way, so a broken network
cannot turn into a registration loop. A 403 or 404 names the exact permission that is missing.

**Stale registrations.** Runner names are `vsp-<node>-<pool>-<slot>-<random>`. Registrations with
the pool's prefix that no slot holds (a registration whose answer was lost, a runner that died) are
deleted; nothing else in the scope is touched.

**Runner versions.** Each start uses the newest verified runner. The daemon reads GitHub's
end-of-life dates for that version and alerts 14 days ahead. A runner that exits to update (codes
3, 4, 6 and 7) makes it refresh the cache first. If GitHub has no dates for the version (the
endpoint answers 404), there is no version alert; the cache still follows the newest release every
six hours, and a failed refresh raises the registration alert.

### Status and alerts

A GitHub pool is `running`, `starting`, `degraded` (some runners serve, registrations fail),
`blocked` (visibility), `down`, `draining`, `drained`, `stopping`, `stopped` or `not-installed`. A
slot is `idle` (online on GitHub), `registering`, `busy`, `draining`, `stopping`, `waiting`,
`backoff`, `disabled` or `out-of-service`. State comes from the unit, the job hooks and GitHub's
runner list, read at most every 30 seconds with ETags.

Job details come from job hooks that run as the slot user and drop a small file for the daemon.
That content is the job's, so the daemon keeps only a valid repository, workflow name and run id,
drops a repository outside the scope, and builds the link itself
(`https://github.com/<owner>/<repo>/actions/runs/<id>`). The last 50 jobs of each pool are kept,
and the **Logs** tab of the pool's page on the dashboard lists them.

Pool alerts cover registration failures (`runner.github.register`), a runner
offline on GitHub while idle for two minutes (`offline`), the runner version within 14 days of its
end of life (`version`), a failed cleanup (`cleanup`), free disk under the floor (`disk`) and a
refused scope (`visibility`). Alerts name the pool only. GitHub's messages stay on the dashboard.
Each problem raises one warning and clears once. While the pool should run, an unresolved
`runner.github.cleanup` warning repeats every `runners.alerts.repeatMin` (default 30 minutes).
Use `vespiary runners show <pool>` to find the affected slots and check their unit logs.

`vespiary runners doctor` checks, for each GitHub pool: outbound HTTPS to `api.github.com` and
`github.com`, the credential and its read permissions (write is checked at the first
registration), visibility and the fork pull request setting, rootless Docker, free disk and the
cached runner version. Runners also need `*.actions.githubusercontent.com`, which doctor does not
check.

### On satellites

A [satellite](cluster.md#satellites) can host GitHub runners too: a CI box behind NAT, or a GPU
machine that runs workflow jobs and agent jobs. The GitHub credential stays on the primary, which
drives the satellite's slots over its [tunnel](cluster.md#the-tunnel):

```sh
# On the satellite, as root: the slot users and units, as on any node
sudo vespiary install runners --kind github --max-slots 2 --docker rootless

# On the primary
vespiary nodes capabilities <satellite id> --enable runners
vespiary runners add github --node <satellite id> --scope org:acme --count 2 --account acme-ci
vespiary runners start github-<satellite name>
```

- **The primary decides, the satellite runs.** The node that holds the satellite's tunnel (the
  primary, or the member it joined) reads GitHub, checks the scope's visibility, mints each JIT
  config and deletes registrations, exactly as for a local pool. Each tick it asks the satellite
  for its slots: the units, the job hooks' events, the last cleanups, `Runner.Worker` and memory,
  free disk and the cached runner version. These passes run on a timer of their own, side by side,
  so a satellite that answers slowly delays only its own pools, never the node's own pools, alerts
  or approvals.
- **One start at a time crosses the tunnel.** For a free slot the primary mints a registration and
  sends that start alone (`ci.start`): the JIT config, or a persistent runner's registration
  inputs, and the pool's limits. The satellite checks it, writes it to its own
  `$VESPIARY_HOME/runners/github/slot-<n>.env` (0600) and starts the slot; root's
  `slot-credential` takes it from there as on any node. The satellite never gets the App key or
  token, and nothing it is sent is logged or stored on either side; the primary's store keeps the
  runner's name and id only. A start the tunnel loses is sent again and answered once; the
  satellite keeps the last start's id beside the start file, so one resent after its daemon
  restarted is answered as done too. A start that fails backs that slot off, and its registration
  is deleted. A cleanup retry uses `ci.start` with `cleanupOnly` and no credentials. Upgrade
  satellites before the primary so they can identify which root report was present when the
  retry was dispatched. The slot stays out of service until the primary can confirm a retry.
- **Root's install on the satellite is the ceiling.** The satellite starts and stops only the
  GitHub slots its root wrote into `/etc/vespiary/runners.json` (`vespiary install runners`), and
  refuses a slot that still runs. The `runners` capability is a switch the primary sets, not a
  guard against it: the satellite answers nothing while it is off, nor while it drives a GitHub
  pool of its own. To keep a machine from ever hosting runners, don't install them there.
- **Runner versions.** The primary reads GitHub's download list with the pool's credential and
  sends the satellite the version, the archive's name and its SHA-256 (`ci.release`). The
  satellite downloads it from the actions/runner release only
  (`https://github.com/actions/runner/releases/download/v<version>/actions-runner-linux-<arch>-<version>.tar.gz`,
  its own architecture), one download at a time, checks the checksum and caches it. No runner starts
  there until it has it.
- **Offline or draining.** Nothing is minted for a satellite whose tunnel is down or that is
  [draining](cluster.md#node-health); runners already there keep serving the jobs they hold. Once
  its heartbeat is a minute late, the leader shows the pool `down` (or `stopping`, `draining`)
  with the reason. Stop and remove a pool while its satellite is online, so its registrations are
  deleted; otherwise `runners rm` refuses until you delete them on GitHub.
  A pool of any kind that was started can be removed once its node has looked at it again, or once
  the node was removed. A look that fails does not count: fix what the node's log gives for
  `runner reconcile failed`.
- **Capacity.** A satellite with `agents` shares its job limit with these runners: the primary
  starts runners only into room the satellite's jobs leave, and leases it fewer jobs while they
  run.
- **Versions.** A satellite that does not answer these calls shows the pool `down`
  with `update it`.

`vespiary runners doctor` on the satellite checks its install, units and host; the pool's
credential, permissions and scope are tested from the primary's Integrations page. `runners logs`
does not reach a satellite yet: read `<root>/logs/ci-<n>.log` there.

### Not supported yet

- **Claude and Codex pools on satellites.** Only GitHub Actions pools run on
  [satellites](#on-satellites); the others need the store on their node and run on the primary and
  members. Adding one on a satellite is refused.
- **A disk quota per slot.** `--disk-floor` stops new runners when the runners' filesystem is
  nearly full, but one job can still fill it for the others, and for the daemon if it shares the
  filesystem. Put `<root>` (default `/var/lib/vespiary-runners`) on a filesystem of its own, or
  use XFS project quotas on `<root>/ci/slots` and `<root>/ci/home` yourself. Set them on these two
  folders, so that new folders inherit them: each slot's own folder in them is made again after every
  job, and a quota or an access list set there is lost.
- **Docker mode per pool.** `--docker` is chosen at install time for every slot of the node.
- **Autoscaling** with the runner scale set API, a preview API with only a Go client.
- **Untested:** pools on a satellite over a real tunnel (the tests drive the satellite's calls
  directly), everything against real GitHub (JIT registration, the labels GitHub adds, whether
  DELETE refuses a busy runner, the deprecations endpoint), the units and the cleanup on a real
  host, `set-property` through polkit, rootless Docker with `container:` jobs and `services:`, and
  persistent runners' `config.sh` reading its inputs from the environment, and `slot-credential`
  as root under systemd (its checks ran in tests as an ordinary user).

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
root's scripts `codex-credential` and `codex-run` in `<root>/bin`, and
`/etc/polkit-1/rules.d/50-vespiary-codex.rules`, with files under `/var/lib/vespiary-codex` by
default (never under `/tmp`, where Codex refuses its helper binaries). Then, as the admin:

```sh
vespiary config set runners.codex.enabled true
vespiary runners add codex --node <node id> --instances 1
vespiary runners login codex-<node name>/1     # ChatGPT device code, into that instance only
vespiary runners start codex-<node name>
vespiary runners pair codex-<node name>/1      # a short-lived code for the Codex app
```

The dashboard's Integrations → Runners section has the same steps: **Sign in** and **Pair device**
on each instance. Turning `runners.codex.enabled` off stops every Codex instance at once and refuses
new pools. While an instance runs, the settings API answers 409 with `confirm: "force"`, because its
running turns end; `vespiary config set` and the dashboard's settings form say so and ask first
(`--yes`, or `?force=true` in the API). `vespiary config edit` and `import` do not ask: they fail,
so stop the pools first. A stopped pool can still be removed.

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
no copy: the pairing oneshot writes it to a file only the daemon can read, which is emptied at once;
it is never logged, and the audit log records only `runner.pair` with "pairing started", once the
instance is known to be running and pairable (refusals are not recorded as pairings). One code is
made at a time per instance: a second request while one is being made is refused, so no two admins
see the same code. Enter it in a Codex app signed in to the same ChatGPT account and workspace.
Paired devices stay paired across restarts; revoke them from the Codex apps.

Sign-in and pairing run as the instance's user, so only the daemon on the pool's node can start
them: run the CLI, or open the dashboard, on that node, as for `runners logs`. The dashboard hides
**Sign in** and **Pair device** for pools on other nodes and says where to go, as does the Nodes
page. Claude and Codex pools live on nodes that share the store (standalone nodes and members);
satellites cannot host them yet, and members reach each other only through the store, with no tunnel
between them that could carry a sign-in or a pairing code. **Pair device** is also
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
tick, so a slow logout never holds up other pools; a failed reset is retried. The ChatGPT login, the
remote-control enrollment, threads and files go, so devices paired with it lose their way in.
Shrinking asks first (`?force=true` in the API); `rm` asks as always. The Codex apps may still list
those devices: revoke them there too. Each instance remembers which pool its home belongs to, so a
pool added again on the node never inherits the previous pool's login: its instances show
"resetting" until the reset has run.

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
changes to it do not survive a restart) and the token in `<root>/config/<n>/mcp.env` (0600, the
daemon's, unreadable by the instance's user). The token lives as long as the instance keeps MCP and
is revoked when the pool loses MCP or is removed. Systemd never reads the daemon's file: at each
start root's `codex-credential` enters the instance's config directory once it checked it is the
daemon's, accepts `mcp.env` only as a regular, single-link 0600 file of the daemon's, reads it as
the daemon (never following a link), and writes the token line alone to
`/run/vespiary-codex/<n>.env`, which only root reads and systemd loads into the server's
environment. The flags reach Codex through `codex-run`, as the instance's user, word by word. Sessions get the
same `runner` role as Claude's: their requests are untrusted, and **every job that follows from one
is held for a human** (the Approvals page, `vespiary approvals approve` or chat).

### Security

- **Sessions can read the ChatGPT login.** Codex's sandbox mounts the root read-only, so a command a
  session runs can read `auth.json` in its CODEX_HOME and act as that ChatGPT account. Use an
  account you would hand to whoever can steer those sessions, including the text of any repository
  they open.
- **Sessions can read the MCP token**, from the server's environment. It is a `runner` token: it can
  post requests and talk to other runner sessions, nothing more. Codex keeps it out of the shells
  sessions run (`ignore_default_excludes = false`), which raises the bar but is no boundary.
- **Remote clients choose the sandbox.** The Codex app picks each thread's sandbox mode, approval
  policy and config. Only `/etc/codex/requirements.toml` (`allowed_sandbox_modes`,
  `allowed_approval_policies`, an `mcp_servers` allowlist) can pin them, and that file binds every
  Codex on the machine, Vespiary's job agents included. Vespiary does not write it.
- **No reset between sessions.** Unlike a Claude slot, an instance keeps its home, threads and files
  from one session to the next. It is reset only when its pool stops using it (removed or shrunk).
- **Its own users and units.** Each instance runs as `vespiary-codex-<n>` with a private home, no
  new privileges, a private `/tmp`, no access to the daemon's home or sockets, no link-local
  addresses and no binding of the daemon's port. User namespaces stay allowed, since Codex's
  bubblewrap sandbox needs them; on Ubuntu 24.04 unprivileged user namespaces may need an AppArmor
  profile for `bwrap`.

See also [security.md](security.md).

## Not yet verified

Nothing here has run against claude.ai yet. The two live tests so far, on an Ubuntu 20.04 host,
confirmed that it cannot run the units and that the vendor flags exist in 2.1.351 and 2.1.352. These
are untested on a supported host: the units under systemd 250+, the polkit rule's `unit` and `verb`
details, the hook's work-order hand-off and slot selection, session survival across an orchestrator
restart, rootless Docker through the global user unit, the reset script, `runner-credential` as root
under systemd (its checks ran in tests as an ordinary user), and the advisory `settings.json` deny
on `/run/credentials` and `/run/vespiary-runners`.
