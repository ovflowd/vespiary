# Configuration

Vespiary has two kinds of configuration:

- The [bootstrap config](#bootstrap-config), `config.yaml` plus `VESPIARY_*` variables, says where a
  node keeps its data, where it listens, and which database and cluster it uses. Restart the daemon
  after you change it.
- [Settings](#settings) cover everything else. They live in the store, apply without a restart and
  are shared by members using the same store. Satellites have their own settings, including
  [tunnel timings](cluster.md#tunnel-settings). Edit them in the dashboard, the CLI or the REST API.

## Bootstrap config

`vespiary init` writes `$VESPIARY_HOME/config.yaml` with mode 0600. Every key is optional:

```yaml
home: /var/lib/vespiary # data folder; default $XDG_DATA_HOME/vespiary, or ~/.local/share/vespiary
listen:
  host: 127.0.0.1 # 0.0.0.0 in the container image
  port: 7700 # vespiary.socket holds host:port; run `vespiary install service` after a change
  trustProxy: false # true, or proxy addresses, behind a TLS reverse proxy
socket: run/vespiary.sock # relative paths are under home; owner-only (0600). Keep it in a folder only the daemon's user can write to
logLevel: info # fatal, error, warn, info, debug, trace, silent
store:
  driver: sqlite # sqlite or postgres; inferred from url
  url: null # sqlite: file path (default vespiary.db); postgres: postgres://...
  synchronous: FULL # sqlite only: FULL or NORMAL (see below)
  cache: true # keep rows of the dashboard's pages in memory
cluster:
  mode: standalone # standalone, member or satellite
  nodeName: node-a # default: the host name
  primaryUrl: null # satellite: https://primary.example.com
  nodeToken: null # satellite: a node token, as env:NAME or file:/path
  transport: tunnel # satellite: tunnel (default) or https (polling only)
  labels: [] # job labels this node accepts
  capacity: null # jobs at once on this node; null = swarm.maxConcurrentJobs (cluster.md#capacity)
  gpuCapacity: 1 # jobs with the gpu label at once on this node
  capabilities: null # agents, runners, files; null = [agents]; first start only
executor:
  agentUser: null # run jobs as this user (security.md#agent-user); the system unit sets vespiary-agent
  agentSocket: /run/vespiary-agent/launch.sock # the agent launcher (vespiary-agent.socket)
files: # what this node shares with the files capability; only this file can widen it
  roots: [] # e.g. [{ name: outbox, path: ~/Vespiary/Outbox, mode: outbox }]
  deny: [] # extra deny patterns, on top of the built-in ones (.ssh, *.pem, keychains...)
  limits:
    maxFileBytes: 26214400 # 25 MiB per file; a root's own maxFileBytes can only be lower
    maxBytesPerDay: 209715200 # 200 MiB read and written per day
    inboxQuotaBytes: 1073741824 # 1 GiB in each inbox root
  confirm:
    drops: true # hold every drop until someone on this machine accepts it
    fetches: false # hold fetches from read roots until someone on this machine allows them
masterKey:
  file: master.key # or { env: VESPIARY_MASTER_KEY }
seed: {} # see Seed below
```

- `store.synchronous` sets SQLite's `PRAGMA synchronous`. `FULL` fsyncs the write-ahead log
  on every commit. `NORMAL` fsyncs only at checkpoints: a crash of the daemon loses nothing, a
  power cut or OS crash can lose the last commits, and the database is never corrupted. SQLite
  runs on threads of its own, so a slow fsync does not stall the daemon, but each write waits
  for it: on a slow disk, use `NORMAL`. Restart the daemon after a change.
- `store.url` and `cluster.nodeToken` take `env:NAME` or `file:/path`, so the file holds no
  password. A PostgreSQL on the same machine needs none:
  `postgres:///vespiary?host=/var/run/postgresql&user=vespiary` logs in as the system user
  ([Database](deployment/bare-metal.md#database)). The daemon does not start with the password
  `change-me`.
- Changing `store` alone does not take the data along: `vespiary store move`
  [copies it and switches](deployment/bare-metal.md#moving-between-sqlite-and-postgresql).
- For a PostgreSQL on another machine, end `store.url` with `?sslmode=verify-full`, and add
  `&sslrootcert=/path/ca.pem` when its certificate comes from an authority of your own. Without
  `sslmode` the connection is not encrypted. Where you trust the network between them, say so with
  `sslmode=disable`, or with `sslmode=no-verify` for encryption without a check. If you cannot
  change the URL, set `PGSSLMODE` to the same word. `vespiary init` refuses a new installation that
  says neither. An existing one gets a warning in the daemon's log and in `vespiary doctor`, and a
  later version will refuse to start.
- Without `cluster.nodeName`, a new node uses the hostname before the first dot. The default
  allows ASCII letters, digits, dashes, underscores, dots and spaces. Other characters become
  dashes. Vespiary trims separators and keeps whole segments up to 64 characters, cutting a
  longer first segment at 64. An empty result becomes `node-` plus a short random ID. If the
  name is taken, Vespiary adds `-2`, `-3` and so on within the same limit. A registered node
  keeps its name across restarts and upgrades unless you set a name explicitly.
- A name or id means one node. Names that differ only in case, Unicode form, the kind of dash or
  invisible characters count as the same, and a name cannot be another node's id or read like one (`n_...`). A
  node that sets such a `cluster.nodeName` keeps the name it has, or gets a free one when it is new,
  and a satellite logs that. `vespiary nodes ls` shows every name.
- `cluster.gpuCapacity` counts only jobs with the `gpu` label, which also count against
  `capacity`. Docker gives every such container all of the node's GPUs, so the default runs one at
  a time ([deployment/bare-metal.md](deployment/bare-metal.md#gpu-containers)).
- `member` mode needs a PostgreSQL store, and `satellite` mode needs `primaryUrl` and `nodeToken`.
  Without them the daemon refuses to start. [cluster.md](cluster.md) explains the modes.
- `cluster.transport` is how a satellite reaches its primary: `tunnel`, the default, keeps one
  outbound WebSocket open that carries its calls and the primary's calls to it, and uses HTTPS
  while the tunnel is down; `https` only polls, so the primary can't reach the node
  ([cluster.md](cluster.md#the-tunnel)).
- `cluster.capabilities` is what the node does the first time it registers: `agents` (run jobs),
  `runners` and `files`. After that the store keeps it, and you change it with
  [`vespiary nodes capabilities`](cluster.md#capabilities). Without `agents` the node runs no jobs.
- `files` names the folders this node shares once an admin switches on its `files` capability:
  each root has a `name`, a `path` (`~` is the user's home) and a `mode`, `read`, `outbox` or
  `inbox`. It is the ceiling: the primary can only narrow it, and nothing on the primary can
  edit it ([cluster.md](cluster.md#file-sharing)). `files.confirm` is what waits for the person
  on this machine (`vespiary nodes files held` run on it); turning `drops` off lets drops land as
  soon as a human on the primary approved them.

### Environment variables

Each variable overrides its key in the file. `VESPIARY_STORE_URL` and `VESPIARY_NODE_TOKEN` also
take `env:NAME` or `file:/path`.

| Variable                   | Overrides                                                                        |
| -------------------------- | -------------------------------------------------------------------------------- |
| `VESPIARY_HOME`            | `home`                                                                           |
| `VESPIARY_CONFIG`          | Where `config.yaml` is read from                                                 |
| `VESPIARY_LISTEN`          | `listen.host` and `listen.port` together, as `host:port` (`[::1]:7700` for IPv6) |
| `VESPIARY_LISTEN_HOST`     | `listen.host`                                                                    |
| `VESPIARY_LISTEN_PORT`     | `listen.port`                                                                    |
| `VESPIARY_TRUST_PROXY`     | `listen.trustProxy` (`true`, `false` or addresses)                               |
| `VESPIARY_SOCKET`          | `socket`                                                                         |
| `VESPIARY_LOG_LEVEL`       | `logLevel`                                                                       |
| `VESPIARY_STORE_DRIVER`    | `store.driver`                                                                   |
| `VESPIARY_STORE_URL`       | `store.url`                                                                      |
| `VESPIARY_STORE_CACHE`     | `store.cache` (`true` or `false`)                                                |
| `VESPIARY_CLUSTER_MODE`    | `cluster.mode`                                                                   |
| `VESPIARY_NODE_NAME`       | `cluster.nodeName`                                                               |
| `VESPIARY_PRIMARY_URL`     | `cluster.primaryUrl`                                                             |
| `VESPIARY_NODE_TOKEN`      | `cluster.nodeToken`                                                              |
| `VESPIARY_NODE_TRANSPORT`  | `cluster.transport` (`tunnel` or `https`)                                        |
| `VESPIARY_NODE_LABELS`     | `cluster.labels`, comma-separated                                                |
| `VESPIARY_NODE_CAPACITY`   | `cluster.capacity`                                                               |
| `VESPIARY_GPU_CAPACITY`    | `cluster.gpuCapacity`                                                            |
| `VESPIARY_AGENT_USER`      | `executor.agentUser` (empty: jobs run as the daemon's user)                      |
| `VESPIARY_AGENT_SOCKET`    | `executor.agentSocket`                                                           |
| `VESPIARY_MASTER_KEY`      | The master key itself (32 bytes as base64 or hex)                                |
| `VESPIARY_MASTER_KEY_FILE` | `masterKey.file`                                                                 |

The CLI also reads `VESPIARY_URL` and `VESPIARY_TOKEN` to talk to a remote daemon
([cli.md](cli.md#local-and-remote)).

### The master key

Every secret in the store is encrypted with the master key. `vespiary init`, or the daemon if it
starts first, creates `master.key` (32 random bytes, base64, mode 0600) and warns you to back it up.
Keep an encrypted copy of the key separate from database backups. Losing it also makes sealed
outbox messages unreadable. To restore, stop every node, restore the database and its matching
key (mode 0600, owned by the daemon user) or restore the original environment secret before
starting any node. Verify that a stored secret opens before resuming delivery.

A daemon whose key does not open every stored secret still starts, but raises an alert that says
where the original key belongs. Put that key back before you enter any credential again: one stored
under another key is lost once the original is back.

The drain retains damaged or unresolved entries in `messaging-outbox` and records their keys and
reasons in `messaging-outbox-recovery`. With delivery stopped, an administrator can restore the
matching key or repair a damaged entry from backup and remove its recovery marker to retry.
For an uncertain audience, verify the recipients and prior deliveries, requeue privately for
missing recipients and retire the original entry and marker together.

Every member of a cluster needs the same key. Generate one with `openssl rand -base64 32` and give
it to each node with `VESPIARY_MASTER_KEY` or `VESPIARY_MASTER_KEY_FILE`.

The text of [private chats](security.md#private-chats) is encrypted with the key too. The first node
records the id of the key, and each node compares its own at every start. A node with another key
starts and raises an alert. It writes new chats in plain text, shows the older ones as unreadable and
holds back their unsent answers. Put the original key back and restart it: what it wrote in plain
text is encrypted after that start. A key that Vespiary made, at a start or with `vespiary init`, on
a database that already had private chats is not recorded as theirs, also not at later starts.

If the key is lost, the encrypted chats are lost with it, like the stored secrets. To accept a new
key, stop every node and run this on the database, with the id of the new key, which the alert names
as `this one`:

```sql
DELETE FROM kv WHERE namespace = 'private-text' AND key = 'key-id';
INSERT INTO kv (namespace, key, value, updated_at)
VALUES ('private-text', 'key-id', '"<key id>"', 0);
```

### Seed

For new accounts, local models or channels, first apply the file with
`vespiary init --config <file>` and review [integration terms](legal.md). For unattended setup,
review the selected integrations and run `vespiary init --config <file> --accept-terms`.
The daemon cannot consent at startup.

Use `seed:` to declare settings, projects, people and accounts in the config file, for GitOps or
unattended installs. On every start, the daemon adds only what is missing: settings sections nobody
has written yet, and projects and people that do not exist. It never overwrites later changes. To
apply a seed over what exists, run `vespiary config import <file> --force`.

Administrator exports put an inactive pre-CI project override in the project's `legacyCi` field.
If an older export still has a known legacy value under `providerOverrides.ci`, move the value to
`legacyCi` alongside `providerOverrides` before using the seed. Use `providerOverrides.ci` for
active settings. A project seed can specify only one of these fields.

The daemon does not add accounts from a seed; `init` and `config import` do. An account is found by
its provider and label. If you rename or remove one, change the seed too: until then, every start
logs a warning that names it, and applying the seed again adds it again.

```yaml
seed:
  settings:
    orchestrator: { provider: claude }
    swarm: { provider: codex, maxConcurrentJobs: 4 }
    dashboard: { origins: ["https://vespiary.example.com"] }
  projects:
    - { name: web, sourceKind: git, source: "https://github.com/me/web.git", defaultBranch: main, pushBranches: true }
    - { name: notes, sourceKind: path, source: /srv/notes }
  people:
    - { name: alice, roles: [owner], identities: { telegram: ["123456789"] } }
  accounts:
    - { provider: claude, label: team, authKind: api_key, secret: env:ANTHROPIC_API_KEY }
    - { provider: codex, label: me, authKind: cli_login }
```

A seed writes chat ids only for people with no passkey, as unproven ones, and their first passkey
removes them: [each person links their own](messaging.md#people-and-identities). Importing over
somebody who can sign in leaves their accounts as they are.

For [custom job branches](git.md#job-branch-names), an owner can add
`providerOverrides: { jobBranchPatterns: ["feat/ui-*", "fix/api-*"] }` to a project in
`seed.projects`. Leaving it out allows only the standard Vespiary names for pushes.

Secrets in a seed (account secrets, channel secrets, the voice API key) take `env:NAME` or
`file:/path`. `vespiary config export` prints the current state in this shape. Each secret becomes
an `env:VESPIARY_...` placeholder, so the file imports on another instance. `--with-secret-refs`
keeps this instance's `secret:<id>` references instead. Projects with a file remote are left out and
named in a warning: add their remote and the projects on the other instance before the import.
[Groups](messaging.md#groups) are not in the file yet. The export names everybody whose groups it
leaves out.

Administrator seed restores preserve legacy project CI overrides for re-export. Projects with
legacy overrides use the current CI defaults.

## Settings

Change a setting with `vespiary config set <section>.<key> <value>`, the dashboard's Settings page
or `PATCH /api/v1/settings/<section>`. Every change is checked against the section's schema
(`vespiary config schema` prints it), audited and announced as a `settings.changed` event. Each
section has a version, so two people editing at once cannot overwrite each other.

Secret fields take the plain value. Vespiary stores it encrypted, and the setting keeps only a
`secret:<id>` reference. [cli.md](cli.md#conventions) has the CLI forms.

### instance

| Key                    | Default    | Meaning                                                                                                                             |
| ---------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `instance.name`        | `vespiary` | Shown in the dashboard and in passkey names, and given to the orchestrator                                                          |
| `instance.publicUrl`   | `null`     | The URL people reach this instance at, used for invite links and to add nodes. Jobs on a satellite use the address it joined with   |
| `instance.timezone`    | `UTC`      | IANA time zone for the daily brief and times in chat                                                                                |
| `instance.issueBase`   | `null`     | `https` URL that `#123` in chat links to, like `https://github.com/org/repo/issues/`. A channel's `options.issueBase` overrides it. |
| `instance.gitLinkApps` | unset      | Client IDs of the applications people [sign in through to link their accounts](security.md#applications-for-linking), by host       |

### orchestrator

| Key                                        | Default              | Meaning                                                                                                                                                                                    |
| ------------------------------------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `orchestrator.provider`                    | `claude`             | A provider id: `claude`, `codex`, `opencode`, `grok`, `copilot`, `perplexity`, `ollama`, `mlx`                                                                                             |
| `orchestrator.model`                       | `null`               | Model id; `null` uses the provider's default, else the CLI's                                                                                                                               |
| `orchestrator.effort`                      | unset                | Reasoning effort for the main orchestrator; unset uses the provider's                                                                                                                      |
| `orchestrator.account`                     | `null`               | Account id; `null` picks one the way a job does                                                                                                                                            |
| `orchestrator.fallbacks`                   | unset                | Provider ids to [move to during an outage](providers.md#failover-to-another-provider), in order. Unset, it stays where it is                                                               |
| `orchestrator.mode`                        | `tmux`               | `tmux` (long-lived, interactive) or `headless` (one turn per wake)                                                                                                                         |
| `orchestrator.enabled`                     | `true`               | `false` keeps the orchestrator stopped; jobs still run                                                                                                                                     |
| `orchestrator.promptAppend`                | `''`                 | Your text, added to the built-in instructions (house rules, project notes)                                                                                                                 |
| `orchestrator.statusLine`                  | `true`               | Vespiary's status line in a Claude Code `tmux` session, which records its [usage windows](providers.md#usage-windows); `false` keeps your own status line there                            |
| `orchestrator.console.resizeToFitViewer`   | `true`               | Fit the detached tmux window to the [dashboard console](dashboard.md#orchestrator-console)                                                                                                 |
| `orchestrator.console.defaultSize.columns` | `160`                | Detached width in cells, from 80 to 240                                                                                                                                                    |
| `orchestrator.console.defaultSize.rows`    | `50`                 | Detached height in lines, from 24 to 80                                                                                                                                                    |
| `orchestrator.guard.nudgeAfterIdleSec`     | `300`                | Idle time before a reminder. Fresh work wakes a ready tmux prompt on the next guard pass.                                                                                                  |
| `orchestrator.guard.nudgeCooldownSec`      | `900`                | Minimum interval between reminders for the same work                                                                                                                                       |
| `orchestrator.guard.restartAfterIdleSec`   | `2100`               | Idle this long with work waiting: restart it, continuing the session unless it read [outside issue text](security.md#issue-text-from-outside-vespiary)                                     |
| `orchestrator.guard.restartMinIntervalSec` | `3600`               | At most one restart this often                                                                                                                                                             |
| `orchestrator.guard.heartbeatAfterMin`     | `[30, 60, 120, 240]` | Wake an idle orchestrator with nothing waiting after these many minutes in a row                                                                                                           |
| `orchestrator.guard.usageLimitAlert`       | `true`               | Alert everyone when a [usage limit](architecture.md#usage-limits) pauses it, and when it resumes                                                                                           |
| `orchestrator.instances`                   | `[]`                 | More orchestrators besides `main`, each `{ id, provider, fallbacks, model, effort, account, mode, enabled }` with the defaults above ([the design](architecture.md#several-orchestrators)) |
| `orchestrator.routing`                     | `least-loaded`       | How new requests and finished jobs are shared out: `least-loaded` or `round-robin`                                                                                                         |

- The section's own `provider`, `fallbacks`, `model`, `effort`, `account`, `mode` and `enabled` are
  the orchestrator `main`. The prompt, `statusLine`, the console settings, the guard and the routing
  are shared by every orchestrator. An `id` is a lowercase letter and up to 23 lowercase letters, digits or dashes, and `main` is taken.
  `vespiary orchestrators add|set|rm` edits the list.
- Changes to provider, model, effort or mode take effect on restart. Choose **Restart now**
  after saving to apply them immediately. Keeping the same provider and account lets the
  CLI resume its conversation.
  `statusLine` applies from each orchestrator's next session; `vespiary orchestrator restart`
  applies it to `main` now and `vespiary orchestrators restart <id>` to another.
  `fallbacks` applies at once.
- It keeps the account its session started on while that account is enabled, above weight 0 and not
  cooling down after an error or at its limit, or while no other is free. When it has to switch, it
  starts a fresh session with a resume prompt.
- `vespiary usage --by role` counts its tokens as role `orchestrator`. In `tmux` mode only a Claude
  Code orchestrator is counted; headless turns are counted for every provider.

### swarm

| Key                                | Default                 | Meaning                                                                                                                            |
| ---------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `swarm.spawn.parkOnFailure`        | `false`                 | Park queued parents when a sub-job fails                                                                                           |
| `swarm.spawn.enabled`              | `true`                  | Allow related jobs                                                                                                                 |
| `swarm.spawn.requireApproval`      | `true`                  | Hold worker spawns for approval, and [bugs jobs file](review-convergence.md#bugs-noticed-outside-a-review) from the daily clean-up |
| `swarm.spawn.maxDepth`             | `3`                     | Maximum generations of spawned work                                                                                                |
| `swarm.spawn.maxPerJob`            | `5`                     | Sub-jobs and follow-ups per job                                                                                                    |
| `swarm.spawn.maxPerProject`        | `100`                   | Project budget per rolling day                                                                                                     |
| `swarm.spawn.perMinute`            | `10`                    | Project rate limit                                                                                                                 |
| `swarm.provider`                   | `codex`                 | Default provider for jobs; a job may name another                                                                                  |
| `swarm.fallbacks`                  | `[]`                    | Ordered targets for unpinned jobs when accounts are unavailable, each a provider or `provider:model`                               |
| `swarm.model`                      | `null`                  | Default model for jobs                                                                                                             |
| `swarm.memory.maxTotal`            | `75%`                   | Node's job pool, as a percentage of RAM or an absolute size in `M` or `G`                                                          |
| `swarm.memory.reserveForHost`      | `10%`                   | RAM left available for the host, in percent, `M` or `G`                                                                            |
| `swarm.memory.auto`                | `true`                  | Use recent job memory peaks for admission                                                                                          |
| `swarm.memory.pressureAvg10`       | `5`                     | Treat scarce memory as pressure at this memory PSI some avg10 percentage                                                           |
| `swarm.memory.loadPerCpu`          | `1.5`                   | Stop admitting above this one-minute host load per host logical CPU                                                                |
| `swarm.maxConcurrentJobs`          | `3`                     | Jobs at once per node; `cluster.capacity` overrides it on one node                                                                 |
| `swarm.memoryTokens`               | `1500`                  | Context budget per job or direct message, zero disables injection                                                                  |
| `swarm.memoryEmbeddingModel`       | `nomic-embed-text:v1.5` | Pulled Ollama model for local ranking, or `null` for lexical ranking                                                               |
| `swarm.memorySuggestionModels`     | `{}`                    | Map of project IDs to local Ollama generation models for [pending suggestions](memories.md#suggestions-from-jobs)                  |
| `swarm.maxAttempts`                | `3`                     | Tries before a failing job is parked                                                                                               |
| `swarm.defaultMode`                | `rw`                    | `rw` (worktree on a branch) or `ro` (read-only)                                                                                    |
| `swarm.jobTimeoutMin`              | `240`                   | A job running longer is stopped and fails, [on satellites](cluster.md#rules-from-the-primary) too                                  |
| `swarm.parkedRetryHours`           | `6`                     | Quiet hours before [reconsidering parked jobs](architecture.md#the-queue), 1 to 720 or `0` to turn it off                          |
| `swarm.stallTimeoutMin`            | `45`                    | Quiet minutes before a [hung job](architecture.md#jobs-that-hang) is stopped and tried again, `0` for never                        |
| `swarm.review.paused`              | `false`                 | Pause all review loops and hold queued reviews and fixes, even on projects with overrides                                          |
| `swarm.review.enabled`             | `true`                  | The daemon starts [review autopilot](review-autopilot.md) for finished work                                                        |
| `swarm.review.provider`            | `null`                  | Provider for review jobs. `null` inherits the swarm provider.                                                                      |
| `swarm.review.maxRounds`           | `7`                     | Initial review limit (1–20), also configurable per project                                                                         |
| `swarm.review.autoExtend`          | `true`                  | [Give more rounds without asking](review-autopilot.md#automatic-extensions), also configurable per project                         |
| `swarm.review.autoExtendRounds`    | `3`                     | Rounds per extension (1–8), also configurable per project                                                                          |
| `swarm.review.maxTotalRounds`      | `12`                    | Ceiling for unattended reviews (1–20), including the initial rounds, also configurable per project                                 |
| `swarm.review.convergence`         | `converge`              | Use the [daemon release policy](review-convergence.md), or `strict` to retain reviewer verdicts                                    |
| `swarm.review.softLimit`           | `4`                     | Review round that triggers independent triage if blockers remain                                                                   |
| `swarm.review.autoShipWhenTriaged` | `false`                 | Approve the reviewed commit when independent triage recommends shipping with follow-ups                                            |
| `swarm.review.autoCleanUp`         | `true`                  | Once a day per project, queue one job that [cleans up follow-ups](review-convergence.md#who-acts-on-them)                          |
| `swarm.effort`                     | unset                   | Effort for swarm jobs, before the provider's `defaultEffort`                                                                       |
| `swarm.nodeModels`                 | unset                   | Node preferences, an array of `{ nodeId, provider, model, effort }` entries managed under Nodes → Model settings                   |
| `swarm.fallbackEfforts`            | unset                   | Effort by exact fallback target, for example `{"claude:opus":"max"}`                                                               |

A clean-up that nobody asked for needs a person's approval to change [agent instructions,
pipelines, hooks, ownership or what the checks run](merge-queue.md#work-that-vespiary-started-by-itself).

### providers

Each provider has a block. The `<id>` rows apply to every provider:

| Key                                  | Default                  | Meaning                                                                                                             |
| ------------------------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `providers.<id>.preferredModels`     | `[]`                     | Ordered model names. The first is the provider's [default model](providers.md#a-providers-own-default)              |
| `providers.<id>.enabled`             | `true` except Perplexity | `false` refuses jobs and the orchestrator role for this provider                                                    |
| `providers.<id>.extraArgs`           | `[]`                     | Arguments added to every run                                                                                        |
| `providers.<id>.env`                 | `{}`                     | Non-secret environment variables for every run (keys go in accounts)                                                |
| `providers.claude.command`           | `claude`                 | Claude Code binary                                                                                                  |
| `providers.claude.permissionMode`    | `auto`                   | `--permission-mode` for read-write jobs: `auto`, `default`, `acceptEdits`, `plan`, `dontAsk` or `bypassPermissions` |
| `providers.claude.defaultEffort`     | `null`                   | `low`, `medium`, `high`, `xhigh` or `max` for [runs that name none](providers.md#a-providers-own-default)           |
| `providers.codex.command`            | `codex`                  | Codex binary                                                                                                        |
| `providers.codex.sandbox`            | `workspace-write`        | `--sandbox` for read-write jobs: `read-only`, `workspace-write` or `danger-full-access`                             |
| `providers.codex.networkAccess`      | `true`                   | Network inside the `workspace-write` sandbox (installs, tests that fetch). Must be on with an agent user            |
| `providers.codex.defaultEffort`      | `null`                   | `low`, `medium` or `high` for [runs that name none](providers.md#a-providers-own-default)                           |
| `providers.opencode.command`         | `opencode`               | OpenCode binary                                                                                                     |
| `providers.grok.command`             | `grok`                   | xAI's Grok CLI binary                                                                                               |
| `providers.grok.via`                 | `auto`                   | `cli` (the Grok CLI), `opencode` (OpenCode with `xai/<model>`) or `auto` (the CLI when installed)                   |
| `providers.grok.allowRules`          | `[]`                     | Additional Grok Build command rules such as `Bash(cargo test)`, including for read-only jobs                        |
| `providers.grok.model`               | `null`                   | Grok model                                                                                                          |
| `providers.copilot.command`          | `copilot`                | GitHub Copilot CLI binary                                                                                           |
| `providers.copilot.model`            | `null`                   | Copilot model, such as `gpt-5.3-codex`; Copilot's default without one ([providers.md](providers.md#github-copilot)) |
| `providers.perplexity.enabled`       | `false`                  | Enable Perplexity jobs and roles after [setting up an API key](providers-perplexity.md)                             |
| `providers.perplexity.model`         | `sonar-pro`              | Perplexity model, run through OpenCode ([providers.md](providers.md#perplexity))                                    |
| `providers.ollama.command`           | `ollama`                 | Ollama binary, for detection ([providers.md](providers.md#local-models-ollama-and-mlx))                             |
| `providers.ollama.url`               | `http://127.0.0.1:11434` | Origin of the Ollama server on each node                                                                            |
| `providers.ollama.model`             | `null`                   | Ollama model, such as `qwen3-coder:30b`; a run without one is refused                                               |
| `providers.ollama.maxConcurrentJobs` | `1`                      | Ollama jobs each node runs at once (one GPU serves one well)                                                        |
| `providers.ollama.serverUser`        | unset                    | Who else may run the server on this machine, or `*` ([whose server is used](providers.md#whose-server-is-used))     |
| `providers.mlx.command`              | `mlx_lm.server`          | mlx-lm's server binary, for detection                                                                               |
| `providers.mlx.url`                  | `http://127.0.0.1:8080`  | Origin of `mlx_lm.server` on each node                                                                              |
| `providers.mlx.model`                | `null`                   | MLX model, a Hugging Face repo such as `mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit`                            |
| `providers.mlx.maxConcurrentJobs`    | `1`                      | MLX jobs each node runs at once                                                                                     |
| `providers.mlx.serverUser`           | unset                    | As `providers.ollama.serverUser`, for `mlx_lm.server`                                                               |

### messaging

| Key                                       | Default                                                                         | Meaning                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `messaging.channels`                      | `[]`                                                                            | Chat channels, below                                                                     |
| `messaging.progress.level`                | `attention`                                                                     | Chat preset, also accepts `quiet`, `normal` or `verbose`                                 |
| `messaging.progress.dailyBrief`           | `11:00`                                                                         | Daily time in `instance.timezone`. Set `null` to turn off the overview                   |
| `messaging.notifications.defaults`        | preset                                                                          | [Delivery frequency by category](messaging.md#what-vespiary-sends)                       |
| `messaging.notifications.channels`        | none                                                                            | Channel id, then `dm` or `group`, then category                                          |
| `messaging.notifications.quietStart`      | `00:00`                                                                         | First quiet minute in `instance.timezone`                                                |
| `messaging.notifications.quietEnd`        | `00:00`                                                                         | First audible minute. Equal times disable quiet hours                                    |
| `messaging.notifications.reminderMinutes` | `0` (off)                                                                       | Minutes before repeating a pending decision (1–43200). `0` is off.                       |
| `messaging.approvals.timeoutSec`          | `600`                                                                           | An approval nobody answers expires, which counts as no                                   |
| `messaging.approvals.inDm`                | `true`                                                                          | Accept approval answers in direct messages, where approvals arrive                       |
| `messaging.approvals.inDmKinds`           | all                                                                             | [Kinds](messaging.md#what-a-private-chat-may-approve) a direct message may approve       |
| `messaging.approvals.reactions`           | `true`                                                                          | Accept a thumbs-up or thumbs-down reaction on the approval message                       |
| `messaging.attachments.maxBytes`          | `15728640`                                                                      | Largest file accepted from chat (15 MiB)                                                 |
| `messaging.attachments.types`             | `pdf, png, jpg, webp, txt, md, csv, json, docx, xlsx, ogg, opus, mp3, m4a, wav` | Accepted file types, checked by content, not by name                                     |
| `messaging.voice.transcriber`             | `none`                                                                          | `none`, `openai` (any OpenAI-compatible `/audio/transcriptions`) or `whisperCpp` (local) |
| `messaging.voice.openai.model`            | `whisper-1`                                                                     | Transcription model                                                                      |
| `messaging.voice.openai.baseUrl`          | `null`                                                                          | Another OpenAI-compatible endpoint; `null` is OpenAI. A new one needs `apiKey` again     |
| `messaging.voice.openai.apiKey`           | `null`                                                                          | Secret                                                                                   |
| `messaging.voice.whisperCpp.binary`       | `whisper-cli`                                                                   | whisper.cpp binary                                                                       |
| `messaging.voice.whisperCpp.model`        | `null`                                                                          | whisper.cpp model file                                                                   |
| `messaging.rateLimit.perHour`             | `30`                                                                            | Messages per hour sent through a channel                                                 |
| `messaging.web.enabled`                   | `true`                                                                          | The dashboard's own chat                                                                 |
| `messaging.web.retentionDays`             | `90`                                                                            | Days the dashboard chat keeps messages and files                                         |

`messaging.approvals.timeoutSec` holds [on satellites](cluster.md#rules-from-the-primary) too.

Under `attention`, the daily overview also needs a `brief` rule; see
[notification settings](messaging.md#notification-settings).
When the overview is off, other daily items go out at 11:00. When decision reminders are on,
attention mode doubles the gap between them after each reminder, up to 24 hours. A starting gap
longer than 24 hours stays fixed.

The rate limit counts progress and other messages separately. Extra messages wait for a free slot;
immediate alerts and approvals are exempt from the hourly limit.

A channel looks like this. [messaging.md](messaging.md) has the setup for each platform and the
[channel options](messaging.md#channel-options).

```yaml
- id: telegram # lower-case; the CLI uses the platform name by default
  platform: telegram # whatsapp, telegram, discord or slack
  enabled: true
  label: Team
  group: "-1001234567890" # the group or channel for commands and mentions
  groupMessages: [] # private by default. Choose from approvals, progress, alerts, brief
  progress: true # send job progress through this channel
  commands: true # answer /commands
  dm: true # read direct messages from known people, and send them
  secrets: { botToken: secret:s_... } # telegram, discord: botToken; slack: botToken and appToken
  options: {} # issueBase; apiRoot (telegram); phone (whatsapp)
```

Everyone in the group will see the [summaries](messaging.md#what-vespiary-sends) selected in
`groupMessages`, even without project access. For example, `[alerts, brief]` shares alerts and
the daily brief on this channel.

### dashboard

| Key                                 | Default    | Meaning                                                                                                  |
| ----------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------- |
| `dashboard.rpId`                    | `null`     | WebAuthn relying party id: the dashboard's host name or a parent domain. `null` uses the request's host. |
| `dashboard.rpName`                  | `Vespiary` | The name passkey prompts show                                                                            |
| `dashboard.origins`                 | `[]`       | Origins the dashboard is served from, like `https://vespiary.example.com`                                |
| `dashboard.paneStreamsPerPrincipal` | `3`        | Maximum live consoles per person, API token or local socket principal                                    |
| `dashboard.paneStreamsTotal`        | `20`       | Maximum live consoles on this server                                                                     |
| `dashboard.sessionTtlHours`         | `168`      | A session ends after this long without use, and 30 days after its passkey was last used at the latest    |
| `dashboard.confirmationMinutes`     | `10`       | Minutes one passkey confirmation covers [sensitive actions](security.md#sensitive-actions), 1 to 60      |

With `dashboard.origins` empty, only the request's own origin is allowed, and only from loopback.
Passkeys then also need that origin to be on Vespiary's own port, so a tunnel or local proxy on
another port has to be listed.
Behind a reverse proxy, a Kubernetes ingress or Docker's port mapping, connections don't come from
loopback, so set `dashboard.origins`. The Helm chart and the Compose files set it for you. Passkeys
need HTTPS or `localhost` ([dashboard.md](dashboard.md#reaching-it)).

### executor

| Key                          | Default                          | Meaning                                                                                                                                       |
| ---------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `executor.launcher`          | `auto`                           | `systemd` (a transient user unit per job, with cgroup accounting), `detached` (a process group) or `auto` (systemd if a user manager answers) |
| `executor.limits.memoryMax`  | `null`                           | Optional hard ceiling per job in MiB (`M`) or GiB (`G`)                                                                                       |
| `executor.limits.tasksMax`   | `2048`                           | Maximum tasks per job, including threads                                                                                                      |
| `executor.limits.cpuCores`   | unset                            | Default cores per job on this node. Falls back to its CPU time cap.                                                                           |
| `executor.limits.cpuQuota`   | `null`                           | Per-job ceiling, such as `150%` for 1.5 cores. The dashboard uses cores.                                                                      |
| `executor.gitUser.name`      | `Vespiary`                       | When no [git profile](cli.md#git) applies: author of a job's leftovers and, if signing (not on satellites), committer of all its commits      |
| `executor.gitUser.email`     | `null`                           | Its email; `null` uses `vespiary@localhost`, which no forge verifies: set a verified one when signing is on                                   |
| `executor.signing.enabled`   | `false`                          | Sign a job's commits; set up signing first ([bare-metal.md](deployment/bare-metal.md#commit-signing))                                         |
| `executor.signing.socket`    | `/run/vespiary-signer/sign.sock` | The signer's unix socket. Jobs never see the key.                                                                                             |
| `executor.signing.publicKey` | `null`                           | The signer's public key, printed by `vespiary signer setup`; required when signing is on                                                      |

See [Job capacity](capacity.md) for admission, memory pressure handling and systemd setup.

#### Full Git clones

By default (`providerOverrides.clone` set to `blobless` or omitted), the daemon downloads the file
versions it expects each job to need. If jobs replay or merge other branches, set `clone` to `full`
for that Git project. Include any existing overrides in the command, which replaces them all.

```sh
vespiary projects set demo providerOverrides '{"clone":"full"}'
```

On each node the next job downloads the history of all branches on the host, including intermediate
file versions. Allow time, bandwidth and disk space for a full download on each node. The daemon
fills in an existing clone in place, preserving worktrees and local branches. If the download fails,
retry the job. Later fetches keep the clone full. Removing the override or setting it to `blobless`
affects new clones and leaves full clones intact.

Only the daemon uses the Git login. Git LFS downloads still cover the files needed for checkout.
This setting has no effect on a `path` project or a file remote.

### gitPolicy

See [Git policy](git.md) for project overrides and current limitations.

The project override `providerOverrides.ci` accepts `observe` and `notify` (both default on) and
`workflows` (an empty list means all). `providerOverrides.ciRepair` with `enabled` (default off, owners
only) lets Vespiary repair red steps by itself. See [Observe GitHub CI](ci-observe.md).

- `gitPolicy.delivery` defaults to branch only. `gitPolicy.rules` run in order before
  `gitPolicy.fallback`. Configure `gitPolicy.pullRequest.base`, `gitPolicy.pullRequest.draft`,
  `gitPolicy.pullRequest.template`, `gitPolicy.pullRequest.labels`, `gitPolicy.pullRequest.reviewers`,
  `gitPolicy.pullRequest.assignees` and `gitPolicy.pullRequest.requiredReviewers`.
- `gitPolicy.deleteMerged` defaults on. `gitPolicy.retentionDays` defaults to 2 days after the
  work landed, or after cleanup first found it if the merge queue did not land it (0 keeps every
  branch). See [branch cleanup](git.md#cleanup).
- `gitPolicy.ownershipMaxAgeMinutes` controls observation receipts. Gaps do not block cleanup.
- `gitPolicy.landing.baseBranches` adds protected names. Stored landing preferences include
  `gitPolicy.landing.mergeMethod`, `gitPolicy.landing.message`, `gitPolicy.landing.approvalMode`,
  `gitPolicy.landing.approvalHours`, `gitPolicy.landing.requireSignature`, `gitPolicy.landing.checks`,
  `gitPolicy.landing.requeueOnMovedBase`, `gitPolicy.landing.maxRetries` and `gitPolicy.pullRequest.autoMerge`.
- `gitPolicy.prePush`, `gitPolicy.preMerge` and `gitPolicy.postMerge` default to empty lists.
  Pre-push hooks require Bubblewrap with user namespaces. Each gets an empty home and scratch
  directory and no network. `gitPolicy.hookNetwork` (`none`, `allowlist` or `all`, default `none`)
  and `gitPolicy.hookHosts` set [what they reach](git.md#network-for-hooks); a command's own
  `network` wins over it.
  `gitPolicy.repoPrePush` defaults off. Pre-push hooks hold
  [on satellites](cluster.md#rules-from-the-primary) too. Landing hooks are inactive.

See [issue settings](issues.md#issue-writes) for per-project forge writes and lifecycle updates.

### mergeQueue

The [merge queue](merge-queue.md) is off by default. Override defaults with
`providerOverrides.mergeQueue` on a Git project. Configured `mergeQueue.baseBranches`
remain protected from executor pushes. The queue lands one candidate or batch at a time per
base.
Set `mergeQueue.preparationConcurrency` from 1 to 16 (default 2) to control how many
candidates can prepare together. Leave `mergeQueue.speculativeGroupSize` at 1.

- A change of its checks, merge method, signature or approval settings
  [starts unsettled work over](merge-queue.md#change-the-settings).
- `mergeQueue.approvalMode` accepts `per-entry` (default), `standing` for a window of
  `approvalHours` (1–168, default 1), or `automatic` until revoked. Only an owner’s passkey
  confirmation can activate a grant per project branch. A configuration change alone cannot do it.
- `mergeQueue.requiredChecks` lists up to 100 exact GitHub check or status names.
  Set `[]` for no additional checks. Standing and automatic grants always require named
  checks from classic protection or GitHub rulesets.
  See [standing approvals](merge-queue.md#standing-approvals).
- Enrollment and authorization include `mergeQueue.enabled`, `mergeQueue.queueReviewedWork`,
  `mergeQueue.approvalMode`, `mergeQueue.approvalHours` and `mergeQueue.requireSignature`.
- Integration and checks include `mergeQueue.mergeMethod`, `mergeQueue.speculativeGroupSize`,
  `mergeQueue.checks`, `mergeQueue.allowBaselineFailures`, `mergeQueue.waitForRequiredCI`
  and `mergeQueue.pauseOnRedBase`. The checks hold
  [on satellites](cluster.md#rules-from-the-primary) too.
- `mergeQueue.checkReaders` optionally pairs an exact `command` argument array with a `reader`
  (`node` or `junit`) for [test comparisons](merge-queue.md#compare-individual-tests). It adds
  no commands to either check list. Upgrade all nodes before configuring it.
- `mergeQueue.firstFixModel` selects a `provider:model` for the first failed job check.
  Set it under **Merge queue → Checks** for a project or as the instance default.
  From the CLI, use
  `vespiary merge-queue settings --project ID '{"firstFixModel":"provider:model"}'`.
  Omit `--project ID` to set the instance default.
  An empty string uses the job's model, even when the instance names another one.
  Upgrade all nodes before configuring it.
  See [completion checks](review-convergence.md#completion-checks-and-moving-bases).
- `mergeQueue.jobChecks` (not set by default) is a [shorter list of
  checks](merge-queue.md#run-fewer-checks-in-jobs) for jobs, for example `npm run test:changed` where
  `mergeQueue.checks` has `npm test`. Only jobs whose work can land through the queue alone run it.
  Without it, jobs run `mergeQueue.checks`.
- A project's `providerOverrides.checkSteps` (not set by default) says
  [when each check is needed](merge-queue.md#say-when-each-check-is-needed). There is
  no instance default.
- Batches use `mergeQueue.batchSize` (1 to 16, default 1, which turns them off) and
  `mergeQueue.batchWaitSeconds` (0 to 3600, default 60).
- Repair of failed checks uses `mergeQueue.gateRepairAttempts` (0 to 5, default 0, which
  turns it off; a new installation starts with 2). It always needs a separate review of the repaired
  commit.
- Recovery includes `mergeQueue.requeueOnMovedBase`, `mergeQueue.maxRetries` and
  `mergeQueue.queueFixOnFailure`, which starts at most `mergeQueue.maxRepairAttempts` fix jobs for
  the same work, and no more than two when a check failed it. A target that moved allows five
  rebuilds for each retry of `maxRetries`.
  Conflicts that repair cannot resolve get a fix job unless `mergeQueue.parkStoppedConflicts`
  is on. Set `mergeQueue.staleDays` to retire approvals after
  1 to 3650 days (default 30).
- Cleanup includes `mergeQueue.failedRetentionHours` (0 to 8760, default 72), after which failed
  entries retire (0 keeps them), and `mergeQueue.historyDays` (1 to 3650, default 30), after which
  finished entries leave the queue record.
- Conflict repair includes `mergeQueue.conflicts` (on by default), `mergeQueue.repairModels`
  (cheap defaults when empty), `mergeQueue.localRepairModel` (off; a local model that tries
  first, see [repairs](merge-queue.md)), `mergeQueue.maxRepairAttempts` (default 4) and
  `mergeQueue.requireLightweightReview` (on by default). `mergeQueue.autoLandAfterRepair`
  (on by default) lets either grant land a verified repair; turn it off to decide on
  each repaired candidate. `mergeQueue.regenerate` lists commands that rebuild conflicted
  generated files. Repair sends the conflicting hunks to the selected providers and needs at
  least one entry in `mergeQueue.checks`. The review gets the reviewed change and the result of
  every file that [differs or had a conflict](merge-queue.md#what-may-land).

### landing

Who has to approve a landing. A project's own values are in `providerOverrides.rules`, and its own
value of `orchestratorApproves` is set on the project's **Landing approvals** card. Only an owner
loosens the values of all projects. An owner, or whoever manages the project, changes a project's own
values, stricter or looser. Loosening one, or giving a project a value of its own, takes a passkey on
the dashboard ([merge queue](merge-queue.md#authorize-landing)).

| Key                            | Default | Meaning                                                                                                              |
| ------------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------- |
| `landing.minApprovals`         | `1`     | 1–5: how many different people approve a tested commit.                                                              |
| `landing.countOwnApprovals`    | `false` | Whether approvals of people who had a part in the work count too.                                                    |
| `landing.orchestratorApproves` | `false` | Whether reviewed work [lands without a person](merge-queue.md#allow-the-orchestrator-to-approve) once checks passed. |

A new installation starts with `landing.countOwnApprovals` on.

### security

| Key                         | Default | Meaning                                                                                  |
| --------------------------- | ------- | ---------------------------------------------------------------------------------------- |
| `security.gate.enabled`     | `true`  | The confirmation gate for Claude Code ([security.md](security.md#the-confirmation-gate)) |
| `security.gate.extraAsk`    | `[]`    | Extra regular expressions on commands that need a human's approval                       |
| `security.gate.extraDeny`   | `[]`    | Extra regular expressions on commands that are always refused                            |
| `security.gitHostAllowList` | `[]`    | Exact hostnames or CIDRs for on-premises [git host connections](git-hosts.md)            |

The primary's gate settings [hold on its satellites](cluster.md#rules-from-the-primary) too, next to
the satellite's own.

### janitor

| Key                              | Default      | Meaning                                                                                |
| -------------------------------- | ------------ | -------------------------------------------------------------------------------------- |
| `janitor.worktreeIdleHours`      | `[12, 6, 3]` | Hours a finished job's worktree may sit idle, per disk level                           |
| `janitor.logRetentionDays`       | `21`         | Days job logs are kept; at most 7 under pressure and 2 at critical                     |
| `janitor.nodeFilesRetentionDays` | `30`         | Days files fetched from nodes are kept; at most 7 under pressure and 2 at critical     |
| `janitor.eventRetentionDays`     | `30`         | Events older than this are pruned                                                      |
| `janitor.eventMaxRows`           | `200000`     | Most events kept, besides alerts and those holding state; older ones go. At least 1000 |
| `janitor.sampleRetentionDays`    | `7`          | CPU and memory samples older than this are pruned                                      |
| `janitor.auditRetentionDays`     | `365`        | Audit log entries older than this are pruned                                           |
| `janitor.memoryUnusedDays`       | `90`         | Days a shared or project [memory](memories.md#cleanup) may go unused before archiving  |
| `janitor.diskPressurePct`        | `75`         | Disk use, in percent, where the pressure level starts                                  |
| `janitor.diskCriticalPct`        | `90`         | Disk use, in percent, where the critical level starts; must be above `diskPressurePct` |
| `janitor.minFreeGb`              | `5`          | Free space below which a node starts no jobs ([disk space](#disk-space)); `0` for none |
| `janitor.docker.enabled`         | `false`      | Also prune Docker: stopped containers, unused images, build cache                      |
| `janitor.docker.buildCacheMaxGb` | `10`         | Build cache kept, in GB; at most 3 under pressure and none at critical                 |

The fuller the disk, the sooner the janitor cleans up. With the defaults:

| Level    | Idle worktrees removed after | Job logs compressed after | Job logs deleted after | Docker build cache kept (if enabled) |
| -------- | ---------------------------- | ------------------------- | ---------------------- | ------------------------------------ |
| Normal   | 12 hours                     | 8 hours                   | 21 days                | 10 GB                                |
| Pressure | 6 hours                      | 4 hours                   | 7 days                 | 3 GB                                 |
| Critical | 3 hours                      | 2 hours                   | 2 days                 | none                                 |

The worktree hours, the normal log retention and the normal build cache come from settings. The
compression times and the caps under pressure and at critical are fixed.

Results of checks are kept for 90 days, and of those that count towards a step's history the last 24
commits of each branch.
Both numbers are fixed.

#### Disk space

Under pressure, a worktree that has to stay, for example one with uncommitted changes, still gives
up what an install or a build brings back. That needs the worktree to be idle for 2 hours, at
critical for 15 minutes, or for its `worktreeIdleHours` if that is shorter. A folder goes only when
all of this is true:

- Git ignores the folder itself, and neither the index nor `HEAD` has a file in it.
- Its name and what is beside or in it say what made it:

  | Folder                                                                                 | Only with                                                                 |
  | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
  | `node_modules`, `.next`, `.nuxt`, `.svelte-kit`, `.turbo`, `.parcel-cache`, `.angular` | `package.json` beside it                                                  |
  | `.cache`, `coverage`                                                                   | `package.json` beside it (`coverage`: also a Python project file)         |
  | `dist`, `build`                                                                        | A project file beside it, such as `package.json`                          |
  | `target`                                                                               | `Cargo.toml`, `pom.xml` or `build.sbt` beside it, or `CACHEDIR.TAG` in it |
  | `.gradle`                                                                              | A Gradle file beside it                                                   |
  | `.venv`, `venv`                                                                        | `pyvenv.cfg` in it                                                        |
  | `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.tox`                   | Nothing else                                                              |

- Neither the folder nor one inside it is a bare Git repository: a `HEAD` file beside `objects` and
  `refs` folders, or beside a `commondir` file, where a link counts for any of them. Where
  `commondir` or a link points is not looked up, so a build folder that holds only the objects and
  refs of a repository whose `HEAD` is outside it can go.
- Nothing in it is a `.git`, and nothing is mounted in it. `dist`, `build`, `target`, `coverage`
  and `.cache` also hold no `.env*`, `*.db` or `*.sqlite` file.

Every other file stays, ignored or not, and links are never followed. The setup command of the job
runs again on its next attempt. Worktrees stay whole while their job runs or is queued and, on a
node that has the database, while the merge queue holds the job, an approval about it is open or it
waits for one. A satellite cannot tell the last three. A locked worktree stays whole too.

A node starts no jobs while its disk has less free than `janitor.minFreeGb`, or than what is left at
`diskCriticalPct` if that is less (10 % with the defaults). It raises one alert, asks the janitor
for a pass at once, shows **Disk almost full** as what holds it, and goes on by itself once a
quarter more than that is free. A job that ends or fails to start with less than 1 GiB free is
reported as stopped by the full disk. It goes back to the queue without using up an attempt, three
times at most.

It removes worktrees with `git worktree remove`, never with `--force`, so a worktree with
uncommitted changes, or whose commit is on no branch, tag or remote, stays. With an agent user, so
do the worktrees of a project whose repository [is not closed to agents](security.md#agent-user),
and the report says what to change. Named Docker volumes are never pruned.

On the leader and on member nodes, the folder of a job (`jobs/<id>/`: prompt, result, status and
logs) is removed on the next full pass after the job was deleted from the history. The database keeps
a record of each deletion, so a node that was off meanwhile removes the folder when it is back. The
folder of a job that the database merely does not know stays, and only what goes for any finished job
goes: logs after the retention, and idle scratch folders and clean worktrees. Those are jobs newer
than a restored backup, jobs of another database and jobs deleted before Vespiary recorded it. Delete
such a folder yourself when you no longer need it. Satellites, whose store knows none of their jobs,
keep the folders too.

If the database knows none of the jobs with a folder here when Vespiary starts, for example after
`store.url` changed, it raises an alert, and scheduled passes on that node delete no files until
somebody who may clean up answers. Without any job folder, files from the dashboard chat count the
same way. Jobs that were still running are stopped, and their unfinished changes are kept.

- To go back, stop Vespiary and restore the store settings or the database file.
- To keep the database, run `vespiary janitor run --apply` on that node, or choose **Clean up now**
  under Housekeeping on its Nodes page. A dry run first lists what the janitor would remove,
  except the files named below. The old job folders stay. If the database does not know them, files
  queued for a node are deleted soon after, and chat files after another
  `messaging.web.retentionDays`.

A worktree with a submodule checked out stays too, since something in there could be uncommitted,
and Vespiary cannot look without running Git in a folder that the job controls. `vespiary janitor
run` (a dry run) and `janitor report` list each one with its size and the note "kept: a submodule
may have uncommitted changes". When you no longer need it, delete its folder yourself, without running Git in it
([why](security.md#your-own-commands-where-jobs-write)). Vespiary drops a deleted worktree from its
repository before the project's next job.

### runners

[Remote runners](runners.md). Pools themselves (node, size, secret, options) are not settings: add
and change them with `vespiary runners` or under Integrations → Runners on the dashboard.

| Setting                       | Default                            | What it does                                                                                                                                                                                                                                |
| ----------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runners.manifest`            | `/etc/vespiary/runners.json`       | The file `vespiary install runners` writes as root. Without it a node has no runners                                                                                                                                                        |
| `runners.pollSec`             | `10`                               | How often each node reconciles its pools and probes `/healthz`                                                                                                                                                                              |
| `runners.approval.windowMin`  | `1440`                             | Jobs the orchestrator queues while a runner request is open, or this many minutes after one changed, wait for an approval. A heuristic: later jobs are not held ([runners.md](runners.md#jobs-that-follow-a-runners-request-need-approval)) |
| `runners.approval.timeoutSec` | `86400`                            | An unanswered approval of a held job cancels the job after this long                                                                                                                                                                        |
| `runners.codex.enabled`       | `false`                            | Turns on experimental Codex remote-control instances. Off, no Codex pool can be added or started and running ones stop ([runners.md](runners.md#codex-remote-control-experimental))                                                         |
| `runners.codex.manifest`      | `/etc/vespiary/runners-codex.json` | The file `vespiary install runners --kind codex` writes as root. Without it a node has no Codex instances                                                                                                                                   |
| `runners.alerts.downAfterSec` | `180`                              | A pool that should run raises `runner.down` once it is down this long                                                                                                                                                                       |
| `runners.alerts.repeatMin`    | `30`                               | How often `runner.down` repeats while the pool stays down. Codex pools alert once, then on recovery                                                                                                                                         |

### updates

| Key                      | Default       | Meaning                                                                                                                                                                                                                                         |
| ------------------------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `updates.cluster.auto`   | `off`         | Set to `after-primary` to [update satellites](updates.md#cluster-update) once the running primary passes health checks                                                                                                                          |
| `updates.cluster.window` | `00:00-00:00` | Daily UTC start window, end exclusive. Equal endpoints permit all day                                                                                                                                                                           |
| `updates.advisories`     | `true`        | Look up the [security advisories](updates.md#security-advisories) of each node's installed versions. Each node sends its package names, versions and OS release to `api.osv.dev` and reads Node.js's database from GitHub. `false` asks nothing |

Each node reads its own store's settings, so a satellite has its own `updates.advisories`: turn it
off there too (`vespiary config set updates.advisories false` against the satellite).

### cluster

The timings of a satellite's [tunnel](cluster.md#tunnel-settings). The primary and its members
read the first three, from the store they share; a satellite reads the last three from its own,
so set a satellite's on the satellite. A change applies at the next ping, call or connection; a
longer ping interval reaches each satellite when its tunnel next reconnects.

| Key                             | Default | Bounds  | Meaning                                                                       |
| ------------------------------- | ------- | ------- | ----------------------------------------------------------------------------- |
| `cluster.tunnel.pingSec`        | `15`    | 5–20    | Primary: how often it pings each tunnel; one that misses a pong is dropped    |
| `cluster.tunnel.callTimeoutSec` | `15`    | 5–300   | Primary: how long a call to a satellite waits, unless the call sets its own   |
| `cluster.tunnel.graceSec`       | `60`    | 0–600   | Primary: how long a call waits for a dropped tunnel to come back              |
| `cluster.tunnel.silenceSec`     | `45`    | 20–600  | Satellite: reconnect after this long without a ping (at least 3 pings' worth) |
| `cluster.tunnel.retryMinSec`    | `2`     | 1–60    | Satellite: the first wait before reconnecting, doubled after each failure     |
| `cluster.tunnel.retryMaxSec`    | `60`    | 10–3600 | Satellite: the longest wait between reconnects; at least `retryMinSec`        |

The largest frame each way and the calls in flight on a tunnel are fixed: they bound what a peer
may send.

### requests

| Key                        | Default | Meaning                                                                                    |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------ |
| `requests.standingAnswers` | `[]`    | Up to 100 owner-authored question and answer pairs for automatic replies to job questions. |

Open **Settings → Requests → Standing answers** to manage these rules. To set the same list
from the CLI, run:

```sh
vespiary config set requests.standingAnswers '[{"question":"Where are the reports?","answer":"In the reports directory."}]'
```

The first match wins. Matching ignores capitalization, spacing and one trailing question mark.
Rules apply across projects to job questions eligible for a daemon answer. Approvals and
permission, terms or credential requests still go to an owner. Replies are readable by the
requesting job, so keep credentials and project-private information out of standing answers.
The audit log records the settings version and position of the rule that answered a request.
