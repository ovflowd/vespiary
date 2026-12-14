# Configuration

Vespiary has two kinds of configuration:

- the **bootstrap config**, `config.yaml` plus `VESPIARY_*` variables: what a node needs before it can
  open its store (where its data lives, where it listens, which database, which cluster). It is read
  once at start; change it and restart the daemon.
- **settings**: everything else (providers, swarm, chat, dashboard, janitor...). They live in the
  store, are versioned per section, take effect without a restart, and are the same on every node of
  a cluster. The dashboard, the CLI (`vespiary config ...`) and the REST API all edit them.

## Bootstrap config

`vespiary init` writes `$VESPIARY_HOME/config.yaml` (mode 0600). Every key is optional:

```yaml
home: /var/lib/vespiary # data folder; default $XDG_DATA_HOME/vespiary
listen:
  host: 127.0.0.1 # 0.0.0.0 in the container image
  port: 7700
  trustProxy: false # true, or proxy addresses, behind a TLS reverse proxy
socket: run/vespiary.sock # relative paths are under home
logLevel: info # fatal, error, warn, info, debug, trace, silent
store:
  driver: sqlite # sqlite or postgres; inferred from url
  url: null # sqlite: file path (default vespiary.db); postgres: postgres://...
cluster:
  mode: standalone # standalone, member or satellite
  nodeName: node-a # default: the host name
  primaryUrl: null # satellite: https://primary.example.com
  nodeToken: null # satellite: a node token, as env:NAME or file:/path
  labels: [] # job labels this node accepts
  capacity: null # jobs at once on this node; null = swarm.maxConcurrentJobs
executor:
  agentUser: null # run jobs as this user (security.md#agent-user); the system unit sets vespiary-agent
  agentSocket: /run/vespiary-agent/launch.sock # the agent launcher (vespiary-agent.socket)
masterKey:
  file: master.key # or { env: VESPIARY_MASTER_KEY }
seed: {} # below
```

Values that hold secrets (`store.url`, `cluster.nodeToken`) may be `env:NAME` or `file:/path`, so
`config.yaml` itself holds no password.

`member` mode needs a PostgreSQL store, and `satellite` mode needs `primaryUrl` and `nodeToken`;
the daemon refuses to start otherwise. [cluster.md](cluster.md) explains the modes.

### Environment variables

Each one overrides the file. Like the file, they may hold `env:NAME` or `file:/path`.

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
| `VESPIARY_CLUSTER_MODE`    | `cluster.mode`                                                                   |
| `VESPIARY_NODE_NAME`       | `cluster.nodeName`                                                               |
| `VESPIARY_PRIMARY_URL`     | `cluster.primaryUrl`                                                             |
| `VESPIARY_NODE_TOKEN`      | `cluster.nodeToken`                                                              |
| `VESPIARY_NODE_LABELS`     | `cluster.labels`, comma-separated                                                |
| `VESPIARY_NODE_CAPACITY`   | `cluster.capacity`                                                               |
| `VESPIARY_AGENT_USER`      | `executor.agentUser` (empty: jobs run as the daemon's user)                      |
| `VESPIARY_AGENT_SOCKET`    | `executor.agentSocket`                                                           |
| `VESPIARY_MASTER_KEY`      | The master key itself (32 bytes as base64 or hex)                                |
| `VESPIARY_MASTER_KEY_FILE` | `masterKey.file`                                                                 |

The CLI also reads `VESPIARY_URL` and `VESPIARY_TOKEN` to talk to a remote daemon
([cli.md](cli.md#local-and-remote)).

### The master key

The daemon creates `master.key` (32 random bytes, base64, mode 0600) on its first start and logs a
warning to back it up. Every secret in the store is encrypted with it: lose it and the secrets are
gone, though everything else still works and you can enter the secrets again. Every member of a
cluster needs the same key; generate one with `openssl rand -base64 32` and give it to each node
with `VESPIARY_MASTER_KEY` or `VESPIARY_MASTER_KEY_FILE`.

### Seed

`seed:` declares settings, projects, people and accounts in the config file, for GitOps and for
unattended installs. On every start it fills only what is empty: a settings section nobody wrote
yet, a project, person or account (provider and label) that does not exist. Changes made later in
the dashboard or the CLI are never overwritten. `vespiary config import <file> --force` applies a
seed over what exists.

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
    - { name: alice, roles: [owner], identities: { telegram: ["123456789"] }, preferDm: false }
  accounts:
    - { provider: claude, label: team, authKind: api_key, secret: env:ANTHROPIC_API_KEY }
    - { provider: codex, label: me, authKind: cli_login }
```

Secret values in a seed (account secrets, channel secrets, the voice API key) may be `env:NAME` or
`file:/path`. `vespiary config export` prints the current state in this shape, with secret
references instead of values.

## Settings

Change a setting with `vespiary config set <section>.<key> <value>`, the dashboard's Settings page,
or `PATCH /api/v1/settings/<section>`. Every change is validated against the section's schema
(`vespiary config schema` prints it), checked against the section's version so two editors cannot
overwrite each other, audited, and announced as a `settings.changed` event.

Secret fields accept plaintext on input (with the CLI: `-` for stdin, `@file`, or `env:NAME`). The
service stores the value encrypted and keeps only a `secret:<id>` reference in the setting.

### instance

| Key                  | Default    | Meaning                                                                                                                                     |
| -------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `instance.name`      | `vespiary` | Shown in the dashboard, chat messages and the daily brief                                                                                   |
| `instance.publicUrl` | `null`     | The URL people and agents reach this instance at. Used for links in chat, invite links and the MCP URL given to agents.                     |
| `instance.timezone`  | `UTC`      | IANA time zone for the daily brief and times in chat                                                                                        |
| `instance.issueBase` | `null`     | `https` URL that `#123` in chat messages links to, like `https://github.com/org/repo/issues/`; a channel's `options.issueBase` overrides it |

### orchestrator

| Key                                        | Default              | Meaning                                                                              |
| ------------------------------------------ | -------------------- | ------------------------------------------------------------------------------------ |
| `orchestrator.provider`                    | `claude`             | `claude`, `codex`, `opencode`, `grok` or `perplexity` ([providers.md](providers.md)) |
| `orchestrator.model`                       | `null`               | Model id for the provider; `null` uses the CLI's default                             |
| `orchestrator.account`                     | `null`               | Account id to use; `null` picks one like a job does                                  |
| `orchestrator.mode`                        | `tmux`               | `tmux` (long-lived, interactive) or `headless` (one turn per wake)                   |
| `orchestrator.enabled`                     | `true`               | `false` keeps the orchestrator stopped; jobs still run                               |
| `orchestrator.promptAppend`                | `''`                 | Your text, appended to the built-in instructions (house rules, project notes)        |
| `orchestrator.guard.nudgeAfterIdleSec`     | `300`                | Idle this long with work waiting: type a nudge                                       |
| `orchestrator.guard.nudgeCooldownSec`      | `900`                | At most one nudge this often                                                         |
| `orchestrator.guard.restartAfterIdleSec`   | `2100`               | Still idle with work waiting after this: restart it, continuing the session          |
| `orchestrator.guard.restartMinIntervalSec` | `3600`               | At most one restart this often                                                       |
| `orchestrator.guard.heartbeatAfterMin`     | `[30, 60, 120, 240]` | Wake an idle orchestrator with nothing waiting after these many minutes in a row     |

Provider changes take effect on the next restart (`vespiary orchestrator restart`).

The orchestrator stays on the account its session was made with while that account is enabled and
not cooling down after an error: the CLI keeps its conversations in the account's home, so another
account could not continue them. When it has to move, it starts a fresh session with a resume prompt.

Its token usage (role `orchestrator` in `vespiary usage --by role`) is recorded for every headless turn.
In `tmux` mode the interactive CLI prints no usage, so Vespiary reads it from Claude Code's session
transcripts; a tmux orchestrator on another provider is not counted.

### swarm

| Key                       | Default | Meaning                                                                                          |
| ------------------------- | ------- | ------------------------------------------------------------------------------------------------ |
| `swarm.provider`          | `codex` | Default provider for jobs; a job may name another                                                |
| `swarm.model`             | `null`  | Default model for jobs                                                                           |
| `swarm.maxConcurrentJobs` | `3`     | Jobs at once per node; `cluster.capacity` overrides it on one node                               |
| `swarm.maxAttempts`       | `3`     | Tries before a failing job is parked                                                             |
| `swarm.defaultMode`       | `rw`    | `rw` (worktree on a branch) or `ro` (read-only)                                                  |
| `swarm.jobTimeoutMin`     | `240`   | A job running longer is stopped and fails                                                        |
| `swarm.review.enabled`    | `true`  | The orchestrator reviews finished work with a review job                                         |
| `swarm.review.provider`   | `null`  | Provider for review jobs; `null` uses the job's own. A different one catches different mistakes. |
| `swarm.review.maxRounds`  | `5`     | Review rounds before the orchestrator stops and asks a human                                     |

### providers

One block per adapter. Every block has these keys, written here for `<id>`:

| Key                        | Default | Meaning                                                              |
| -------------------------- | ------- | -------------------------------------------------------------------- |
| `providers.<id>.enabled`   | `true`  | `false` refuses jobs and the orchestrator role for this provider     |
| `providers.<id>.extraArgs` | `[]`    | Arguments added to every run                                         |
| `providers.<id>.env`       | `{}`    | Non-secret environment variables for every run (keys go in accounts) |

And their own:

| Key                               | Default           | Meaning                                                                                                                         |
| --------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `providers.claude.command`        | `claude`          | Claude Code binary                                                                                                              |
| `providers.claude.permissionMode` | `auto`            | Claude Code `--permission-mode` for read-write jobs: `auto`, `default`, `acceptEdits`, `plan`, `dontAsk` or `bypassPermissions` |
| `providers.codex.command`         | `codex`           | Codex binary                                                                                                                    |
| `providers.codex.sandbox`         | `workspace-write` | Codex `--sandbox` for read-write jobs: `read-only`, `workspace-write` or `danger-full-access`                                   |
| `providers.codex.networkAccess`   | `true`            | Network inside the `workspace-write` sandbox (installs, tests that fetch)                                                       |
| `providers.opencode.command`      | `opencode`        | OpenCode binary                                                                                                                 |
| `providers.grok.command`          | `grok`            | xAI's Grok CLI binary                                                                                                           |
| `providers.grok.via`              | `auto`            | `cli` (xAI's Grok CLI), `opencode` (OpenCode with `xai/<model>`), or `auto` (the CLI when installed)                            |
| `providers.grok.model`            | `null`            | Grok model                                                                                                                      |
| `providers.perplexity.model`      | `sonar-pro`       | Perplexity model, through OpenCode ([why it matters](providers.md#perplexity))                                                  |

### messaging

| Key                                 | Default                                                                         | Meaning                                                                                                                                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messaging.channels`                | `[]`                                                                            | Chat channels, below                                                                                                                                                                                        |
| `messaging.progress.level`          | `normal`                                                                        | Job progress posted to groups: `quiet`, `normal` or `verbose`                                                                                                                                               |
| `messaging.progress.dailyBrief`     | `11:00`                                                                         | Time (`instance.timezone`) of the daily summary; `null` turns it off                                                                                                                                        |
| `messaging.approvals.timeoutSec`    | `600`                                                                           | An approval nobody answers expires, which means no                                                                                                                                                          |
| `messaging.approvals.inDm`          | `false`                                                                         | Accept approval answers in direct messages, not only in the group                                                                                                                                           |
| `messaging.approvals.reactions`     | `true`                                                                          | Accept 👍 / 👎 on the approval message as an answer                                                                                                                                                         |
| `messaging.attachments.maxBytes`    | `15728640`                                                                      | Largest file accepted from chat (15 MiB)                                                                                                                                                                    |
| `messaging.attachments.types`       | `pdf, png, jpg, webp, txt, md, csv, json, docx, xlsx, ogg, opus, mp3, m4a, wav` | Accepted file types, checked by content, not by name                                                                                                                                                        |
| `messaging.voice.transcriber`       | `none`                                                                          | `none`, `openai` (any OpenAI-compatible `/audio/transcriptions`) or `whisperCpp` (local)                                                                                                                    |
| `messaging.voice.openai.model`      | `whisper-1`                                                                     | Transcription model                                                                                                                                                                                         |
| `messaging.voice.openai.baseUrl`    | `null`                                                                          | Another OpenAI-compatible endpoint; `null` is OpenAI                                                                                                                                                        |
| `messaging.voice.openai.apiKey`     | `null`                                                                          | Secret                                                                                                                                                                                                      |
| `messaging.voice.whisperCpp.binary` | `whisper-cli`                                                                   | whisper.cpp binary                                                                                                                                                                                          |
| `messaging.voice.whisperCpp.model`  | `null`                                                                          | whisper.cpp model file                                                                                                                                                                                      |
| `messaging.rateLimit.perHour`       | `30`                                                                            | Group messages per channel per hour for information and questions, and as many again for progress; the rest wait for a free slot, so a loop cannot flood a group. Alerts and approvals are never held back. |

A channel:

```yaml
- id: telegram # lower-case; the CLI uses the platform name by default
  platform: telegram # whatsapp, telegram, discord or slack
  enabled: true
  label: Team
  group: "-1001234567890" # the group or channel for progress, commands and approvals
  progress: true # post job progress to the group
  commands: true # answer /commands
  dm: true # read direct messages from known people
  secrets: { botToken: secret:s_... } # telegram, discord: botToken; slack: botToken and appToken
  options: {} # platform options, see messaging.md
```

[messaging.md](messaging.md) has the setup for each platform.

### dashboard

| Key                         | Default    | Meaning                                                                                                                                                           |
| --------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dashboard.rpId`            | `null`     | WebAuthn relying party id: the dashboard's host name, or a parent domain of it. `null` uses the host of the request.                                              |
| `dashboard.rpName`          | `Vespiary` | The name passkey prompts show                                                                                                                                     |
| `dashboard.origins`         | `[]`       | Origins the dashboard is served from, such as `https://vespiary.example.com`. Empty allows only the request's own origin, and only for connections from loopback. |
| `dashboard.sessionTtlHours` | `168`      | A session ends after this long without use, and 30 days after sign-in at the latest                                                                               |

Passkeys need HTTPS or `localhost`. Behind a reverse proxy, a Kubernetes ingress or Docker's port
mapping, the connection does not come from loopback, so set `dashboard.origins` (the chart and the
Compose files do it for you). [dashboard.md](dashboard.md#reaching-it) has the options.

### executor

| Key                          | Default                          | Meaning                                                                                                                                                    |
| ---------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `executor.launcher`          | `auto`                           | `systemd` (each job a transient user unit, with cgroup accounting), `detached` (a detached process group), or `auto` (systemd when a user manager answers) |
| `executor.gitUser.name`      | `Vespiary`                       | Author of the commit the executor makes from a job's leftover changes                                                                                      |
| `executor.gitUser.email`     | `null`                           | Its email; `null` uses `vespiary@localhost`                                                                                                                |
| `executor.signing.enabled`   | `false`                          | Sign those commits (`commit.gpgsign`); set up signing first ([bare-metal.md](deployment/bare-metal.md#commit-signing))                                     |
| `executor.signing.socket`    | `/run/vespiary-signer/sign.sock` | The signer's unix socket; git reaches it through a small program the executor writes, so jobs never see the key                                            |
| `executor.signing.publicKey` | `null`                           | The signer's public key (`ssh-ed25519 ...`, printed by `vespiary signer setup`); required when signing is on                                               |

### security

| Key                       | Default | Meaning                                                                                  |
| ------------------------- | ------- | ---------------------------------------------------------------------------------------- |
| `security.gate.enabled`   | `true`  | The confirmation gate for Claude Code ([security.md](security.md#the-confirmation-gate)) |
| `security.gate.extraAsk`  | `[]`    | Extra regular expressions on commands that need a human's approval                       |
| `security.gate.extraDeny` | `[]`    | Extra regular expressions on commands that are always refused                            |

### janitor

| Key                              | Default      | Meaning                                                                                                                                      |
| -------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `janitor.worktreeIdleHours`      | `[12, 6, 3]` | Remove a finished job's worktree after it has been idle this long, at normal, pressure and critical disk levels                              |
| `janitor.logRetentionDays`       | `21`         | Job logs are compressed after 8 hours (4 under pressure, 2 critical) and deleted after this many days (at most 7 under pressure, 2 critical) |
| `janitor.eventRetentionDays`     | `30`         | Events older than this are pruned                                                                                                            |
| `janitor.sampleRetentionDays`    | `7`          | CPU and memory samples older than this are pruned                                                                                            |
| `janitor.auditRetentionDays`     | `365`        | Audit log entries older than this are pruned                                                                                                 |
| `janitor.diskPressurePct`        | `75`         | Disk use (percent) at which the janitor switches to its pressure level                                                                       |
| `janitor.diskCriticalPct`        | `90`         | Disk use (percent) at which it switches to its critical level; must be above `diskPressurePct`                                               |
| `janitor.docker.enabled`         | `false`      | Also prune Docker: stopped containers, unused images, build cache                                                                            |
| `janitor.docker.buildCacheMaxGb` | `10`         | Build cache kept                                                                                                                             |

The janitor removes worktrees with `git worktree remove`, never with `--force`: a worktree with
uncommitted changes, or whose commit is on no branch, tag or remote, stays. Named Docker volumes are
never pruned.
