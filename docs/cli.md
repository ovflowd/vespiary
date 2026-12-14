# CLI

`vespiary` runs the daemon, sets up a node and controls a running one. Anything you can change in
the dashboard you can change here. `vespiary <group> --help` is the full reference for each group;
this page is the map.

## Local and remote

On the machine that runs the daemon, the CLI talks to it over the unix socket
(`$VESPIARY_HOME/run/vespiary.sock`). Whoever can open the socket is the admin, so there is no login.
Point it elsewhere with `--home` or `--socket` (or `VESPIARY_HOME`, `VESPIARY_SOCKET`).

From anywhere else, give it a URL and a token:

```sh
vespiary tokens create --role admin --label laptop --ttl 30d     # on the server; shown once
# save the token it prints in ~/.config/vespiary-token (mode 0600) on this machine, then:
export VESPIARY_URL=https://vespiary.example.com
export VESPIARY_TOKEN="$(cat ~/.config/vespiary-token)"
vespiary status
```

`--url` and `--token` work on every command that talks to a daemon. `--token` takes a secret like
any other flag (below); `VESPIARY_TOKEN` holds the token itself. An `observer` token can read; an
`admin` token can do everything.

## Conventions

- `--json` on every command that prints something gives stable JSON, for scripts and `jq`.
- `-y, --yes` skips the confirmation of destructive commands (`queue clear`, `accounts rm`...).
  Without a terminal, they refuse unless `--yes` is given.
- A secret is never typed on the command line. Every flag that takes one accepts `-` (stdin, or a
  hidden prompt on a terminal), `@/path/to/file`, `env:NAME` or `file:/path`. A literal value works,
  with a warning: it ends up in your shell history and in `ps`.
- Output has colors only on a terminal.
- Durations are `30s`, `10m`, `24h` or `7d`. A time is Unix milliseconds, an ISO date, or a
  duration back from now (`--since 7d`).

## Commands

| Command                                                                                                                                                                                             | What it does                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vespiary init`                                                                                                                                                                                     | Sets this node up, or adds what is missing: config, master key, store, settings, projects, people, accounts, chat channels, agent CLIs, a service. Safe to run again.                                                                                                                                                                          |
| `vespiary daemon`                                                                                                                                                                                   | Runs the daemon in the foreground; a second one on the same home fails with "already running for <home> (pid N)"                                                                                                                                                                                                                               |
| `vespiary status`                                                                                                                                                                                   | Node, leader, orchestrator, queue counts, today's usage                                                                                                                                                                                                                                                                                        |
| `vespiary doctor`                                                                                                                                                                                   | Checks Node, git, tmux, the config, the store, the daemon, the agent CLIs and their logins (a missing orchestrator, swarm or reviewer agent fails), the executor (an executor that leases no jobs fails, with the reason), the orchestrator, chat channels, accounts, passkey origins, file permissions and disk space; exits 1 on any failure |
| `vespiary setup-code`                                                                                                                                                                               | A fresh one-time code for registering the first passkey                                                                                                                                                                                                                                                                                        |
| `vespiary version`                                                                                                                                                                                  | The version                                                                                                                                                                                                                                                                                                                                    |
| `vespiary events [--since <id>] [--type job.] [--limit <n>] [--recent]`                                                                                                                             | Follows live events, or prints the newest with `--recent`                                                                                                                                                                                                                                                                                      |
| `vespiary config get\|set\|unset\|add\|remove\|reset\|edit\|export\|import\|schema`                                                                                                                 | Settings ([configuration.md](configuration.md))                                                                                                                                                                                                                                                                                                |
| `vespiary orchestrator status\|start\|stop\|restart\|nudge\|pane\|attach\|use\|enable\|disable\|prompt`                                                                                             | The orchestrator agent                                                                                                                                                                                                                                                                                                                         |
| `vespiary swarm show\|use\|max-jobs\|attempts\|timeout\|mode\|review`                                                                                                                               | Defaults for jobs                                                                                                                                                                                                                                                                                                                              |
| `vespiary queue ls\|add\|show\|cancel\|park\|resume\|retry\|move\|prio\|clear`                                                                                                                      | The queue                                                                                                                                                                                                                                                                                                                                      |
| `vespiary jobs ls\|show\|logs\|result\|usage\|samples`                                                                                                                                              | Jobs in every state                                                                                                                                                                                                                                                                                                                            |
| `vespiary requests ls\|show\|reply\|close\|add`                                                                                                                                                     | Requests to the orchestrator                                                                                                                                                                                                                                                                                                                   |
| `vespiary approvals ls\|show\|approve\|deny\|cancel`                                                                                                                                                | Approvals                                                                                                                                                                                                                                                                                                                                      |
| `vespiary board show\|set`                                                                                                                                                                          | The orchestrator's status board                                                                                                                                                                                                                                                                                                                |
| `vespiary accounts ls\|add\|login\|update\|enable\|disable\|rm\|test`                                                                                                                               | Provider credentials                                                                                                                                                                                                                                                                                                                           |
| `vespiary projects ls\|show\|add\|set\|rm`                                                                                                                                                          | Repositories and folders                                                                                                                                                                                                                                                                                                                       |
| `vespiary people ls\|show\|add\|set\|link\|unlink\|link-code\|rm`                                                                                                                                   | People, roles, chat identities                                                                                                                                                                                                                                                                                                                 |
| `vespiary messaging ls\|show\|add\|rm\|enable\|disable\|set\|use-group\|status\|test\|notify\|platforms\|pair\|qr\|groups\|members\|connect\|disconnect\|logout\|brief\|progress\|approvals\|voice` | Chat channels                                                                                                                                                                                                                                                                                                                                  |
| `vespiary nodes ls\|show\|samples\|drain\|undrain\|rm`                                                                                                                                              | Cluster nodes                                                                                                                                                                                                                                                                                                                                  |
| `vespiary tokens ls\|create\|revoke`                                                                                                                                                                | API tokens                                                                                                                                                                                                                                                                                                                                     |
| `vespiary auth passkeys\|revoke\|invite\|invites\|uninvite\|sessions\|logout\|logout-all`                                                                                                           | Dashboard access                                                                                                                                                                                                                                                                                                                               |
| `vespiary secrets ls\|add\|rotate\|rm`                                                                                                                                                              | Encrypted secrets                                                                                                                                                                                                                                                                                                                              |
| `vespiary usage [--by provider\|account\|model\|job\|day\|node\|role] [--since 7d]`                                                                                                                 | Tokens and cost                                                                                                                                                                                                                                                                                                                                |
| `vespiary audit [--limit] [--action] [--actor]`                                                                                                                                                     | The audit log                                                                                                                                                                                                                                                                                                                                  |
| `vespiary executor`                                                                                                                                                                                 | This node's executor: capacity, running jobs                                                                                                                                                                                                                                                                                                   |
| `vespiary metrics [--prometheus]`                                                                                                                                                                   | Host load, running jobs' CPU, memory and disk, token usage; `--prometheus` prints the scrape text                                                                                                                                                                                                                                              |
| `vespiary providers ls\|show [--refresh]`                                                                                                                                                           | Agent CLIs on this node: installed, logged in, which roles each can take                                                                                                                                                                                                                                                                       |
| `vespiary security rules\|check\|log`                                                                                                                                                               | The command gate: its rules, a dry run (`vespiary security check git push --force`), recent decisions                                                                                                                                                                                                                                          |
| `vespiary signer status\|setup`                                                                                                                                                                     | The optional commit signer ([security.md](security.md#commit-signing))                                                                                                                                                                                                                                                                         |
| `vespiary janitor report\|run [--apply] [--full]`                                                                                                                                                   | Disk cleanup: the last pass, or a pass now (a dry run unless `--apply`)                                                                                                                                                                                                                                                                        |
| `vespiary mcp tools [--role <role>]`                                                                                                                                                                | The MCP tools a token role can call                                                                                                                                                                                                                                                                                                            |
| `vespiary install agents\|service\|completion`                                                                                                                                                      | Agent CLIs, a systemd unit, shell completion                                                                                                                                                                                                                                                                                                   |
| `vespiary gate`, `exec-wrapper`, `sign`, `signer serve`                                                                                                                                             | Internal: the gate hook, the job launcher, the commit signer                                                                                                                                                                                                                                                                                   |

## The dashboard, in commands

| Dashboard                                                               | CLI                                                                                                                                       |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Setup wizard                                                            | `vespiary init`, then `vespiary setup-code`; the wizard's provider step is `vespiary orchestrator use` and `vespiary swarm use\|max-jobs` |
| Overview                                                                | `vespiary status`, `vespiary nodes ls`, `vespiary events`                                                                                 |
| Queue: enqueue, reorder, priority, cancel, park, resume, retry, clear   | `vespiary queue add\|move\|prio\|cancel\|park\|resume\|retry\|clear`                                                                      |
| Job: live log, result, usage, resource samples                          | `vespiary jobs logs <id> -f`, `vespiary jobs result\|usage\|samples <id>`                                                                 |
| Orchestrator: state, board, provider, nudge, start, stop, restart, pane | `vespiary orchestrator status\|use\|nudge\|start\|stop\|restart\|pane`, `vespiary board show\|set`                                        |
| Requests: new, reply, close                                             | `vespiary requests add\|reply\|close`                                                                                                     |
| Approvals                                                               | `vespiary approvals ls\|approve\|deny\|cancel`                                                                                            |
| Usage                                                                   | `vespiary usage --by model --since 7d`                                                                                                    |
| Nodes: drain, remove, resource samples                                  | `vespiary nodes drain\|undrain\|rm\|samples <id>`                                                                                         |
| Accounts: add, edit, test, remove, login command                        | `vespiary accounts add\|update\|test\|rm\|login`                                                                                          |
| Providers                                                               | `vespiary providers`                                                                                                                      |
| Messaging: channels, WhatsApp QR, test, group, connect, log out         | `vespiary messaging add\|set\|pair\|qr\|test\|groups\|use-group\|connect\|disconnect\|logout\|rm`                                         |
| People and link codes                                                   | `vespiary people add\|set\|link\|unlink\|link-code\|rm`                                                                                   |
| Projects                                                                | `vespiary projects add\|set\|rm`                                                                                                          |
| Settings                                                                | `vespiary config set\|edit\|reset`, or the group commands above                                                                           |
| Security: passkeys, invites, sessions, tokens, gate log, audit          | `vespiary auth ...`, `vespiary tokens ...`, `vespiary security log`, `vespiary audit`                                                     |

Only the passkey ceremonies themselves (registering a passkey, signing in and out) need a browser; the CLI
authenticates through the unix socket or a token instead. `src/cli/__tests__/parity.test.mjs`
checks that every other route the dashboard calls has a command.

## Examples

```sh
# Unattended setup of a fresh node
vespiary init --non-interactive \
  --orchestrator claude --swarm codex --max-jobs 4 \
  --project web=https://github.com/me/web.git@main \
  --owner alice --account claude:oauth=env:CLAUDE_CODE_OAUTH_TOKEN --account codex=env:OPENAI_API_KEY \
  --telegram-token env:TELEGRAM_BOT_TOKEN --group telegram=-1001234567890 \
  --install-agents claude,codex --service systemd-user

# Queue work
vespiary queue add -p web --priority 10 @task.md
vespiary queue move j_01... top
vespiary jobs logs j_01... -f

# Settings
vespiary config set swarm.maxConcurrentJobs 6
vespiary config add dashboard.origins https://vespiary.example.com
vespiary config get messaging.approvals --json
vespiary config edit orchestrator           # YAML in $EDITOR, applied with version checks

# Chat
vespiary messaging add whatsapp
vespiary messaging pair whatsapp            # QR in the terminal until it links
vespiary messaging groups whatsapp
vespiary messaging use-group whatsapp 1203630...@g.us
vespiary people add bob --role approver --identity whatsapp:15555550101
```

## `vespiary init`

`init` is the bootstrap. It writes `config.yaml` and the master key, migrates the store, seeds
settings, projects, people, accounts and chat channels from its flags, can install agent CLIs and a
systemd unit, and prints the dashboard URL. When a daemon is running, or `--service` just started
one, it also prints a setup code; otherwise run `vespiary setup-code` once the daemon is up. Run it
again to add what is missing. Settings, projects, people, accounts and channels that already exist
stay as they are unless you pass `--force`. It never deletes anything.

`--config <file>` takes a YAML file in the bootstrap config shape (`home`, `listen`, `socket`,
`logLevel`, `store`, `cluster`, `executor`, `masterKey`, `seed`; see
[configuration.md](configuration.md#bootstrap-config)) plus an optional `init:` mapping that is used
once and not written to `config.yaml`:

```yaml
init:
  nonInteractive: true
  installAgents: [claude, codex]
  service: systemd-user # systemd-user, systemd-system or none
  owner: { name: alice, identities: { telegram: ["123456789"] } }
seed:
  settings:
    swarm: { provider: codex, maxConcurrentJobs: 4 }
  projects:
    - { name: web, sourceKind: git, source: "https://github.com/me/web.git" }
```

`--account <provider[:kind]=source>` takes `key` (the default), `oauth` or `login` (the CLI's own
login on this machine, no source). `--join <url> --token <t>` sets the node up as a satellite of a
primary ([cluster.md](cluster.md)).

On a terminal, `init` asks only what its flags and the init file leave open. An explicit answer
counts, even a negative one: `--service none`, `--install-agents none` (or `installAgents: []` in
the init file) and `--public-url ''` skip their questions.

## Services and completion

`vespiary install service` writes a systemd unit for the daemon, enables it and starts it. As a
normal user it writes a user unit; run `loginctl enable-linger` so it keeps running after you log
out. As root, or with `--systemd-system`, it writes a system unit (`--user <name>` picks the account
it runs as); as root it also writes the agent launcher. `--print` shows the unit without installing
it. [deployment/bare-metal.md](deployment/bare-metal.md#the-service) explains the system unit and
the agent user.

`vespiary install completion bash|zsh|fish` prints a completion script.

`vespiary install agents claude,codex@0.177.3` installs agent CLIs from their official npm packages
(`--method native` uses the vendors' install scripts instead), under npm's global prefix when it is
writable and `~/.local` otherwise. It never runs `sudo`.
