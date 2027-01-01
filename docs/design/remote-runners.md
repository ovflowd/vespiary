# Design: remote runners

Status: built in `src/runners` as of 0.3.0. This page covers phase 1, the Claude kind; the
[GitHub Actions runners](github-actions-runners.md) design builds on the same kind registry, and
the experimental Codex kind is described in
[runners.md](../runners.md#codex-remote-control-experimental). The user-facing page is
[runners.md](../runners.md); this page keeps the decisions and why.

A **remote runner** is a vendor process on a node that serves sessions started outside Vespiary,
such as a claude.ai session on a self-hosted environment. Vespiary installs, supervises and shows
it, and lets its sessions talk to the orchestrator. Runners never take jobs from the queue, and
their sessions are not jobs.

Facts about the vendor CLI come from the 2.1.351 npm tarball (strings read from the binary, never
run), the code.claude.com self-hosted pages, and `--help` and `/healthz` captured from a runner VM
on 2.1.337. **[U]** marks what is not verified on a real host.

## Decisions

| Topic                       | Decision                                                                                                                                    | Why                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runner kinds                | A kind registry separate from providers                                                                                                     | GitHub Actions has no models, accounts or swarm roles. Codex remote control is no pool; it came later as an experimental kind (see [Codex](#codex))     |
| Process model               | The vendor **orchestrator mode**: one `claude self-hosted-runner orchestrator` per node and kind, spawning one-session slots through a hook | Sessions never hold the long-lived environment secret, only a single-use work order. A fixed pool would let every session read the secret               |
| Users                       | One Unix user per slot, `vespiary-runner-<n>`, with its own rootless dockerd, reset between sessions                                        | The 2.1.351 binary warns that sessions under one user can use each other's GitHub connection. Cost: N users and N dockerds, images pulled after a prune |
| Trust                       | Runner sessions and everything they say are untrusted                                                                                       | Any member of the claude.ai organization can start one; dispatch has no per-environment access control, and a repository's text can steer a session     |
| Work from sessions          | Requests are delivered, not held. Every job the orchestrator queues while one is open, or within a day, waits for a human                   | The orchestrator reads them as untrusted text and may act on them. Enforced in the queue path, not in the prompt                                        |
| Sessions and MCP            | On by default, with a narrow `runner` role; runner sessions may message each other                                                          | Unlike swarm jobs, which stay isolated. Talking makes no work by itself, and all work they lead to is approved                                          |
| Control                     | Desired state in the store, a reconciler on each node, `systemctl` through a polkit rule for installed units only                           | The daemon never owns runner processes, so a daemon restart ends no session. polkit cannot let the daemon enable units, so reboots reconcile            |
| Port during daemon restarts | Socket activation keeps the port bound                                                                                                      | Slot units also restrict port binding with `SocketBindDeny=`                                                                                            |
| Satellites                  | Only GitHub Actions pools                                                                                                                   | Claude and Codex need local access to the store. The primary drives GitHub slots over the tunnel.                                                       |

## How the pieces fit

```text
claude.ai ──poll──> vespiary-runner-orchestrator@claude  (user vespiary-runner-orch, holds the secret)
                       │ runs hooks/spawn-runner per queued session, with a work order
                       ▼
                    copies the order to orders/<n>.jwt, systemctl start vespiary-runner@<n>
                       ▼
                    vespiary-runner@<n>  (user vespiary-runner-<n>)
                       ExecStartPre=+ runner-credential: root takes orders/<n>.jwt, hands a copy
                       ExecStart= runner-run: one session, then exit
                       ExecStopPost=+ resets the slot as root
```

- **Hook.** Bash, root-owned, run as the orchestrator user. It reads the enabled slots the daemon
  writes (`config/orchestrator/slots`), takes a lock, skips a repeated order id whose slot still
  runs, copies the work order for the first inactive slot and starts it with `--no-block`. All busy:
  exit 1 with a `user-message:` line, which the vendor retries. A malformed order id: exit 2. Slots
  are their own units, outside the orchestrator's cgroup, so restarting the orchestrator ends no
  session **[U]**.
- **Slot.** `Restart=no` (a work order works once), `KillMode=mixed`, `MemoryMax`/`CPUQuota` on the
  unit and on the user's slice where rootless containers run, no link-local addresses, no binding
  of the daemon's or other runners' health ports, no access to the daemon's home, the agent
  launcher, the signer, the orders or the orchestrator's config.
- **Credentials through root.** No unit loads a file the daemon or the orchestrator writes: systemd
  reads `LoadCredential=` and `EnvironmentFile=` sources as root, following links, so their writer
  could have it copy another root-only file into the unit. Root's `runner-credential`
  (`ExecStartPre=+`) enters the writer's directory once it checked it belongs to the user named at
  install. A slot's work order is single-use, so root renames it into a root-only spool, out of the
  orchestrator user's reach, and checks it there; the orchestrator's environment secret must stay
  the daemon's (deleting it revokes it), so root reads it as the daemon, without following a link
  or waiting on a FIFO. Either must be a regular, single-link 0600 file of its writer; root copies
  at most the size it checked and hands the unit's user a 0400 copy in `/run/vespiary-runners`.
  `runner-run` then starts the vendor binary as the unit's user, with the daemon's flags read word
  by word. GitHub's `slot-credential` and Codex's `codex-credential` share these checks.
- **Reset** (`session-reset`, root, before and after each session): prune the user's Docker
  (images too unless `keepImages`), stop `user@<uid>.service` and kill every process, remove the
  crontab and its files in `/var/tmp`, `/dev/shm` and `/dev/mqueue`, delete the slot's
  `.claude.json`, rebuild home and work directory from a root-owned skeleton, start the user
  manager again. Rootless dockerd is a root-owned global user unit (`ConditionGroup=`), so a
  session cannot change what starts next time **[U]**.
- **Units and polkit** are rendered by `vespiary install runners` (root), which also creates the
  users with fixed uids and non-overlapping subordinate ranges, linger, cron and at denials, the
  directories with their owners and modes, and `/etc/vespiary/runners.json`, the manifest of what
  the daemon may drive. `deploy/systemd/` ships the rendered defaults; a test keeps them equal.
- **Requirements.** systemd 250 or later (`SocketBind*` needs 249) and polkit 0.106 or later
  (JavaScript rules): Ubuntu 24.04 or Debian 12. Ubuntu 20.04, the existing runner VM, and 22.04
  cannot run these units; the install refuses them. `SocketBind*` also needs a systemd built with
  BPF, which [Ubuntu 24.04's is not](../runners.md#requirements).

## Store and settings

Migration `004_runners`: `runner_pools` (node, kind, name, desired state, slot count, label, MCP
flag, kind options, secret ref and version, restart generation, last status), `runner_slots`
(desired state, status, current MCP token), `runner_messages`, and the `runner` role added to
`api_tokens` (SQLite rebuilds the table for its CHECK). One pool per node and kind. Pools are rows,
not settings: they are per node and carry a secret. The `runners` settings section holds what is
cluster-wide: the manifest path, the poll interval, the approval window and timeout, and the alert
thresholds.

## Lifecycle

| Action                | Effect                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `start`               | Orchestrator started. A `failed` one is reset only by an admin start (a restart generation), so a bad secret cannot loop |
| `drain`               | Orchestrator stopped, slots file emptied: no new sessions, running ones finish. Never ends a session                     |
| `stop`                | Drain, then stop every slot. With live sessions it names them and needs confirmation (`force` in the API)                |
| `restart`             | Orchestrator only; slots keep serving                                                                                    |
| `drain\|stop <p>/<n>` | One slot out of rotation, or its session ended after confirmation                                                        |
| `rm`                  | Only a stopped pool; revokes the slots' tokens, optionally deletes the secret                                            |

The reconciler (`src/runners/reconciler.mjs`, every `runners.pollSec`) writes the secret (0600,
which root reads for the orchestrator at its start), the orchestrator's and each slot's flags (plain
words only, checked when written and again by `runner-run`), the slots file and advisory session
settings; starts and stops units toward the desired state; mints each idle slot's MCP token; probes
`/healthz` on loopback; and stores pool and slot status. Vendor text (`last_error`, `runner_id`) is
clipped, shown to admins only and never put in alerts.

## Sessions, MCP and approvals

- **Token per session.** The reset deletes the slot's `.claude.json`; the reconciler then revokes
  the slot's token scope (`runner:<pool>/<n>`) and writes a fresh one. The runner seeds the file
  into the session's config through `SELF_HOSTED_RUNNER_HOST_CONFIG_DIR`. Rejected: `--exec-path`
  wrappers (the runner withholds its built-in `gh` from such sessions) and managed settings (they
  bind the whole node).
- **Role.** `runner` reaches `post_request`, `my_requests` and `get_replies` on its own requests
  (`accountRef` `runner:<scope>#<token>`), `runner_status` (orchestrator state and board),
  `runner_peers`, `runner_send` and `runner_inbox`. No REST route accepts it. Every former
  `role === 'agent'` scoping check became `isScopedRole`.
- **Messages.** Addressed `<pool>/<slot>` or to all, kept a week. A session reads only messages
  sent after its token was minted, so a slot's next session never sees the last one's mail.
- **Approval.** `enqueueWatched` covers every job queued over MCP, whoever the client, and
  `enqueueFor` covers `POST /queue` from the orchestrator. If any request filed under `runner:` is
  open or changed within `runners.approval.windowMin`, the job is queued and parked in one
  transaction, and a `runner.job` system approval is filed (no caller can create that kind). The
  leader settles held jobs on every tick and on every approval event: approved is queued, denied,
  withdrawn or expired is cancelled. Chat approvals work through the existing flow. What people
  queue on the dashboard, with the CLI or over REST is never held. Rejected: holding the requests
  themselves (it hides information the orchestrator should weigh) and tracking which requests the
  orchestrator read (the pane and resume paths would need it too). The window is simpler but only a
  heuristic: an orchestrator that remembers or rereads a runner's words after it is not held, so it
  defaults to a day and the docs say so. Only the approval (`settleHeldJobs`) or an admin may resume
  or retry a held job.

## Health and alerts

Pool states: `running`, `starting` (3-minute grace after a start), `degraded` (up, not connected),
`down`, `failed`, `draining`, `drained`, `stopping`, `stopped`, `not-installed`. Slot states:
`idle`, `starting`, `busy`, `stopping`, `failed`, `disabled`. The leader's `watchRunners` raises
`runner.down` per pool after `alerts.downAfterSec`, repeats it every `alerts.repeatMin`, and
`runner.recovered` when it is back; which alerts are raised lives in kv, so a new leader does not
repeat them.

## Secrets, honestly

The orchestrator mode keeps the environment secret off every session. What remains: a session can
read anything its own user can, including its (spent) work order; the secret file sits on the same
host as the sessions, protected by file modes and unit sandboxing rather than a host boundary (the
vendor prefers spawning on another host). Rotate on claude.ai and with `runners set --secret`,
then restart the orchestrator: it reads root's copy, which root refreshes only at its start.

## Codex

Codex 0.177.4 remote control pairs one host with the devices of one ChatGPT login: no pool,
capacity, shared secret, organization dispatch or health endpoint; its credential is an interactive
login sessions can read; only a machine-wide file can pin its sandbox, which would also bind
Vespiary's own Codex jobs. The first version left it out for these reasons. It is now built as an
**experimental** kind, `codex`, behind `runners.codex.enabled` (off), and presented as what it is:

| Topic       | Decision                                                                                                                        | Why                                                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shape       | `shape: 'standalone'`: each slot is one long-running server, user `vespiary-codex-<n>`, its own CODEX_HOME                      | One CODEX_HOME is one login and one set of pairings; there is nothing to orchestrate                                                                                          |
| Install     | `vespiary install runners --kind codex`, a manifest of its own (`/etc/vespiary/runners-codex.json`)                             | A Codex install never changes Claude's slots, users or polkit rule                                                                                                            |
| Launch      | Default `codex app-server --remote-control --listen unix://`; `launch=foreground` runs `remote-control --no-daemon --json`      | Codex 0.178.0 still has no supported mode that both runs in the foreground and can be paired: `--no-daemon` keeps its socket private. The hidden flag is documented and gated |
| Stop        | `KillSignal=SIGINT`, `KillMode=mixed`, `TimeoutStopSec=5min`                                                                    | The app-server drains running turns on SIGINT or SIGTERM; `--no-daemon` handles only SIGINT                                                                                   |
| Sign-in     | `codex login --device-auth` as the instance user (`vespiary-codex-login@`), parsed with the provider flow                       | The login stays in CODEX_HOME. Copying a job account's login would split one refresh token between two consumers                                                              |
| Pairing     | `codex remote-control pair --json` as the instance user (`vespiary-codex-pair@`), output to a daemon-only file, deleted at once | The manual code is shown once to an admin; the QR payload is never shown; the audit says only that pairing started                                                            |
| Health      | Unit state, plus the `--json` status line after a start marker in the log; alert once, then on recovery                         | No `/healthz`; the app-server's status needs its experimental JSON-RPC                                                                                                        |
| MCP         | `config.toml` rendered by the daemon and copied in on every start, token in an environment file                                 | Codex rejects an inline `bearer_token` and deprecates `-c`                                                                                                                    |
| Sandbox pin | Not written                                                                                                                     | `/etc/codex/requirements.toml` binds every Codex on the machine, Vespiary's job agents included                                                                               |

## Rejected or deferred

- **Fixed pool of `claude self-hosted-runner` units** with the secret per instance: every session
  could read the secret (vendor: treat it as readable by every session on a fixed fleet).
- **One shared user per environment**: sessions could read each other's checkouts, environment and
  GitHub connection.
- **Holding runner requests until released**: replaced by approving the work they lead to.
- **Socket-inode to cgroup checks before trusting `/healthz`**: needs root; `SocketBindDeny=` on
  slots and their user slices covers the same attack, where systemd
  [applies it](../runners.md#requirements).
- **Memory-floor gate in the job scheduler**, nftables default-deny for private networks,
  `ProtectProc=invisible`, `uniform-path` workspaces, a data disk on vm-azure: deferred until
  tested on a real host.

## Not verified on a real host

Everything live against claude.ai. In particular: the units under systemd 250+, the polkit
`unit`/`verb` details, the hook's work-order hand-off and late-registration behaviour, session
survival across an orchestrator restart, the reset script with rootless Docker, the global dockerd
user unit, whether the hook inherits the orchestrator's environment (the secret is given by file
only, so it carries none), `runner-credential` as root under systemd (its checks ran in tests as
an ordinary user), and the advisory `settings.json` deny on `/run/credentials` and
`/run/vespiary-runners`. The planned
live test is on the Coder workspace `codex-vm`, which runs Ubuntu 20.04 and therefore needs either
an OS upgrade or a separate 24.04 VM first.

## Implementation map

| Piece                     | Where                                                                                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Kinds, options, flags     | `src/runners/kinds.mjs`                                                                                                                                            |
| Install, units, scripts   | `src/runners/claude/install.mjs`, `units.mjs`, `deploy/systemd/vespiary-runner*@.service`                                                                          |
| Reconciler, driver, probe | `src/runners/reconciler.mjs`, `driver.mjs`, `files.mjs`, `manifest.mjs`                                                                                            |
| Alerts, doctor, API       | `src/runners/watch.mjs`, `doctor.mjs`, `routes.mjs`                                                                                                                |
| Approval hold             | `src/runners/hold.mjs`, `src/services/runner-work.mjs`                                                                                                             |
| Store and service         | `src/store/migrations/004_runners.mjs`, `src/services/runners.mjs`                                                                                                 |
| MCP                       | `src/mcp/tools/runners.mjs`, the `own`, `ask` and `runner` access classes                                                                                          |
| CLI and dashboard         | `src/cli/commands/runners.mjs`, `vespiary install runners`, `web/js/pages/runners.mjs`                                                                             |
| Tests                     | `src/runners/__tests__`, `src/services/__tests__/runners.test.mjs`, `src/mcp/__tests__/runner-role.test.mjs`, fake runner `src/__tests__/fixtures/fake-runner.mjs` |
